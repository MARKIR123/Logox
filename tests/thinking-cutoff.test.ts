import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_REASONING_MAX_TOKENS,
  DEFAULT_REASONING_SOFT_CAP,
  ESCALATED_MAX_TOKENS,
  loadConfig,
  modelSettings,
  resolveMaxTokens,
} from '../src/config/config.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {AuthStorage} from '../src/providers/auth.js';
import {ModelPool} from '../src/providers/model-pool.js';
import {createProvider} from '../src/providers/http.js';
import {flushFingerprints} from '../src/providers/fingerprint.js';
import {classifyTurn, type TurnFacts} from '../src/kernel/turn-outcome.js';
import {stripMarkers} from '../src/kernel/echo-guard.js';
import {reasoningRetry} from '../src/kernel/reasoning-cap.js';
import {EMPTY_REPLY_REMINDER, REASONING_CUTOFF_REMINDER} from '../src/prompts/runtime/recovery.js';
import type {ModelRequest, ModelTurn} from '../src/runtime/messages.js';
import {Journal} from '../src/store/journal.js';
import type {Message} from '../src/runtime/contracts.js';
import {createTestApplication, projectData} from './runtime-fixture.js';

/** The details of every self-heal episode recorded on thinking steps (`Step.recovered`). */
const healDetails = (messages: readonly Message[]): string[] =>
  messages.flatMap(message => message.kind === 'thinking' ? message.step?.recovered?.details ?? [] : []);

test('default max_tokens scales with known capacity for thinking models and keeps explicit settings and small capacities', async () => {
  assert.equal(resolveMaxTokens({hasThinking: true, maxOutput: 384000}), DEFAULT_REASONING_MAX_TOKENS);
  assert.equal(resolveMaxTokens({hasThinking: true, maxOutput: 64000}), 64000);
  assert.equal(resolveMaxTokens({hasThinking: true, maxOutput: 8192}), 8192);
  assert.equal(resolveMaxTokens({hasThinking: true, maxOutput: undefined}), DEFAULT_MAX_TOKENS);
  assert.equal(resolveMaxTokens({hasThinking: false, maxOutput: 384000}), DEFAULT_MAX_TOKENS);
  assert.equal(resolveMaxTokens({hasThinking: false, maxOutput: 4096}), 4096);
  assert.equal(resolveMaxTokens({explicitMaxTokens: 12000, hasThinking: true, maxOutput: 384000}), 12000);
  assert.equal(resolveMaxTokens({explicitMaxTokens: 100000, hasThinking: true, maxOutput: 384000}), 100000);
  assert.equal(resolveMaxTokens({explicitMaxTokens: 20000, hasThinking: false, maxOutput: 4096}), 4096);

  const cwd = await mkdtemp(join(tmpdir(), 'logox-cap-default-'));
  try {
    // Thinking model with large capacity (DeepSeek Flash: 384k) -> 65536 when unset
    const deepseek = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high'}}, {}, cwd, cwd);
    assert.equal(deepseek.provider.max_tokens, undefined);
    assert.equal(modelSettings(deepseek).maxTokens, 65536);
    const dsReg = new ProviderRegistry(deepseek, {}, fetch, new AuthStorage(join(cwd, 'auth.json')));
    assert.equal(dsReg.effectiveMaxTokens('deepseek', 'deepseek-flash'), 65536);
    assert.equal(dsReg.effectiveMaxTokens('deepseek', 'deepseek-flash', 'off'), 16384);

    // Explicit provider max_tokens always wins
    const explicitProvider = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high', max_tokens: 12345}}, {}, cwd, cwd);
    assert.equal(modelSettings(explicitProvider).maxTokens, 12345);
    assert.equal(new ProviderRegistry(explicitProvider, {}, fetch, new AuthStorage(join(cwd, 'auth.json'))).effectiveMaxTokens(), 12345);

    // Explicit model max_tokens beats provider max_tokens
    const explicitModel = await loadConfig(cwd, {
      provider: {name: 'deepseek', model: 'deepseek-flash', max_tokens: 12345},
      models: {'deepseek/deepseek-flash': {max_tokens: 90000}},
    }, {}, cwd, cwd);
    assert.equal(modelSettings(explicitModel).maxTokens, 90000);

    // Anthropic thinking models: Sonnet 4.5 (64k) -> 64000; Opus 4.6 (128k) -> 65536
    const sonnet = await loadConfig(cwd, {provider: {name: 'anthropic', model: 'claude-sonnet-4-5'}}, {}, cwd, cwd);
    assert.equal(modelSettings(sonnet).maxTokens, 64000);
    const opus = await loadConfig(cwd, {provider: {name: 'anthropic', model: 'claude-opus-4-6'}}, {}, cwd, cwd);
    assert.equal(modelSettings(opus).maxTokens, 65536);

    // Non-thinking and small-capacity models stay unchanged
    const gpt41 = await loadConfig(cwd, {provider: {name: 'openai', model: 'gpt-4.1'}}, {}, cwd, cwd);
    assert.equal(modelSettings(gpt41).maxTokens, 16384);
    const gpt4Turbo = await loadConfig(cwd, {provider: {name: 'openai', model: 'gpt-4-turbo'}}, {}, cwd, cwd);
    assert.equal(modelSettings(gpt4Turbo).maxTokens, 4096);
    const unknown = await loadConfig(cwd, {provider: {name: 'local', model: 'custom-unknown', context_window: 32768}, providers: {local: {base_url: 'http://127.0.0.1:9999/v1'}}}, {}, cwd, cwd);
    assert.equal(modelSettings(unknown).maxTokens, 16384);
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('Anthropic budget thinking keeps budget_tokens strictly below maxTokens and ModelPool caches real capacities', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {input_tokens: 10, output_tokens: 5}});
  };
  const provider = createProvider({
    kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5', key: 'k',
    temperature: 0.2, maxTokens: 64000, maxOutput: 64000, timeoutMs: 2000,
    thinkingProtocol: 'anthropic-budget', thinkingEffort: 'high', thinkingLevels: ['auto', 'off', 'low', 'medium', 'high'],
  }, fetcher);
  await provider.respond({system: 's', messages: [{role: 'user', text: 'hi'}], tools: [], stream: false}, () => {}, new AbortController().signal);
  assert.equal(bodies[0]!.max_tokens, 64000);
  const thinking = bodies[0]!.thinking as {type: string; budget_tokens: number};
  assert.equal(thinking.type, 'enabled');
  assert.ok(thinking.budget_tokens < (bodies[0]!.max_tokens as number));

  // Lowered effort via single-request override lowers the Anthropic budget too
  await provider.respond({system: 's', messages: [{role: 'user', text: 'hi'}], tools: [], stream: false, thinkingEffort: 'medium'}, () => {}, new AbortController().signal);
  assert.equal((bodies[1]!.thinking as {budget_tokens: number}).budget_tokens, 4096);

  // ModelPool uses ProviderRegistry.capacity() rather than hardcoding 16384
  const cwd = await mkdtemp(join(tmpdir(), 'logox-pool-cap-'));
  try {
    const config = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'deepseek-flash'}}, {}, cwd, cwd);
    const registry = new ProviderRegistry(config, {DEEPSEEK_API_KEY: 'k'},
      async () => Response.json({data: [{id: 'deepseek-flash'}]}),
      new AuthStorage(join(cwd, 'auth.json')));
    const pool = new ModelPool(registry, join(cwd, 'models-store.json'));
    const synced = await pool.syncProvider('deepseek');
    const flash = synced.find(item => item.id === 'deepseek-flash');
    assert.ok(flash);
    assert.ok((flash.maxOutput ?? 0) >= 65536, 'synced deepseek-flash keeps its real output capacity instead of 16384');
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('classifyTurn distinguishes output-limit cutoffs (stop length or output == cap) from below-cap empty replies', () => {
  const base: TurnFacts = {closing: false, peerPending: false, directorWaiting: false, offered: [{name: 'Read'}], maxTokens: 16384};
  assert.deepEqual(classifyTurn({stop: 'length', message: {text: ''}}, base), {kind: 'no_delivery', cutoff: true});
  assert.deepEqual(classifyTurn({stop: 'complete', message: {text: ''}, usage: {output: 16384}}, base), {kind: 'no_delivery', cutoff: true});
  assert.deepEqual(classifyTurn({stop: 'complete', message: {text: ''}, usage: {output: 16384}}, {...base, peerPending: true}), {kind: 'no_delivery', cutoff: true});
  assert.deepEqual(classifyTurn({stop: 'complete', message: {text: ''}, usage: {output: 500}}, base), {kind: 'no_delivery'});
  assert.deepEqual(classifyTurn({stop: 'complete', message: {text: ''}}, base), {kind: 'no_delivery'});
});

test('REASONING_CUTOFF_REMINDER is a single static English constant stripped by echo-guard', () => {
  assert.equal(REASONING_CUTOFF_REMINDER, 'Thinking limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.');
  const stripped = stripMarkers(REASONING_CUTOFF_REMINDER);
  assert.equal(stripped.pure, true);
  assert.equal(stripped.text, '');
});

test('reasoning_soft_cap resolves model over active provider over named provider with a 64000 default', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-soft-cap-config-'));
  try {
    const defaultConfig = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'deepseek-flash'}}, {}, cwd, cwd);
    assert.equal(DEFAULT_REASONING_SOFT_CAP, 64_000);
    assert.equal(modelSettings(defaultConfig).reasoningSoftCap, 64_000);
    const config = await loadConfig(cwd, {
      provider: {name: 'deepseek', model: 'deepseek-flash', reasoning_soft_cap: 20},
      providers: {deepseek: {base_url: 'https://api.deepseek.com/v1', reasoning_soft_cap: 30}},
      models: {'deepseek/deepseek-flash': {reasoning_soft_cap: 0}},
    }, {}, cwd, cwd);
    assert.equal(modelSettings(config).reasoningSoftCap, 0);
    assert.equal(modelSettings({...config, models: {}}).reasoningSoftCap, 20);
    const {reasoning_soft_cap: _, ...provider} = config.provider;
    assert.equal(modelSettings({...config, provider, models: {}}).reasoningSoftCap, 30);
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('old thinking-guard steps load without retaining the retired metadata', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-reasoning-old-ledger-'));
  try {
    const journal = new Journal(cwd);
    const raw = {version: 1, sessionId: 's', ownerId: 'techne', activityId: 'a', role: 'assistant', text: '',
      message: {role: 'assistant', text: '', reasoning: 'Old reasoning'},
      step: {title: 'Thinking', state: 'completed', elapsedMs: 20, thinkingGuard: {stage: 3, action: 'downgrade'}}};
    await writeFile(journal.path('s', 'techne'), JSON.stringify(raw) + '\n');
    const [entry] = await journal.load('s', 'techne');
    assert.deepEqual(entry?.message, raw.message);
    assert.deepEqual(entry?.step, {title: 'Thinking', state: 'completed', elapsedMs: 20});
  } finally {await rm(cwd, {recursive: true, force: true});}
});

for (const mode of ['cutoff', 'disabled', 'after-text'] as const) {
  test(`streamed reasoning soft cap: ${mode}`, {timeout: 30_000}, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'logox-soft-cap-'));
    const config = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high', max_tokens: 16384,
      reasoning_soft_cap: mode === 'disabled' ? 0 : 6}}, {}, cwd, cwd);
    const seen: ModelRequest[] = [];
    let streamAborted = false;
    const app = await createTestApplication({cwd, config, sessionId: 'soft-cap', env: {}, resourceOptions: {home: cwd, boundary: cwd},
      provider: {async respond(request, emit, signal) {
        seen.push(request);
        if (seen.length === 1) {
          if (mode === 'after-text') emit({kind: 'text', text: 'Done.'});
          emit({kind: 'reasoning', text: 'abcdefghijkl'});
          assert.equal(signal.aborted, false);
          emit({kind: 'reasoning', text: 'mnopqrstuvwx'});
          streamAborted = signal.aborted;
          signal.throwIfAborted();
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}, usage: {input: 100, output: 5}};
      }} });
    try {
      const task = app.ensemble.dispatch('techne', 'Do the work');
      await task.done;
      assert.equal(app.store.activities.get('soft-cap', task.activityId)?.status, 'completed');
      assert.equal(streamAborted, mode === 'cutoff');
      assert.equal(seen.length, mode === 'cutoff' ? 2 : 1);
      if (mode !== 'cutoff') return;
      const added = seen[1]!.messages.slice(seen[0]!.messages.length);
      assert.deepEqual(added, [{role: 'assistant', text: '', reasoning: 'abcdefghijklmnopqrstuvwx', reasoningCutoff: true}]);
      assert.deepEqual({...seen[1], messages: seen[1]!.messages.slice(0, -1)}, seen[0]);
      const entries = await app.journal.load('soft-cap', 'techne');
      const cutoff = entries.find(entry => entry.message?.role === 'assistant' && entry.message.reasoningCutoff);
      assert.equal(cutoff?.usage?.estimated, true);
      assert.equal(cutoff?.usage?.output, 6);
      assert.equal(cutoff?.usage?.reasoning, 6);
      assert.ok(cutoff.usage.input > 0);
      assert.ok(app.contexts.meter({sessionId: 'soft-cap', ownerId: 'techne'}).usageRecords().some(usage => usage.estimated && usage.output === 6));
      assert.ok(app.store.getSnapshot().messages.some(message => message.kind === 'thinking' && message.text.includes('abcdefghijkl')));
      assert.ok(app.store.getSnapshot().messages.some(message => message.kind === 'thinking' && message.step?.recovered?.what === 'reply' && message.step.recovered.retries === 1));;
    } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
  });
}

test('consecutive cuts extend the request and a normal tool reply resets the retry sequence', {timeout: 30_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-reasoning-resume-'));
  const config = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'low', reasoning_soft_cap: 6},
    permissions: {mode: 'creative'}}, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({cwd, config, sessionId: 'reasoning-resume', env: {}, resourceOptions: {home: cwd, boundary: cwd},
    provider: {async respond(request, emit, signal) {
      seen.push(structuredClone(request));
      if ([1, 2, 4, 5].includes(seen.length)) {
        emit({kind: 'reasoning', text: String(seen.length).repeat(24)});
        assert.equal(signal.aborted, true);
        signal.throwIfAborted();
      }
      if (seen.length === 3) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'g1', name: 'Glob', arguments: '{"pattern":"*.none"}'}]}};
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }}});
  try {
    const task = app.ensemble.dispatch('techne', 'Inspect the project');
    await task.done;
    assert.equal(app.store.activities.get('reasoning-resume', task.activityId)?.status, 'completed');
    assert.equal(seen.length, 6);
    for (const start of [0, 3]) {
      const [initial, retry, reminded] = seen.slice(start, start + 3) as [ModelRequest, ModelRequest, ModelRequest];
      assert.deepEqual({...retry, messages: retry.messages.slice(0, -1)}, initial);
      assert.deepEqual({...reminded, messages: reminded.messages.slice(0, -2)}, retry);
      assert.deepEqual(retry.messages.at(-1), {role: 'assistant', text: '', reasoning: String(start + 1).repeat(24), reasoningCutoff: true});
      assert.deepEqual(reminded.messages.at(-2), {role: 'assistant', text: '', reasoning: String(start + 2).repeat(24), reasoningCutoff: true});
      assert.equal(reminded.messages.at(-1)?.text, REASONING_CUTOFF_REMINDER);
    }
    assert.ok(seen[3]!.messages.some(message => message.role === 'assistant' && message.reasoningCutoff));
    assert.ok(seen.every(request => request.thinkingEffort === undefined && request.thinking === undefined));
    assert.equal((await app.journal.load('reasoning-resume', 'techne')).filter(entry => entry.message?.role === 'assistant' && entry.message.reasoningCutoff).length, 4);
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('reasoning cutoff retries replay compatible Chat fragments and immediately remind on other routes', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-reasoning-wire-'));
  try {
    const config = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'low'}}, {}, cwd, cwd);
    const settings = modelSettings(config);
    const bodies: Array<Record<string, unknown>> = [];
    const fetcher: typeof fetch = async (_url, options) => {
      bodies.push(JSON.parse(String(options?.body)));
      return new Response('{}', {status: 400});
    };
    const partial = {role: 'assistant', text: '', reasoning: 'A partial calculation.', reasoningCutoff: true} as const;
    const secondPartial = {...partial, reasoning: 'A second partial calculation.'};
    const initial: ModelRequest = {system: 'System prompt', messages: [
      {role: 'user', text: 'Start.'},
      {role: 'assistant', text: 'Earlier answer.', reasoning: 'Completed reasoning.', signature: 'signed-block'},
      {role: 'user', text: 'Next.'},
    ], tools: [{name: 'Read', description: 'Read a file', parameters: {type: 'object'}}]};
    const reminder = {role: 'context', kind: 'reminder', text: REASONING_CUTOFF_REMINDER, data: {slot: 'reasoning-cutoff'}} as const;
    const qwen = modelSettings(await loadConfig(cwd, {provider: {name: 'qwen', model: 'qwen3-max',
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1'}}, {}, cwd, cwd));
    const compatible = [
      {...settings, baseUrl: 'https://api.deepseek.com'},
      {...settings, baseUrl: 'https://api.moonshot.ai/v1', model: 'kimi-k2-thinking',
        thinkingProtocol: 'reasoning-effort' as const, thinkingControl: false},
      qwen,
    ];
    for (const route of compatible) for (const tools of [[], initial.tools]) {
      const provider = createProvider(route, fetcher);
      const recovery = provider.capabilities?.reasoningCutoffRecovery;
      assert.equal(recovery, route.thinkingProtocol === 'deepseek' ? 'continue' : undefined);
      const retry = reasoningRetry({...initial, tools}, partial, 1, 'test', recovery)!;
      const second = reasoningRetry(retry.request, secondPartial, 2, 'test', recovery)!;
      assert.equal(retry.note?.text, recovery === 'continue' ? 'Continue.' : undefined);
      assert.equal(second.note?.text, REASONING_CUTOFF_REMINDER);
      assert.equal(reasoningRetry(second.request, secondPartial, 3, 'test', recovery), undefined);
      await assert.rejects(provider.respond(retry.request, () => {}, new AbortController().signal));
      const sent = bodies.at(-1)!.messages as Array<Record<string, unknown>>;
      assert.deepEqual(sent.at(recovery === 'continue' ? -2 : -1), {role: 'assistant', content: '', reasoning_content: partial.reasoning});
      if (recovery === 'continue') assert.deepEqual(sent.at(-1), {role: 'user', content: 'Continue.'});
      if (route.thinkingProtocol === 'reasoning-effort') {
        assert.deepEqual(sent.find(message => message.content === 'Earlier answer.'), {role: 'assistant', content: 'Earlier answer.'});
      }
      await assert.rejects(provider.respond(second.request, () => {}, new AbortController().signal));
      const secondSent = bodies.at(-1)!.messages as Array<Record<string, unknown>>;
      assert.deepEqual(secondSent.at(-2), {role: 'assistant', content: '', reasoning_content: secondPartial.reasoning});
      assert.ok(String(secondSent.at(-1)?.content).endsWith(REASONING_CUTOFF_REMINDER));
    }
    const routes = [
      {...settings, baseUrl: 'https://api.anthropic.com/v1', kind: 'anthropic' as const, thinkingProtocol: 'anthropic-budget' as const},
      {...settings, baseUrl: 'https://api.openai.com/v1', api: 'responses' as const, thinkingProtocol: 'reasoning-effort' as const},
      {...settings, baseUrl: 'https://api.openai.com/v1', thinkingProtocol: 'reasoning-effort' as const},
    ];
    for (const route of routes) {
      const provider = createProvider(route, fetcher);
      const recovery = provider.capabilities?.reasoningCutoffRecovery;
      assert.equal(recovery, 'remind');
      const retry = reasoningRetry(initial, partial, 1, 'test', recovery)!;
      const second = reasoningRetry(retry.request, secondPartial, 2, 'test', recovery)!;
      assert.equal(retry.note?.text, REASONING_CUTOFF_REMINDER);
      assert.equal(second.note, undefined);
      assert.equal(reasoningRetry(second.request, secondPartial, 3, 'test', recovery), undefined);
      for (const next of [retry.request, second.request, {...initial, messages: [...initial.messages, reminder]}])
        await assert.rejects(provider.respond(next, () => {}, new AbortController().signal));
      const [firstBody, secondBody, expected] = bodies.slice(-3);
      assert.deepEqual(firstBody, expected);
      assert.deepEqual(secondBody, expected);
      if (route.kind === 'anthropic') assert.match(JSON.stringify(secondBody), /"signature":"signed-block"/);
    }
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('default-cap (65536) thinking cutoff keeps the cap and effort and retries with a reminder', {timeout: 15000}, async () => {
  assert.equal(ESCALATED_MAX_TOKENS, DEFAULT_REASONING_MAX_TOKENS);
  const cwd = await mkdtemp(join(tmpdir(), 'logox-cutoff-default-cap-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high'},
    kernel: {max_retries: 0},
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'cutoff-default-cap',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request, onDelta): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          onDelta({kind: 'reasoning', text: 'runaway reasoning hitting 64k default cap'});
          return {stop: 'length', message: {role: 'assistant', text: '', reasoning: 'runaway reasoning hitting 64k default cap'}, usage: {input: 1000, output: 65536}};
        }
        if (seen.length === 2) {
          return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'g1', name: 'glob', arguments: JSON.stringify({pattern: '*.none'})}]}, usage: {input: 1200, output: 120}};
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Recovered and completed.'}, usage: {input: 1300, output: 60}};
      },
    },
  });
  try {
    const handle = app.ensemble.dispatch('techne', 'Build the feature');
    await handle.done;
    const activity = app.store.activities.get('cutoff-default-cap', handle.activityId);
    assert.equal(activity?.status, 'completed', 'task succeeds after the reminder');
    assert.equal(seen.length, 3);

    // Attempt 1: default reasoning cap (65536), no override, no reminder
    assert.equal(seen[0]!.maxTokens, 65536);
    assert.equal(seen[0]!.maxTokensOverride, undefined);
    assert.equal(seen[0]!.thinkingEffort, undefined);

    // Attempt 2: already at 65536 ceiling -> skips cap raise, keeps the cap and effort and appends a reminder
    assert.equal(seen[1]!.maxTokens, 65536);
    assert.equal(seen[1]!.maxTokensOverride, undefined);
    assert.equal(seen[1]!.thinkingEffort, undefined);
    assert.ok(JSON.stringify(seen[1]!.messages).includes(REASONING_CUTOFF_REMINDER));

    // Attempt 3 (after recovery succeeded): back to normal cap and normal effort
    assert.equal(seen[2]!.maxTokens, 65536);
    assert.equal(seen[2]!.maxTokensOverride, undefined);
    assert.equal(seen[2]!.thinkingEffort, undefined);

    const notices = healDetails(app.store.getSnapshot().messages);
    assert.ok(!notices.some(text => /cap raised/i.test(text)), 'default-cap cutoff does not raise cap above 65536');
    assert.ok(notices.some(text => /shorter-step reminder/.test(text)), JSON.stringify(notices));
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('explicit lower max_tokens (16384) cutoff raises the cap, retries with a reminder, then restores the configured cap', {timeout: 15000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-cutoff-escalate-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high', max_tokens: 16384},
    kernel: {max_retries: 0},
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'cutoff-escalate',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request, onDelta): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          onDelta({kind: 'reasoning', text: 'long runaway reasoning attempt 1'});
          return {stop: 'length', message: {role: 'assistant', text: '', reasoning: 'long runaway reasoning attempt 1'}, usage: {input: 1000, output: 16384}};
        }
        if (seen.length === 2) {
          onDelta({kind: 'reasoning', text: 'still reasoning at escalated cap'});
          // Also verify detection by usage.output == cap even when stop says 'complete'
          return {stop: 'complete', message: {role: 'assistant', text: '', reasoning: 'still reasoning at escalated cap'}, usage: {input: 1000, output: ESCALATED_MAX_TOKENS}};
        }
        if (seen.length === 3) {
          return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'g1', name: 'glob', arguments: JSON.stringify({pattern: '*.none'})}]}, usage: {input: 1200, output: 120}};
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Recovered and completed.'}, usage: {input: 1300, output: 60}};
      },
    },
  });
  try {
    const handle = app.ensemble.dispatch('techne', 'Build the feature');
    await handle.done;
    const activity = app.store.activities.get('cutoff-escalate', handle.activityId);
    assert.equal(activity?.status, 'completed', 'task succeeds without failing after escalating recovery');
    assert.equal(seen.length, 4);

    // Attempt 1: explicit cap (16384), no override, no reminder
    assert.equal(seen[0]!.maxTokens, 16384);
    assert.equal(seen[0]!.maxTokensOverride, undefined);
    assert.equal(seen[0]!.thinkingEffort, undefined);

    // Attempt 2 (Step a): cap raised to bounded ceiling (65536), same effort, no cutoff reminder yet
    assert.equal(seen[1]!.maxTokens, 65536);
    assert.equal(seen[1]!.maxTokensOverride, true);
    assert.equal(seen[1]!.thinkingEffort, undefined);
    assert.ok(!JSON.stringify(seen[1]!.messages).includes(REASONING_CUTOFF_REMINDER));

    // Attempt 3 (Step b): escalated cap and configured effort with an appended reminder
    assert.equal(seen[2]!.maxTokens, 65536);
    assert.equal(seen[2]!.maxTokensOverride, true);
    assert.equal(seen[2]!.thinkingEffort, undefined);
    assert.ok(JSON.stringify(seen[2]!.messages).includes(REASONING_CUTOFF_REMINDER));

    // Attempt 4 (after recovery succeeded): back to explicit cap (16384) and normal effort
    assert.equal(seen[3]!.maxTokens, 16384);
    assert.equal(seen[3]!.maxTokensOverride, undefined);
    assert.equal(seen[3]!.thinkingEffort, undefined);

    // The self-heal episode records both steps on the step of the turn that worked (nothing is a timeline row)
    const notices = healDetails(app.store.getSnapshot().messages);
    assert.ok(notices.some(text => /16384.*65536/.test(text)), 'cap escalation recorded: ' + JSON.stringify(notices));
    assert.ok(notices.some(text => /shorter-step reminder/.test(text)), JSON.stringify(notices));
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('output cutoff at model capacity preserves the configured thinking effort', {timeout: 15000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-cutoff-at-cap-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'local', model: 'only-high', thinking_effort: 'high'},
    providers: {local: {base_url: 'http://127.0.0.1:9999/v1'}},
    models: {'local/only-high': {context_window: 200000, max_output_tokens: 64000, thinking_protocol: 'deepseek', thinking_levels: ['auto', 'off', 'high']}},
    kernel: {max_retries: 0},
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'cutoff-at-cap',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) return {stop: 'length', message: {role: 'assistant', text: '', reasoning: 'too much thought'}, usage: {input: 500, output: 64000}};
        return {stop: 'complete', message: {role: 'assistant', text: 'Done after the reminder.'}, usage: {input: 550, output: 40}};
      },
    },
  });
  try {
    const handle = app.ensemble.dispatch('kalon', 'Design the layout');
    await handle.done;
    assert.equal(app.store.activities.get('cutoff-at-cap', handle.activityId)?.status, 'completed');
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.maxTokens, 64000);
    assert.equal(seen[1]!.maxTokens, 64000);
    assert.equal(seen[1]!.thinkingEffort, undefined);
    assert.equal(seen[1]!.thinking, undefined);
    assert.ok(JSON.stringify(seen[1]!.messages).includes(REASONING_CUTOFF_REMINDER));
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('cutoff fails only after both cap escalation and the reminder retry are cut off', {timeout: 15000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-cutoff-fail-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high', max_tokens: 16384},
    kernel: {max_retries: 0},
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'cutoff-fail',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request): Promise<ModelTurn> {
        seen.push(request);
        return {stop: 'length', message: {role: 'assistant', text: '', reasoning: 'runaway thought'}, usage: {input: 1000, output: request.maxTokens ?? 16384}};
      },
    },
  });
  try {
    const handle = app.ensemble.dispatch('logox', 'Solve it');
    await handle.done;
    assert.equal(app.store.activities.get('cutoff-fail', handle.activityId)?.status, 'failed');
    assert.equal(seen.length, 3, 'original, cap escalation, then reminder');
    assert.equal(seen[0]!.maxTokens, 16384);
    assert.equal(seen[1]!.maxTokens, 65536);
    assert.equal(seen[2]!.thinkingEffort, undefined);
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('thinking-only reply below the cap keeps the existing one-reminder EMPTY_REPLY_REMINDER path', {timeout: 15000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-empty-below-cap-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high'},
    kernel: {max_retries: 0},
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'below-cap',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request): Promise<ModelTurn> {
        seen.push(request);
        return {stop: 'complete', message: {role: 'assistant', text: '', reasoning: 'short thought'}, usage: {input: 1000, output: 300}};
      },
    },
  });
  try {
    const handle = app.ensemble.dispatch('techne', 'Do the step');
    await handle.done;
    assert.equal(app.store.activities.get('below-cap', handle.activityId)?.status, 'failed');
    // Companion gets exactly 1 reminder retry then hands off (2 attempts on techne)
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.maxTokens, 65536);
    assert.equal(seen[1]!.maxTokens, 65536);
    assert.equal(seen[1]!.maxTokensOverride, undefined);
    assert.equal(seen[1]!.thinkingEffort, undefined);
    const secondMessages = JSON.stringify(seen[1]!.messages);
    assert.ok(secondMessages.includes(EMPTY_REPLY_REMINDER));
    assert.ok(!secondMessages.includes(REASONING_CUTOFF_REMINDER));
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('HTTP wire requests and fingerprints honestly record escalated max_tokens, unchanged effort, and usage', {timeout: 15000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-cutoff-wire-'));
  const wireBodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      wireBodies.push(body);
      const max = Number(body.max_tokens);
      res.writeHead(200, {'content-type': 'text/event-stream'});
      if (wireBodies.length <= 2) {
        res.end(
          'data: ' + JSON.stringify({choices: [{delta: {reasoning_content: 'deep thought'}, finish_reason: null}]}) + '\n\n' +
          'data: ' + JSON.stringify({choices: [{delta: {}, finish_reason: 'length'}], usage: {prompt_tokens: 1200, completion_tokens: max}}) + '\n\n' +
          'data: [DONE]\n\n',
        );
      } else {
        res.end(
          'data: ' + JSON.stringify({choices: [{delta: {content: 'Final delivered answer.\n<synopsis title="Done">Recovered cleanly.</synopsis>'}, finish_reason: null}]}) + '\n\n' +
          'data: ' + JSON.stringify({choices: [{delta: {}, finish_reason: 'stop'}], usage: {prompt_tokens: 1300, completion_tokens: 45}}) + '\n\n' +
          'data: [DONE]\n\n',
        );
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const config = await loadConfig(cwd, {
    provider: {name: 'ds', model: 'deepseek-flash', thinking_effort: 'high', max_tokens: 16384},
    providers: {ds: {base_url: `http://127.0.0.1:${address.port}/v1`, kind: 'openai_compat'}},
    models: {'ds/deepseek-flash': {context_window: 1_000_000, max_output_tokens: 384_000, thinking_protocol: 'deepseek'}},
    kernel: {max_retries: 0, request_fingerprints: true},
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const app = await createTestApplication({
    cwd, config, sessionId: 'cutoff-wire',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
  });
  try {
    const handle = app.ensemble.dispatch('techne', 'Finish the task');
    await handle.done;
    await flushFingerprints();

    assert.equal(app.store.activities.get('cutoff-wire', handle.activityId)?.status, 'completed');
    assert.equal(wireBodies.length, 3);
    assert.equal(wireBodies[0]!.max_tokens, 16384);
    assert.equal(wireBodies[0]!.reasoning_effort, 'high');
    assert.equal(wireBodies[1]!.max_tokens, 65536);
    assert.equal(wireBodies[1]!.reasoning_effort, 'high');
    assert.equal(wireBodies[2]!.max_tokens, 65536);
    assert.equal(wireBodies[2]!.reasoning_effort, 'high');

    // Fingerprints record all 3 requests and results with honest caps, thinking levels, and usage
    const fpPath = join(await projectData(cwd, cwd), 'state', 'sessions', 'cutoff-wire', 'requests', 'techne.fingerprints.jsonl');
    const lines = (await readFile(fpPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const reqs = lines.filter(l => l.kind === 'request');
    const results = lines.filter(l => l.kind === 'result');
    assert.equal(reqs.length, 3);
    assert.equal(results.length, 3);
    assert.deepEqual(reqs.map(r => (r.fields as Record<string, unknown>).maxTokens), [16384, 65536, 65536]);
    assert.deepEqual(reqs.map(r => (r.fields as Record<string, unknown>).thinking), ['deepseek:high', 'deepseek:high', 'deepseek:high']);
    assert.deepEqual(results.map(r => (r.usage as Record<string, unknown>).output), [16384, 65536, 45]);
  } finally {
    await app.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, {recursive: true, force: true});
  }
});
