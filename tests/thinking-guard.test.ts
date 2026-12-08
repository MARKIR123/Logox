import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DEFAULT_THINKING_GUARD, loadConfig} from '../src/config/config.js';
import {stripMarkers} from '../src/kernel/echo-guard.js';
import {
  ThinkingGuard,
  resolveThinkingGuardThresholds,
} from '../src/kernel/thinking-guard.js';
import {runWorker} from '../src/kernel/worker-run.js';
import {
  THINKING_GUARD_DOWNGRADE_TEMPLATE,
  THINKING_GUARD_INTERRUPT_TEMPLATE,
  THINKING_GUARD_NOTICE_TEMPLATE,
  THINKING_GUARD_TIMELINE_DOWNGRADE_SKIPPED_TEMPLATE,
  THINKING_GUARD_TIMELINE_DOWNGRADE_TEMPLATE,
  THINKING_GUARD_TIMELINE_EXHAUSTED_TEMPLATE,
  THINKING_GUARD_TIMELINE_INTERRUPT_TEMPLATE,
  THINKING_GUARD_TIMELINE_NOTICE_TEMPLATE,
  thinkingGuardDowngrade,
  thinkingGuardInterrupt,
  thinkingGuardNotice,
} from '../src/prompts/runtime/recovery.js';
import type {ThinkingGuardEvent} from '../src/runtime/contracts.js';
import type {ModelMessage, ModelRequest, ModelTurn} from '../src/runtime/messages.js';
import {runHeadless} from '../src/headless.js';
import {executeAutomaDispatch} from '../src/tools/orchestration/AutomaTool/AutomaTool.js';
import {WorkerShelf} from '../src/tools/orchestration/AutomaTool/workers.js';
import {createApplication} from '../src/application.js';
import {FALLBACK_CAPABILITIES} from '../src/providers/capabilities.js';
import {createTestApplication} from './runtime-fixture.js';

/** ASCII string whose `textTokenWeight` equals `tokens` (4 ASCII chars = 1 token). */
const reasoningOfTokens = (tokens: number, ch = 'a'): string => ch.repeat(tokens * 4);

test('thinking-guard prompt templates are static English snapshots stripped by echo-guard', () => {
  assert.equal(
    THINKING_GUARD_NOTICE_TEMPLATE,
    'You have spent about {TOKENS} tokens ({SECONDS}s) thinking. Keep the next step short and act with a tool call as soon as you have a workable move, or give your answer if you are ready.',
  );
  assert.equal(
    THINKING_GUARD_INTERRUPT_TEMPLATE,
    'Thinking was stopped after about {TOKENS} tokens ({SECONDS}s) with no tool call. Make one tool call now: write your current best attempt, run a check, or measure the uncertain case directly. Do not replay or re-verify the full derivation in thought first.',
  );
  assert.equal(
    THINKING_GUARD_DOWNGRADE_TEMPLATE,
    'Thinking was stopped again after about {TOKENS} tokens ({SECONDS}s) with no tool call. Thinking effort has been lowered from {FROM} to {TO} until a tool batch runs or new input arrives from the user or Director. Make one tool call now: write your current best attempt, run a check, or inspect one target.',
  );
  for (const template of [
    THINKING_GUARD_NOTICE_TEMPLATE,
    THINKING_GUARD_INTERRUPT_TEMPLATE,
    THINKING_GUARD_DOWNGRADE_TEMPLATE,
    THINKING_GUARD_TIMELINE_NOTICE_TEMPLATE,
    THINKING_GUARD_TIMELINE_INTERRUPT_TEMPLATE,
    THINKING_GUARD_TIMELINE_DOWNGRADE_TEMPLATE,
    THINKING_GUARD_TIMELINE_DOWNGRADE_SKIPPED_TEMPLATE,
    THINKING_GUARD_TIMELINE_EXHAUSTED_TEMPLATE,
  ]) {
    assert.doesNotMatch(template, /[\u4e00-\u9fff]/, 'prompt constants stay English');
    assert.doesNotMatch(template, /\b(?:exam|grader|grade|penalty|punish|lazy|scold)\b/i, 'no scolding or grader language');
  }

  const downgrade = thinkingGuardDowngrade(36_500, 182_000, 'high', 'low');
  for (const sample of [
    thinkingGuardNotice(12_345, 65_000),
    thinkingGuardInterrupt(24_000, 121_000),
    downgrade,
    downgrade.replace('until a tool batch runs or new input arrives from the user or Director', 'for the rest of this round to break the reasoning loop'),
  ]) {
    const stripped = stripMarkers(sample);
    assert.equal(stripped.pure, true, 'echo-guard strips: ' + sample);
    assert.equal(stripped.text, '');
  }
});

test('config [kernel.thinking_guard] defaults, overrides, and effort-based threshold scaling', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-config-'));
  try {
    const defaults = await loadConfig(cwd, {}, {}, cwd, cwd);
    assert.deepEqual(defaults.kernel.thinking_guard, DEFAULT_THINKING_GUARD);

    const custom = await loadConfig(cwd, {
      kernel: {thinking_guard: {notice_tokens: 1000, notice_seconds: 0, interrupt_tokens: 2000}},
    }, {}, cwd, cwd);
    assert.equal(custom.kernel.thinking_guard.enabled, true);
    assert.equal(custom.kernel.thinking_guard.notice_tokens, 1000);
    assert.equal(custom.kernel.thinking_guard.notice_seconds, 0);
    assert.equal(custom.kernel.thinking_guard.interrupt_tokens, 2000);
    assert.equal(custom.kernel.thinking_guard.downgrade_tokens, DEFAULT_THINKING_GUARD.downgrade_tokens);

    for (const effort of ['off', 'low', 'medium', 'high', 'auto'] as const) {
      const thresholds = resolveThinkingGuardThresholds(DEFAULT_THINKING_GUARD, effort);
      assert.deepEqual([thresholds.noticeTokens, thresholds.interruptTokens, thresholds.downgradeTokens], [12_000, 24_000, 36_000], effort);
      const overrides = resolveThinkingGuardThresholds(custom.kernel.thinking_guard, effort);
      assert.deepEqual([overrides.noticeTokens, overrides.interruptTokens], [1000, 2000], effort);
    }
    const max = resolveThinkingGuardThresholds(DEFAULT_THINKING_GUARD, 'max');
    assert.deepEqual([max.noticeTokens, max.interruptTokens, max.downgradeTokens], [15_000, 30_000, 45_000]);
    assert.equal(max.downgradeMs, 0); // time triggers are off by default
    const timed = {...DEFAULT_THINKING_GUARD, downgrade_seconds: 180};
    assert.equal(resolveThinkingGuardThresholds(timed, 'low').downgradeMs, 180_000);
    assert.equal(resolveThinkingGuardThresholds(timed, 'max').downgradeMs, 225_000);

    const off = resolveThinkingGuardThresholds({...DEFAULT_THINKING_GUARD, enabled: false}, 'high');
    assert.equal(off.enabled, false);
    assert.equal(off.interruptTokens, 0);
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('ThinkingGuard escalates, keeps the configured threshold after a downgrade, and honours wall clock triggers', () => {
  let now = 10_000;
  const guard = new ThinkingGuard({
    enabled: true,
    notice_tokens: 10,
    notice_seconds: 10,
    interrupt_tokens: 20,
    interrupt_seconds: 20,
    downgrade_tokens: 30,
    downgrade_seconds: 30,
  }, () => now);
  const deepseekLevels = ['auto', 'off', 'low', 'high', 'max'] as const;

  // Stage 1: wall-clock trigger after turn completes with few tokens
  const t1 = guard.beginTurn({effort: 'high', levels: deepseekLevels});
  t1.onReasoningDelta('abcd'); // 1 token at t=10s
  now += 12_000; // 12s elapsed >= 10s notice_seconds
  t1.onAnswerStart();
  t1.recordCompleted({stop: 'complete', message: {role: 'assistant', text: '', reasoning: 'abcd'}});
  const s1 = guard.evaluateCompletedTurn({canInterrupt: false});
  assert.equal(s1?.kind, 'event');
  assert.equal(s1.event.stage, 1);
  assert.equal(s1.event.action, 'notice');
  assert.equal(s1.event.trigger, 'time');
  assert.match(s1.reminder, /12s/);

  // Stage 2: mid-stream abort by tokens (cumulative 1 + 19 = 20)
  let aborted2 = false;
  const t2 = guard.beginTurn({effort: 'high', levels: deepseekLevels, onAbort: () => {aborted2 = true;}});
  t2.onReasoningDelta(reasoningOfTokens(19));
  assert.equal(aborted2, true);
  assert.equal(t2.aborted, true);
  const s2 = t2.commitAbort();
  assert.equal(s2?.kind, 'event');
  assert.equal(s2.event.stage, 2);
  assert.equal(s2.event.action, 'interrupt');
  assert.equal(s2.event.trigger, 'tokens');
  assert.equal(guard.effortOverride, undefined);

  // Stage 3: another 10 tokens (cumulative 30) triggers mid-stream downgrade high -> low
  let aborted3 = false;
  const t3 = guard.beginTurn({effort: 'high', levels: deepseekLevels, onAbort: () => {aborted3 = true;}});
  t3.onReasoningDelta(reasoningOfTokens(10));
  assert.equal(aborted3, true);
  const s3 = t3.commitAbort();
  assert.equal(s3?.kind, 'event');
  assert.equal(s3.event.stage, 3);
  assert.equal(s3.event.action, 'downgrade');
  assert.equal(s3.event.fromEffort, 'high');
  assert.equal(s3.event.toEffort, 'low');
  assert.equal(guard.effortOverride, 'low');

  // The low override leaves the configured 20-token interrupt threshold intact.
  let aborted4 = false;
  const t4 = guard.beginTurn({effort: 'high', levels: deepseekLevels, onAbort: () => {aborted4 = true;}});
  t4.onReasoningDelta(reasoningOfTokens(10));
  assert.equal(aborted4, false);
  t4.onReasoningDelta(reasoningOfTokens(10));
  assert.equal(aborted4, true);
  const s4 = t4.commitAbort();
  assert.equal(s4?.kind, 'exhausted');

  // A counter-only reset preserves the temporary effort.
  guard.resetStreak();
  assert.equal(guard.cumulativeTokens, 0);
  assert.equal(guard.cumulativeMs, 0);
  assert.equal(guard.effortOverride, 'low');
  guard.resetRound();
  assert.equal(guard.effortOverride, undefined);
});

test('Stage 1 Notice delivers factual reminder after tool call and resets cumulative streak', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-stage1-'));
  let now = 50_000;
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high'},
    kernel: {
      max_retries: 0,
      thinking_guard: {
        enabled: true,
        notice_tokens: 10,
        notice_seconds: 0,
        interrupt_tokens: 40,
        interrupt_seconds: 0,
        downgrade_tokens: 80,
        downgrade_seconds: 0,
      },
    },
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'tg-stage1',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    clock: () => now,
    provider: {
      async respond(request, emit, signal): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          emit({kind: 'reasoning', text: reasoningOfTokens(12)});
          now += 5000;
          assert.equal(signal.aborted, false, 'Stage 1 never interrupts the stream');
          return {
            stop: 'tools',
            message: {role: 'assistant', text: '', reasoning: reasoningOfTokens(12), toolCalls: [{id: 'c1', name: 'glob', arguments: JSON.stringify({pattern: '*.none'})}]},
            usage: {input: 100, output: 30, reasoning: 12},
          };
        }
        if (seen.length === 2) {
          // After tool call reset, 6 tokens (< 10) must NOT re-trigger Stage 1
          emit({kind: 'reasoning', text: reasoningOfTokens(6)});
          now += 2000;
          return {
            stop: 'tools',
            message: {role: 'assistant', text: '', reasoning: reasoningOfTokens(6), toolCalls: [{id: 'c2', name: 'glob', arguments: JSON.stringify({pattern: '*.tmp'})}]},
            usage: {input: 150, output: 20, reasoning: 6},
          };
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'All done.'}, usage: {input: 180, output: 15}};
      },
    },
  });
  try {
    const task = app.ensemble.dispatch('techne', 'Inspect files');
    await task.done;
    assert.equal(app.store.activities.get('tg-stage1', task.activityId)?.status, 'completed');
    assert.equal(seen.length, 3);

    // Turn 2 received the Stage 1 notice right after the tool result; cache prefix (system, tools) stayed identical
    assert.equal(seen[1]!.system, seen[0]!.system);
    assert.deepEqual(seen[1]!.tools, seen[0]!.tools);
    assert.equal(seen[1]!.thinkingEffort, undefined);
    const turn2Tail = seen[1]!.messages.at(-1);
    assert.equal(turn2Tail?.role, 'context');
    if (turn2Tail?.role === 'context') {
      assert.equal(turn2Tail.kind, 'reminder');
      assert.match(turn2Tail.text, /You have spent about 12 tokens \(5s\) thinking\./);
    }

    // Turn 3: answered Stage 1 reminder was dropped on standard provider, and Turn 2's 6 tokens did NOT trigger a second notice
    assert.doesNotMatch(JSON.stringify(seen[2]!.messages), /You have spent about/);

    // Ledger recorded exactly one Stage 1 step event and one quiet [Thinking] timeline notice
    const entries = await app.journal.load('tg-stage1', 'techne');
    const guardSteps = entries.filter(e => e.step?.thinkingGuard).map(e => e.step!.thinkingGuard!);
    assert.equal(guardSteps.length, 1);
    assert.equal(guardSteps[0]!.stage, 1);
    assert.equal(guardSteps[0]!.action, 'notice');
    assert.equal(guardSteps[0]!.tokens, 12);
    assert.equal(guardSteps[0]!.ms, 5000);

    const notices = app.store.getSnapshot().messages.filter(m => m.systemEventKind === 'task_notice').map(m => m.text);
    assert.ok(notices.some(text => /\[Thinking\] Extended reasoning \(~12 tokens, 5s\)/.test(text)), JSON.stringify(notices));
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('Stage 3 keeps lowered effort through a refused batch and restores it after the first executed batch', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-escalate-'));
  let now = 100_000;
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high'},
    kernel: {
      max_retries: 0,
      thinking_guard: {
        enabled: true,
        notice_tokens: 10,
        notice_seconds: 0,
        interrupt_tokens: 20,
        interrupt_seconds: 0,
        downgrade_tokens: 30,
        downgrade_seconds: 0,
      },
    },
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const abortedFlags: boolean[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'tg-escalate',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    clock: () => now,
    provider: {
      async respond(request, emit, signal): Promise<ModelTurn> {
        seen.push(request);
        const turn = seen.length;
        if (turn === 1) {
          emit({kind: 'reasoning', text: reasoningOfTokens(12, 'x')});
          now += 4000;
          assert.equal(signal.aborted, false);
          emit({kind: 'reasoning', text: reasoningOfTokens(10, 'y')}); // 22 >= 20 -> Stage 2 abort
          abortedFlags.push(signal.aborted);
          signal.throwIfAborted();
        }
        if (turn === 2) {
          emit({kind: 'reasoning', text: reasoningOfTokens(10, 'z')}); // cumulative 32 >= 30 -> Stage 3 abort + downgrade
          now += 3000;
          abortedFlags.push(signal.aborted);
          signal.throwIfAborted();
        }
        if (turn === 3) {
          return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'invalid', name: 'Glob', arguments: '{}'}]}};
        }
        if (turn === 4) {
          return {
            stop: 'tools',
            message: {role: 'assistant', text: '', toolCalls: [{id: 'g1', name: 'glob', arguments: JSON.stringify({pattern: '*.none'})}]},
            usage: {input: 200, output: 20},
          };
        }
        if (turn === 5) {
          return {stop: 'complete', message: {role: 'assistant', text: 'Round 1 finished.'}, usage: {input: 250, output: 15}};
        }
        // Round 2 (new human message / new activity) -> effort restored!
        return {stop: 'complete', message: {role: 'assistant', text: 'Round 2 finished.'}, usage: {input: 300, output: 15}};
      },
    },
  });
  try {
    const r1 = app.ensemble.dispatch('techne', 'Inspect the project', 'direct');
    await r1.done;
    assert.equal(app.store.activities.get('tg-escalate', r1.activityId)?.status, 'completed');
    assert.deepEqual(abortedFlags, [true, true]);
    assert.equal(seen.length, 5);

    // Turn 2: Stage 2 reminder present, partial reasoning NOT replayed, effort still default (undefined), system/tools unchanged
    assert.equal(seen[1]!.system, seen[0]!.system);
    assert.deepEqual(seen[1]!.tools, seen[0]!.tools);
    assert.equal(seen[1]!.thinkingEffort, undefined);
    const m1 = JSON.stringify(seen[1]!.messages);
    assert.match(m1, /Thinking was stopped after about 22 tokens \(4s\) with no tool call\./);
    assert.doesNotMatch(m1, /xxxxxxxx/);

    // Turn 3: Stage 3 downgraded effort high -> low and told the model why
    assert.equal(seen[2]!.thinkingEffort, 'low');
    assert.match(JSON.stringify(seen[2]!.messages), /Thinking effort has been lowered from high to low until a tool batch runs/);
    assert.doesNotMatch(JSON.stringify(seen[2]!.messages), /zzzzzzzz/);

    assert.equal(seen[3]!.thinkingEffort, 'low');
    assert.ok(seen[3]!.messages.some(message => message.role === 'tool' && message.callId === 'invalid' && message.unexecuted));
    assert.equal(seen[4]!.thinkingEffort, undefined, 'the executed Glob restores configured effort within the same round');
    assert.ok(seen[4]!.messages.some(message => message.role === 'tool' && message.callId === 'g1' && !message.unexecuted));

    // Round 2 (new round): effort restored back to default (undefined)
    const r2 = app.ensemble.dispatch('techne', 'Start a new round', 'direct');
    await r2.done;
    assert.equal(seen.length, 6);
    assert.equal(seen[5]!.thinkingEffort, undefined);

    // Ledger recorded both Stage 2 and Stage 3 events + quiet timeline notices
    const entries = await app.journal.load('tg-escalate', 'techne');
    const guardSteps = entries.filter(e => e.step?.thinkingGuard).map(e => e.step!.thinkingGuard!);
    assert.equal(guardSteps.length, 2);
    assert.equal(guardSteps[0]!.stage, 2);
    assert.equal(guardSteps[0]!.action, 'interrupt');
    assert.equal(guardSteps[1]!.stage, 3);
    assert.equal(guardSteps[1]!.action, 'downgrade');
    assert.equal(guardSteps[1]!.fromEffort, 'high');
    assert.equal(guardSteps[1]!.toEffort, 'low');

    const notices = app.store.getSnapshot().messages.filter(m => m.systemEventKind === 'task_notice').map(m => m.text);
    assert.ok(notices.some(text => /\[Thinking\] Interrupted reasoning after ~22 tokens/.test(text)), JSON.stringify(notices));
    assert.ok(notices.some(text => /\[Thinking\] Interrupted reasoning after ~32 tokens.*Lowered thinking effort from high to low/.test(text)), JSON.stringify(notices));
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('mid-round human steer restores Stage 3 effort downgrade immediately', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-steer-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high'},
    kernel: {
      max_retries: 0,
      thinking_guard: {
        enabled: true,
        notice_tokens: 10,
        notice_seconds: 0,
        interrupt_tokens: 20,
        interrupt_seconds: 0,
        downgrade_tokens: 30,
        downgrade_seconds: 0,
      },
    },
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  let onTurn3Start!: () => void;
  const turn3Started = new Promise<void>(resolve => {onTurn3Start = resolve;});
  let releaseTurn3!: () => void;
  const turn3Release = new Promise<void>(resolve => {releaseTurn3 = resolve;});
  const app = await createTestApplication({
    cwd, config, sessionId: 'tg-steer',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request, emit, signal): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          emit({kind: 'reasoning', text: reasoningOfTokens(22)});
          signal.throwIfAborted();
        }
        if (seen.length === 2) {
          emit({kind: 'reasoning', text: reasoningOfTokens(10)});
          signal.throwIfAborted();
        }
        if (seen.length === 3) {
          onTurn3Start();
          await turn3Release;
          return {stop: 'complete', message: {role: 'assistant', text: ''}, usage: {input: 150, output: 20}};
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Steered and finished.'}, usage: {input: 200, output: 15}};
      },
    },
  });
  try {
    const task = app.ensemble.dispatch('techne', 'Work on task');
    await turn3Started;
    assert.equal(seen[2]!.thinkingEffort, 'low', 'effort downgraded on Turn 3');
    // Steer a new human message while Turn 3 is running
    const injected = await app.ensemble.injectTaskMessage('techne', 'Change direction now', 'direct', undefined, 'queue', {inputKind: 'human'});
    assert.equal(injected, true);
    releaseTurn3();
    await task.done;
    assert.equal(seen.length, 4);
    assert.equal(seen[3]!.thinkingEffort, undefined, 'human steer restored thinking effort immediately');
    assert.match(JSON.stringify(seen[3]!.messages), /Change direction now/);
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('provider without effort levels skips Stage 3 downgrade without sending unsupported effort', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-no-effort-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'local', model: 'plain-model'},
    providers: {local: {base_url: 'http://127.0.0.1:9999/v1'}},
    models: {'local/plain-model': {context_window: 64_000, max_output_tokens: 16_384}},
    kernel: {
      max_retries: 0,
      thinking_guard: {
        enabled: true,
        notice_tokens: 10,
        notice_seconds: 0,
        interrupt_tokens: 20,
        interrupt_seconds: 0,
        downgrade_tokens: 30,
        downgrade_seconds: 0,
      },
    },
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'tg-no-effort',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request, emit, signal): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          emit({kind: 'reasoning', text: reasoningOfTokens(22)});
          signal.throwIfAborted();
        }
        if (seen.length === 2) {
          emit({kind: 'reasoning', text: reasoningOfTokens(12)});
          signal.throwIfAborted();
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Acted without downgrade.'}, usage: {input: 120, output: 15}};
      },
    },
  });
  try {
    const task = app.ensemble.dispatch('techne', 'Do the work');
    await task.done;
    assert.equal(app.store.activities.get('tg-no-effort', task.activityId)?.status, 'completed');
    assert.equal(seen.length, 3);
    assert.equal(seen[2]!.thinkingEffort, undefined, 'never sets thinkingEffort when provider has no levels');
    assert.equal(seen[2]!.thinking, undefined, 'never sets thinking: false when provider has no levels');
    assert.doesNotMatch(JSON.stringify(seen[2]!.messages), /effort has been lowered/);
    assert.match(JSON.stringify(seen[2]!.messages), /Thinking was stopped after about 34 tokens/);

    const entries = await app.journal.load('tg-no-effort', 'techne');
    const guardSteps = entries.filter(e => e.step?.thinkingGuard).map(e => e.step!.thinkingGuard!);
    assert.equal(guardSteps.length, 2);
    assert.equal(guardSteps[1]!.stage, 3);
    assert.equal(guardSteps[1]!.action, 'downgrade_skipped');

    const notices = app.store.getSnapshot().messages.filter(m => m.systemEventKind === 'task_notice').map(m => m.text);
    assert.ok(notices.some(text => /No lower reasoning level is available/.test(text)), JSON.stringify(notices));
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('appendOnlyHistory provider keeps thinking-guard reminder notes strictly append-only (cache-stable)', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-cache-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'anthropic', model: 'claude-sonnet-4-5', thinking_effort: 'high'},
    kernel: {
      max_retries: 0,
      thinking_guard: {
        enabled: true,
        notice_tokens: 10,
        notice_seconds: 0,
        interrupt_tokens: 20,
        interrupt_seconds: 0,
        downgrade_tokens: 30,
        downgrade_seconds: 0,
      },
    },
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createApplication({
    cwd, config, sessionId: 'tg-cache',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      capabilities: {...FALLBACK_CAPABILITIES, caching: 'anthropic', appendOnlyHistory: true},
      async respond(request, emit, signal): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          emit({kind: 'reasoning', text: reasoningOfTokens(22)});
          signal.throwIfAborted();
        }
        if (seen.length === 2) {
          emit({kind: 'reasoning', text: reasoningOfTokens(10)});
          signal.throwIfAborted();
        }
        if (seen.length === 3) {
          return {
            stop: 'tools',
            message: {role: 'assistant', text: '', toolCalls: [{id: 'g1', name: 'glob', arguments: JSON.stringify({pattern: '*.none'})}]},
            usage: {input: 200, output: 20},
          };
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Done with cache preserved.\n<synopsis title="Done">Cache preserved.</synopsis>'}, usage: {input: 250, output: 20}};
      },
    },
  });
  try {
    const task = app.ensemble.dispatch('techne', 'Keep cache intact', 'direct');
    await task.done;
    assert.equal(seen.length, 4);
    for (let i = 1; i < seen.length; i++) {
      assert.equal(seen[i]!.system, seen[0]!.system, `turn ${i + 1} system prefix unchanged`);
      assert.deepEqual(seen[i]!.tools, seen[0]!.tools, `turn ${i + 1} tools prefix unchanged`);
      const prev = seen[i - 1]!.messages;
      assert.deepEqual(seen[i]!.messages.slice(0, prev.length), prev, `turn ${i + 1} messages strictly extend turn ${i}`);
    }
    assert.equal(seen[2]!.thinkingEffort, 'medium', 'Claude steps high -> medium');
    assert.equal(seen[3]!.thinkingEffort, undefined, 'the tool batch restores the configured effort without rewriting history');
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

for (const effort of ['high', 'low'] as const) test(`headless at ${effort} keeps thinking after an executed tool batch in the same round`, {timeout: 25_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-headless-'));
  await mkdir(join(cwd, '.logox'), {recursive: true});
  await writeFile(join(cwd, '.logox', 'config.toml'), [
    '[provider]',
    'name = "deepseek"',
    'model = "deepseek-flash"',
    `thinking_effort = "${effort}"`,
    '[kernel]',
    'max_retries = 0',
    '[kernel.thinking_guard]',
    'enabled = true',
    'notice_tokens = 10',
    'notice_seconds = 0',
    'interrupt_tokens = 20',
    'interrupt_seconds = 0',
    'downgrade_tokens = 30',
    'downgrade_seconds = 0',
  ].join('\n'), 'utf8');

  let calls = 0;
  let stdout = '';
  let stderr = '';
  try {
    const exit = await runHeadless(['-p', 'Solve task', '--output', 'json', '--permission-mode', 'creative'], {
      cwd,
      env: {},
      stdout: chunk => {stdout += chunk;},
      stderr: chunk => {stderr += chunk;},
      resourceOptions: {home: cwd, boundary: cwd},
      authPath: join(cwd, 'auth.json'),
      provider: {
        async respond(request, emit, signal): Promise<ModelTurn> {
          calls++;
          assert.notEqual(request.thinkingEffort, 'off');
          assert.notEqual(request.thinking, false);
          if (calls === 1) {
            emit({kind: 'reasoning', text: reasoningOfTokens(22)});
            signal.throwIfAborted();
          }
          if (calls === 2) {
            emit({kind: 'reasoning', text: reasoningOfTokens(10)});
            signal.throwIfAborted();
          }
          if (calls === 3) {
            assert.equal(request.thinkingEffort, effort === 'high' ? 'low' : undefined);
            return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'glob', name: 'Glob', arguments: '{"pattern":"*.none"}'}]}};
          }
          assert.equal(calls, 4);
          assert.equal(request.thinkingEffort, undefined, 'configured effort restored after the tool batch');
          assert.ok(request.messages.some(message => message.role === 'tool' && message.callId === 'glob' && !message.unexecuted));
          emit({kind: 'reasoning', text: reasoningOfTokens(7)});
          signal.throwIfAborted();
          return {
            stop: 'complete',
            message: {role: 'assistant', text: 'Solved cleanly.\n<synopsis title="Solved">Recovered via guard.</synopsis>'},
            usage: {input: 150, output: 20, reasoning: 7},
          };
        },
      },
    });
    assert.equal(exit, 0, stderr);
    const report = JSON.parse(stdout) as {
      status: string;
      final: string;
      usage: {reasoningTokens?: number};
      thinkingGuard?: {notice: number; interrupt: number; downgrade: number; downgradeSkipped: number};
    };
    assert.equal(report.status, 'completed');
    assert.equal(report.final, 'Solved cleanly.');
    assert.equal(report.usage.reasoningTokens, 39);
    assert.deepEqual(report.thinkingGuard, {notice: 0, interrupt: 1, downgrade: Number(effort === 'high'), downgradeSkipped: Number(effort === 'low')});
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('Automa workers run staged thinking guard, log events to automa.jsonl, downgrade effort, and stall when exhausted', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-automa-'));
  const journalPath = join(cwd, 'automa.jsonl');
  const guardConfig = {
    enabled: true,
    notice_tokens: 10,
    notice_seconds: 0,
    interrupt_tokens: 20,
    interrupt_seconds: 0,
    downgrade_tokens: 30,
    downgrade_seconds: 0,
  };
  try {
    // 1. A rejected worker call keeps the override until the following call runs.
    const seen: ModelRequest[] = [];
    const result = await executeAutomaDispatch({
      jobs: [{
        id: 'T1',
        job: {brief: 'Inspect files', title: 'Inspect', scope: 'bounded'},
        grant: {writes: [], exclusive: []},
        system: 'worker system',
      }],
      parallel: 1,
      swarmName: 'Workers',
      signal: new AbortController().signal,
      cwd,
      root: cwd,
      sessionId: 'tg-automa',
      principal: 'techne',
      activityId: 'act-1',
      thinkingGuard: guardConfig,
      workers: new WorkerShelf(),
      journalPath,
      resolveModel: () => ({
        model: 'deepseek/deepseek-flash',
        thinking: {effort: 'high', levels: ['auto', 'off', 'low', 'high', 'max']},
        provider: {
          async respond(request, emit, signal): Promise<ModelTurn> {
            seen.push(request);
            if (seen.length === 1) {
              emit({kind: 'reasoning', text: reasoningOfTokens(22)});
              signal.throwIfAborted();
            }
            if (seen.length === 2) {
              emit({kind: 'reasoning', text: reasoningOfTokens(10)});
              signal.throwIfAborted();
            }
            if (seen.length === 3) {
              return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'invalid', name: 'Glob', arguments: '{}'}]}};
            }
            if (seen.length === 4) {
              return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'g1', name: 'Glob', arguments: '{"pattern":"*.none"}'}]}};
            }
            if (seen.length === 5) {
              return {
                stop: 'tools',
                message: {role: 'assistant', text: '', toolCalls: [{id: 'f1', name: 'Finish', arguments: JSON.stringify({status: 'done', summary: 'Worker recovered.'})}]},
                usage: {input: 100, output: 15},
              };
            }
            return {stop: 'complete', message: {role: 'assistant', text: 'Fallback.'}, usage: {input: 100, output: 10}};
          },
        },
      }),
      executeTool: async (_worker, call) => call.arguments === '{}'
        ? {text: 'pattern is missing', isError: true, unexecuted: true}
        : {text: 'ok', isError: false},
      trackWrites: () => () => {},
    });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /Worker recovered\./);
    assert.equal(seen.length, 5);
    assert.equal(seen[1]!.thinkingEffort, undefined);
    assert.match(JSON.stringify(seen[1]!.messages), /Thinking was stopped after about 22 tokens/);
    assert.equal(seen[2]!.thinkingEffort, 'low');
    assert.match(JSON.stringify(seen[2]!.messages), /Thinking effort has been lowered from high to low/);
    assert.equal(seen[3]!.thinkingEffort, 'low', 'worker keeps lowered effort after invalid arguments');
    assert.equal(seen[4]!.thinkingEffort, undefined, 'worker restores effort after executing Glob');
    assert.ok(seen[4]!.messages.some(message => message.role === 'tool' && message.callId === 'g1' && !message.isError));

    const journalLines = (await readFile(journalPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    const tgEvents = journalLines.filter(l => l.event === 'thinking_guard').map(l => l.guard as ThinkingGuardEvent);
    assert.equal(tgEvents.length, 2);
    assert.deepEqual(tgEvents.map(e => [e.stage, e.action]), [[2, 'interrupt'], [3, 'downgrade']]);

    // 2. Worker that continues spiraling even after Stage 3 ends cleanly as stalled
    const events: ThinkingGuardEvent[] = [];
    const messages: ModelMessage[] = [{role: 'user', text: 'Endless loop'}];
    const stalled = await runWorker({
      provider: {
        async respond(_request, emit, signal): Promise<ModelTurn> {
          emit({kind: 'reasoning', text: reasoningOfTokens(25)});
          signal.throwIfAborted();
          return {stop: 'complete', message: {role: 'assistant', text: ''}};
        },
      },
      model: 'deepseek/deepseek-flash',
      system: 'worker',
      tools: [],
      messages,
      signal: new AbortController().signal,
      cwd,
      sessionId: 'tg-automa-stall',
      workerId: 'w-stall',
      cacheKey: 'ck',
      retries: 0,
      thinkingGuard: guardConfig,
      thinking: {effort: 'high', levels: ['auto', 'off', 'low', 'high', 'max']},
      onThinkingGuard: event => {events.push(event);},
      terminal: {
        name: 'Finish',
        reminder: 'Call Finish.',
        alone: 'Call Finish alone.',
        accepted: 'Accepted.',
        settle: () => ({ok: true, value: 'ok'}),
      },
      executeCall: async () => ({text: 'ok', isError: false}),
    });
    assert.equal(stalled.kind, 'stalled');
    assert.match(stalled.lastText, /\[Thinking\] Reasoning continued past the limit/);
    assert.deepEqual(events.map(e => e.action), ['interrupt', 'downgrade']);
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('cumulative thinking across empty thinking-only replies crosses Stage 1 then Stage 2 (regex-chess pattern)', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-cumulative-'));
  let now = 200_000;
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high'},
    kernel: {
      max_retries: 0,
      thinking_guard: {
        enabled: true,
        notice_tokens: 10,
        notice_seconds: 0,
        interrupt_tokens: 20,
        interrupt_seconds: 0,
        downgrade_tokens: 30,
        downgrade_seconds: 0,
      },
    },
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'tg-cumulative',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    clock: () => now,
    provider: {
      async respond(request, emit, signal): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          // Turn 1: 12 tokens of pure thinking, stops complete with empty text (under Stage 2, over Stage 1)
          emit({kind: 'reasoning', text: reasoningOfTokens(12)});
          now += 6000;
          return {stop: 'complete', message: {role: 'assistant', text: '', reasoning: reasoningOfTokens(12)}, usage: {input: 100, output: 12, reasoning: 12}};
        }
        if (seen.length === 2) {
          // Turn 2: 4 tokens then 4s then 5 more tokens -> cumulative 21 >= 20, cumulative 10s -> Stage 2 mid-stream abort!
          emit({kind: 'reasoning', text: reasoningOfTokens(4)});
          now += 4000;
          emit({kind: 'reasoning', text: reasoningOfTokens(5)});
          assert.equal(signal.aborted, true, 'cumulative 12 + 9 = 21 crosses interrupt threshold 20');
          signal.throwIfAborted();
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Acted after Stage 2.'}, usage: {input: 150, output: 15}};
      },
    },
  });
  try {
    const task = app.ensemble.dispatch('techne', 'Solve regex-chess', 'direct');
    await task.done;
    assert.equal(app.store.activities.get('tg-cumulative', task.activityId)?.status, 'completed');
    assert.equal(seen.length, 3);
    assert.match(JSON.stringify(seen[1]!.messages), /You have spent about 12 tokens \(6s\) thinking\./);
    assert.match(JSON.stringify(seen[2]!.messages), /Thinking was stopped after about 21 tokens \(10s\) with no tool call\./);

    const entries = await app.journal.load('tg-cumulative', 'techne');
    const guardSteps = entries.filter(e => e.step?.thinkingGuard).map(e => e.step!.thinkingGuard!);
    assert.deepEqual(guardSteps.map(e => [e.stage, e.action]), [[1, 'notice'], [2, 'interrupt']]);
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});

test('thinking_guard disabled leaves existing reasoning_soft_cap untouched', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-tg-disabled-'));
  const config = await loadConfig(cwd, {
    provider: {name: 'deepseek', model: 'deepseek-flash', thinking_effort: 'high', reasoning_soft_cap: 15},
    kernel: {max_retries: 0, thinking_guard: {enabled: false}},
    permissions: {mode: 'creative'},
  }, {}, cwd, cwd);
  const seen: ModelRequest[] = [];
  const app = await createTestApplication({
    cwd, config, sessionId: 'tg-disabled',
    resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'),
    provider: {
      async respond(request, emit, signal): Promise<ModelTurn> {
        seen.push(request);
        if (seen.length === 1) {
          emit({kind: 'reasoning', text: reasoningOfTokens(16)});
          signal.throwIfAborted();
        }
        return {stop: 'complete', message: {role: 'assistant', text: 'Done via soft cap.'}, usage: {input: 100, output: 10}};
      },
    },
  });
  try {
    const task = app.ensemble.dispatch('techne', 'Run task');
    await task.done;
    assert.equal(app.store.activities.get('tg-disabled', task.activityId)?.status, 'completed');
    assert.equal(seen.length, 2);
    assert.match(JSON.stringify(seen[1]!.messages), /cut off at the output limit while thinking/i);
    const entries = await app.journal.load('tg-disabled', 'techne');
    assert.equal(entries.some(e => e.step?.thinkingGuard), false);
    const softNotice = app.store.getSnapshot().messages.find(m => m.kind === 'thinking' && m.step?.note?.includes('soft limit'));
    assert.ok(softNotice, 'soft cap note preserved');
  } finally {
    await app.close();
    await rm(cwd, {recursive: true, force: true});
  }
});
