import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProviderRegistry} from '../src/providers/registry.js';
import {loadConfig} from '../src/config/config.js';
import {CustomProviderStorage} from '../src/providers/custom-storage.js';
import {AuthStorage} from '../src/providers/auth.js';
import type {Delta} from '../src/runtime/messages.js';

test('ProviderRegistry includes openai in presets and identifies reasoning models', async () => {
  const config = await loadConfig(process.cwd(), {provider: {name: 'deepseek', model: 'fixture'}}, {});
  const registry = new ProviderRegistry(config, {});
  assert.ok(registry.templateNames().includes('openai'), 'templates should contain openai');
  assert.ok(!registry.names().includes('openai'), 'an unconfigured template is not a provider');

  const settings = await registry.candidate('openai', 'o1').settings(false);
  assert.equal(settings.baseUrl, 'https://api.openai.com/v1');
  assert.equal(settings.kind, 'openai_compat');
  assert.equal(settings.thinkingProtocol, 'reasoning-effort');
});

test('ProviderRegistry merges custom providers from CustomProviderStorage', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'logox-reg-test-'));
  try {
    const customStorage = new CustomProviderStorage(join(tempDir, 'custom-providers.json'));
    const authStorage = new AuthStorage(join(tempDir, 'auth.json'));
    await customStorage.save({name: 'my-vllm', base_url: 'http://127.0.0.1:8000/v1', kind: 'openai_compat'});

    const config = await loadConfig(process.cwd(), {}, {});
    const registry = new ProviderRegistry(config, process.env, fetch, authStorage, customStorage);
    await registry.syncCustom();

    assert.ok(registry.names().includes('my-vllm'), 'custom provider should appear in names()');
    const settings = await registry.candidate('my-vllm', 'llama3').settings(false);
    assert.equal(settings.baseUrl, 'http://127.0.0.1:8000/v1');
    assert.equal(settings.kind, 'openai_compat');
  } finally {
    await rm(tempDir, {recursive: true, force: true});
  }
});

import {createProvider as createReasoningProvider} from '../src/providers/http.js';

function sse(...frames: unknown[]) {
  return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
}
async function reasoningTurn(baseUrl: string, key: string, respond: () => Response, api?: 'responses', stream = true) {
  const bodies: Array<Record<string, any>> = [];
  const fetcher: typeof fetch = async (_url, init) => {bodies.push(JSON.parse(String(init?.body))); return respond();};
  const provider = createReasoningProvider({kind: 'openai_compat', baseUrl, model: 'gpt-6.1-sol', key, temperature: 0, maxTokens: 100, timeoutMs: 2000,
    ...(api ? {api} : {}), thinkingEffort: 'high'} as never, fetcher);
  const deltas: Array<Exclude<Delta, {kind: 'tool'}>> = [];
  const tools: Array<Extract<Delta, {kind: 'tool'}>> = [];
  const turn = await provider.respond({system: '', messages: [{role: 'user', text: 'hi'}], tools: [], stream}, delta => {if (delta.kind === 'tool') tools.push(delta); else deltas.push(delta);}, new AbortController().signal);
  return {turn, deltas, tools, bodies};
}

test('Responses requests ask for reasoning summaries only on the official endpoint', async () => {
  const done = () => sse({type: 'response.completed', response: {status: 'completed'}});
  const official = await reasoningTurn('https://api.openai.com/v1', 'oauth-token', done);
  assert.deepEqual(official.bodies[0]!.reasoning, {effort: 'high', summary: 'auto'});
  const gateway = await reasoningTurn('https://gateway.example/v1', 'k', done, 'responses');
  assert.deepEqual(gateway.bodies[0]!.reasoning, {effort: 'high'});
});

test('Responses reasoning summary deltas stream as thinking with part breaks', async () => {
  const {turn, deltas} = await reasoningTurn('https://api.openai.com/v1', 'oauth-token', () => sse(
    {type: 'response.output_item.added', output_index: 0, item: {type: 'reasoning', id: 'rs_1'}},
    {type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0},
    {type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Check files'},
    {type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 1},
    {type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Then edit'},
    {type: 'response.output_item.done', output_index: 0, item: {type: 'reasoning', id: 'rs_1', summary: [{type: 'summary_text', text: 'Check files'}, {type: 'summary_text', text: 'Then edit'}]}},
    {type: 'response.output_text.delta', output_index: 1, delta: 'done'},
    {type: 'response.completed', response: {status: 'completed'}}));
  assert.equal(turn.message.reasoning, 'Check files\n\nThen edit');
  assert.equal(turn.message.text, 'done');
  assert.equal(turn.message.reasoningSource, 'summary');
  assert.deepEqual(deltas.map(d => d.reasoningSource), ['summary', 'summary', 'summary', undefined]);
});

test('Responses reasoning items without deltas still surface their summary', async () => {
  const streamed = await reasoningTurn('https://api.openai.com/v1', 'oauth-token', () => sse(
    {type: 'response.output_item.done', output_index: 0, item: {type: 'reasoning', summary: [{type: 'summary_text', text: 'Plan A'}, {type: 'summary_text', text: 'Plan B'}]}},
    {type: 'response.completed', response: {status: 'completed'}}));
  assert.equal(streamed.turn.message.reasoning, 'Plan A\n\nPlan B');
  const plain = await reasoningTurn('https://gateway.example/v1', 'k', () => Response.json({status: 'completed', output: [
    {type: 'reasoning', summary: [{type: 'summary_text', text: 'Weighed options'}], encrypted_content: 'abc'},
    {type: 'message', content: [{type: 'output_text', text: 'ok'}]}]}), 'responses', false);
  assert.equal(plain.turn.message.reasoning, 'Weighed options');
  assert.equal(plain.turn.message.text, 'ok');
  for (const result of [streamed, plain]) {
    assert.equal(result.turn.message.reasoningSource, 'summary');
    assert.equal(result.deltas[0]?.reasoningSource, 'summary');
  }
});

test('Responses distinguishes raw reasoning from summaries even when summaries were requested', async () => {
  const raw = {type: 'reasoning', summary: [], content: [{type: 'reasoning_text', text: '**Raw**'}]};
  const streamed = await reasoningTurn('https://api.openai.com/v1', 'oauth-token', () => sse(
    {type: 'response.reasoning_text.delta', output_index: 0, delta: '**Raw**'},
    {type: 'response.output_item.done', output_index: 0, item: raw},
    {type: 'response.reasoning_summary.delta', output_index: 1, delta: 'Brief'},
    {type: 'response.completed', response: {status: 'completed'}}));
  assert.deepEqual(streamed.deltas.map(d => d.reasoningSource), ['reasoning', 'summary']);
  assert.equal(streamed.turn.message.reasoningSource, 'unknown');
  const plain = await reasoningTurn('https://gateway.example/v1', 'k', () => Response.json({status: 'completed', output: [raw]}), 'responses', false);
  assert.equal(plain.turn.message.reasoning, '**Raw**');
  assert.equal(plain.turn.message.reasoningSource, 'reasoning');
});

test('Chat Completions gateways: reasoning_content, reasoning, thinking and reasoning_details all become thinking', async () => {
  for (const [field, value, expected, source] of [
    ['reasoning_content', 'a', 'a', 'reasoning'], ['reasoning', 'b', 'b', 'reasoning'], ['thinking', 'c', 'c', 'reasoning'],
    ['reasoning_details', [{type: 'reasoning.summary', summary: 'd'}], 'd', 'summary'],
    ['reasoning_details', [{type: 'reasoning.text', text: 'd1'}, {type: 'reasoning.summary', summary: 'd2'}], 'd1d2', 'unknown'],
  ] as const) {
    const streamed = await reasoningTurn('https://gateway.example/v1', 'k', () => sse(
      {choices: [{delta: {[field]: value}}]}, {choices: [{delta: {content: 'x'}, finish_reason: 'stop'}]}));
    assert.equal(streamed.turn.message.reasoning, expected, 'stream ' + field);
    const plain = await reasoningTurn('https://gateway.example/v1', 'k', () => Response.json({choices: [{message: {content: 'x', [field]: value}, finish_reason: 'stop'}]}), undefined, false);
    assert.equal(plain.turn.message.reasoning, expected, 'plain ' + field);
    for (const result of [streamed, plain]) {
      assert.equal(result.turn.message.reasoningSource, source, field);
      assert.equal(result.deltas.find(d => d.kind === 'reasoning')?.reasoningSource, source, field);
    }
  }
});

test('OpenAI-compatible / DeepSeek keeps parallel tool calls enabled and assembles interleaved multi-call streams by index', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  let attempt = 0;
  const fetcher: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (attempt++ === 0) {
      return sse(
        {choices: [{delta: {reasoning_content: 'Check three files'}}]},
        // Start index 1 before index 0, then interleave index 2 and continuation chunks (with null id/name fields).
        {choices: [{delta: {tool_calls: [{index: 1, id: 'call_b', function: {name: 'Grep', arguments: '{"pattern":'}}]}}]},
        {choices: [{delta: {tool_calls: [{index: 0, id: 'call_a', function: {name: 'Read', arguments: '{"file_path":'}}]}}]},
        {choices: [{delta: {tool_calls: [
          {index: 1, id: null, function: {name: null, arguments: '"foo"}'}},
          {index: 2, id: 'call_c', function: {name: 'Glob', arguments: '{"pattern":'}},
        ]}}]},
        {choices: [{delta: {tool_calls: [{index: 0, function: {arguments: '"src/a.ts"}'}}]}}]},
        {choices: [{delta: {tool_calls: [{index: 2, function: {arguments: '"*.ts"}'}}]}, finish_reason: 'tool_calls'}]},
      );
    }
    return sse({choices: [{delta: {content: 'done'}, finish_reason: 'stop'}]});
  };
  const provider = createReasoningProvider({kind: 'openai_compat', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
    key: 'k', temperature: 0, maxTokens: 1000, timeoutMs: 2000, thinkingProtocol: 'deepseek', thinkingControl: true} as never, fetcher);
  const tools = [
    {name: 'Read', description: 'read', parameters: {type: 'object', properties: {}}},
    {name: 'Grep', description: 'grep', parameters: {type: 'object', properties: {}}},
    {name: 'Glob', description: 'glob', parameters: {type: 'object', properties: {}}},
  ];
  const turn = await provider.respond({system: 'sys', messages: [{role: 'user', text: 'check'}], tools}, () => {}, new AbortController().signal);
  assert.notEqual(bodies[0]!.parallel_tool_calls, false, 'parallel_tool_calls must not be disabled');
  assert.equal(turn.stop, 'tools');
  assert.deepEqual(turn.message.toolCalls, [
    {id: 'call_a', name: 'Read', arguments: '{"file_path":"src/a.ts"}'},
    {id: 'call_b', name: 'Grep', arguments: '{"pattern":"foo"}'},
    {id: 'call_c', name: 'Glob', arguments: '{"pattern":"*.ts"}'},
  ]);

  // Follow-up request carries all calls and tool results back in exact call order.
  await provider.respond({
    system: 'sys',
    tools,
    messages: [
      {role: 'user', text: 'check'},
      turn.message,
      {role: 'tool', callId: 'call_a', name: 'Read', text: 'A', isError: false},
      {role: 'tool', callId: 'call_b', name: 'Grep', text: 'B', isError: false},
      {role: 'tool', callId: 'call_c', name: 'Glob', text: 'C', isError: false},
    ],
  }, () => {}, new AbortController().signal);
  const sent = bodies[1]!.messages as Array<{role: string; tool_call_id?: string; tool_calls?: Array<{id: string}>}>;
  assert.equal(Reflect.get(sent[2]!, 'reasoning_content'), 'Check three files');
  assert.equal('reasoningSource' in sent[2]!, false);
  assert.deepEqual(sent[2]!.tool_calls?.map(c => c.id), ['call_a', 'call_b', 'call_c']);
  assert.deepEqual(sent.slice(3).map(m => [m.role, m.tool_call_id]), [['tool', 'call_a'], ['tool', 'call_b'], ['tool', 'call_c']]);
});
