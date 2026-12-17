import {formatRetryNotice, type RetryNotice} from '../src/runtime/retry-notice.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {normalizeMessages, type ModelMessage, type Provider} from '../src/runtime/messages.js';
import {ProviderError} from '../src/providers/http.js';
import {composeBaseSystemPrompt} from '../src/prompts/boundary.js';
import {createAgent} from '../src/kernel/agent.js';
import {EnsembleRuntime} from '../src/actors/ensemble.js';
import {Journal} from '../src/store/journal.js';
import {replaySession} from '../src/app/restore.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {ActorServices} from '../src/actors/services.js';
import {DynamicEnsemble} from '../src/actors/ensemble.js';
import {DeliveryQueue} from '../src/actors/delivery-queue.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {Resources} from '../src/resources/manager.js';
import {loadConfig} from '../src/config/config.js';
import {Tools, toolDefinitions} from '../src/tools/index.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {viewport} from '../src/tui/timeline/viewport.js';

test('a reader partway through a reply keeps the same Markdown rows during backoff, restart and replacement', () => {
  const f = fixture('director'), first = f.steps.thinking();
  const text = Array.from({length: 49}, (_, i) => `Paragraph **${i}** in the reply.`).join('\n\n');
  assert.equal(text.length, 1556);
  const id = f.store.message('s', 'logox', 'assistant', text, {activityId: 'main'});
  const initial = f.rows('logox').filter(r => r.messageId === id);
  const mid = initial.find(row => row.text.includes('Paragraph 25'))!;
  const anchor = {messageId: id, line: mid.line, sourceOffset: mid.sourceStart!};
  function reading() {
    const rows = f.rows('logox');
    assert.equal(rows.filter(row => row.messageId === id).length, initial.length);
    assert.equal(viewport(rows, 8, anchor).rows[0]?.text, mid.text);
    assert.equal(rows.filter(row => row.text.includes('Reply interrupted')).length, 1);
  }
  f.steps.interrupted(first); f.steps.endGroup('failed');
  f.store.updateMessage(id, {droppedByAttempt: first});
  const resume = f.steps.reconnecting({attempt: 1, max: 3});
  reading();
  resume();
  const second = f.steps.thinking();
  reading();
  f.store.message('s', 'logox', 'assistant', 'The replacement.', {activityId: 'main'});
  reading();
  f.steps.finish(second, 'completed'); f.steps.endGroup('completed');
  f.store.activities.update('s', 'main', {status: 'completed'});
  reading();
  const shown = lines(f.rows('logox'));
  assert.ok(shown.findIndex(line => line.includes('Reply interrupted')) < shown.indexOf('The replacement.'));
});

const retryNotice = (attempt: number): RetryNotice => ({kind: 'retry', attempt, max: 3});
type Where = 'actor' | 'director';

/** One owner whose request attempts drop: an actor card (seen from the Director and from its own window) or the Director's own round. */
function fixture(where: Where) {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  const ownerId = where === 'actor' ? 'techne' : 'logox', activityId = where === 'actor' ? 'k' : 'main';
  if (where === 'actor') {
    store.activities.create({sessionId: 's', activityId, ownerId, kind: 'actor', title: 'Build', taskTitle: 'Build the thing', status: 'running', stage: 'x', detail: ''});
    store.message('s', ownerId, 'user', 'Build it.', {activityId, inputKind: 'director', source: 'logox'});
  }
  let clock = 1_000_000;
  const steps = new Steps(store, {sessionId: 's', activityId, ownerId}, () => clock);
  const notice = (attempt: number, text: string) => store.system({id: randomUUID(), sessionId: 's', ownerId, activityId,
    time: Date.now(), text, networkNotice: retryNotice(attempt), presentation: 'timeline', kind: 'task_notice'});
  const rows = (view: string) => buildStageRows(store.getSnapshot(), 's', view, 140, where === 'actor' ? {k: true} : {}, null);
  const views = where === 'actor' ? ['logox', 'techne'] : ['logox'];
  return {store, steps, notice, rows, views, activityId, advance: (ms: number) => {clock += ms;}, now: () => clock};
}
const lines = (rows: ReturnType<typeof buildStageRows>) => rows.map(row => row.text.replace(/\s+/g, ' ').trim());
/** The dropped attempt: it thinks for `ms`, the connection drops, the loop announces the retry and waits. */
function drop(f: ReturnType<typeof fixture>, ms: number, n: number) {
  const id = f.steps.thinking(); f.store.appendMessage(id, 'reasoning ' + n);
  f.advance(ms);
  f.steps.interrupted(id); f.steps.endGroup('failed');
  return f.steps.reconnecting({attempt: n, max: 3});
}

for (const where of ['actor', 'director'] as const) {
  test(`${where}: a retry draws no row, only the Reconnecting state, and leaves nothing on recovery`, () => {
    const f = fixture(where);
    // (a) attempt 1 interrupted, backoff running -> no row: the state is the header's / the card's.
    const resume = drop(f, 155_246, 1);
    for (const view of f.views) {
      const text = lines(f.rows(view));
      assert.equal(text.filter(line => line.includes('[Network]')).length, 0, view + ': no retry row at all: ' + text.join('\n'));
      assert.ok(text.some(line => /Reconnecting/.test(line)), view + ': the header or card carries the state: ' + text.join('\n'));
      assert.ok(!text.some(line => /^[▸▾⊞ ]*Thinking$/.test(line)), view + ': no live Thinking row while waiting');
    }
    // (b) attempt 2 live after the reconnect: retry row disappears cleanly, live clock counts attempt 2 only.
    resume();
    const second = f.steps.thinking();
    f.advance(116_600);
    for (const view of f.views) {
      const rows = f.rows(view), text = lines(rows);
      assert.equal(text.filter(line => line.includes('[Network]')).length, 0, view + ': successful retry leaves nothing in timeline: ' + text.join('\n'));
      assert.ok(!text.some(line => /Reconnecting|Reconnected/.test(line)));
      const live = rows.findIndex(row => row.animation?.step?.state === 'running' && row.animation.step.title.includes('Thinking'));
      assert.ok(live >= 0, view + ': the live row is shown');
      assert.equal(rows[live]!.animation!.step!.elapsedMs, 0);
      assert.equal(rows[live]!.animation!.step!.runningSince, f.now() - 116_600, 'the live clock started with attempt 2');
    }
    // (b2) a second drop is still no row.
    f.steps.interrupted(second); f.steps.endGroup('failed'); f.steps.reconnecting({attempt: 2, max: 3});
    const text = lines(f.rows('logox'));
    assert.equal(text.filter(line => line.includes('[Network]')).length, 0, text.join('\n'));
  });

  test(`${where}: a final failure after retries collapses into one final row with expanded attempt history`, () => {
    const f = fixture(where);
    drop(f, 155_246, 1)();
    drop(f, 131_608, 2)();
    // The last attempt drops too; no notice follows because the retries are spent.
    const last = f.steps.thinking(); f.store.appendMessage(last, 'more');
    f.advance(90_000);
    f.steps.interrupted(last);
    f.store.activities.update('s', f.activityId, {status: 'failed', detail: '[Network] Connection failed.'});
    for (const view of f.views) {
      const text = lines(f.rows(view));
      const inActorCard = where === 'actor' && view === 'logox';
      if (inActorCard) {
        assert.ok(text.some(line => /^\[Network\] 3 failed requests · 6m 16s$/.test(line)), view + ': ' + text.join('\n'));
      } else {
        assert.ok(text.some(line => /^▮ \[Network\] Request failed · 6m 16s$/.test(line)), view + ': ' + text.join('\n'));
        assert.ok(text.some(line => /^⎿ Error · Connection failed after 3 retries/.test(line)), view + ': ' + text.join('\n'));
        assert.equal(text.filter(line => line.includes('[Network]')).length, 1, view + ': no duplicate failure card');
      }
      assert.ok(!text.some(line => /Reconnecting/.test(line)));
    }
  });
}

test('the timeline uses retry facts when the notice and activity text use different wording', () => {
  const f = fixture('director');
  const resume = drop(f, 250, 1);
  f.store.activities.update('s', f.activityId, {detail: 'Retry scheduled (99/99)'});
  f.notice(1, 'The provider will be contacted again.');
  const plain = formatRetryNotice({attempt: 9, max: 9, reason: 'Service unavailable'});
  f.store.message('s', 'logox', 'system', plain, {activityId: f.activityId});
  const text = lines(f.rows('logox')).join('\n');

  assert.match(text, /Reconnecting \(1\/3\)/);
  assert.doesNotMatch(text, /99\/99|The provider will be contacted again/);
  assert.match(text, /Retrying \(9\/9\)/, 'a notice without retry metadata stays a plain notice');
  resume();
});

test('attempts the connection dropped never reach the model request', () => {
  const messages: ModelMessage[] = [{role: 'user', text: 'Go'}, {role: 'assistant', text: 'partial output of a dropped attempt', reasoning: 'secret', contextExcluded: true}, {role: 'user', text: 'Continue'}];
  const projected = normalizeMessages(messages);
  assert.deepEqual(projected.map(message => message.role), ['user', 'user']);
  assert.ok(!JSON.stringify(projected).includes('partial output'));
});

test('a streamed partial reply of a dropped attempt is kept for the UI but is absent from the retried request, and the last drop is an interrupted row', {timeout: 15_000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-retry-rows-'));
  const store = new RuntimeStore();
  const requests: string[] = [];
  const provider: Provider = {async respond(request, delta) {
    requests.push(JSON.stringify(request.messages));
    delta({kind: 'text', text: 'PARTIAL-' + requests.length});
    throw new ProviderError('[Network] Stream interrupted: Connection closed (UND_ERR_SOCKET)', true, 'temporary', {phase: 'stream', code: 'UND_ERR_SOCKET', elapsedMs: 10, receivedBytes: 10});
  }};
  let retried = 0;
  const execute = createAgent({cwd: directory, store, tools: new Tools(directory), provider: () => provider, iterations: 0, retries: 1,
    retryProvider: async (context, _error, _diagnostic, networkNotice) => {
      retried++;
      store.system({id: randomUUID(), sessionId: context.sessionId, ownerId: context.ownerId, activityId: context.activityId, time: Date.now(), text: formatRetryNotice(networkNotice), networkNotice, presentation: 'timeline', kind: 'task_notice'});
      return true;
    },
    requestBase: async () => ({...composeBaseSystemPrompt({cwd: directory, ownerId: 'logox', builtinPrompt: 'Test'}), tools: toolDefinitions})});
  const ensemble = new EnsembleRuntime<string>('s', store, new Journal(join(directory, 'sessions')), execute, {handoff: async () => {}});
  try {
    const task = ensemble.dispatch('logox', 'Go', 'direct');
    await task.done.catch(() => {});
    assert.equal(retried, 1);
    assert.equal(requests.length, 2);
    assert.ok(!requests[1]!.includes('PARTIAL-1'), 'the dropped attempt is not replayed to the model');
    const attempts = store.getSnapshot().messages.filter(message => message.kind === 'thinking' && message.step?.groupId);
    assert.equal(attempts.length, 2);
    assert.ok(attempts.every(message => message.step!.state === 'failed' && message.step!.interrupted === true), 'both attempts end as interrupted rows');
    const text = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 140, {}, null));
    assert.ok(text.some(line => /^▮ \[Network\] Request failed · /.test(line)), text.join('\n'));
    assert.ok(text.some(line => /^⎿ Error · stream interrupted \(UND_ERR_SOCKET\) after 2 retries/.test(line)), text.join('\n'));
    const expanded = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 140, {[attempts[0]!.id]: true}, null));
    for (const rows of [text, expanded]) {
      assert.deepEqual(rows.filter(line => line.includes('PARTIAL-')), ['PARTIAL-1', 'PARTIAL-2']);
      assert.equal(rows.filter(line => line.includes('Reply interrupted')).length, 2);
    }
  } finally {await ensemble.close(); await rm(directory, {recursive: true, force: true});}
});

test('superseded network failure leaves nothing in timeline; terminal failure renders chronologically with wall time (director and actor)', () => {
  // 1. Superseded failure in Director round: activity a1 fails after 4 attempts, later wake a2 succeeds in same round -> no [Network] row.
  const store = new RuntimeStore();
  const t0 = 1_700_000_000_000;
  store.activities.create({sessionId: 's', activityId: 'a1', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: '', startedAt: t0});
  store.message('s', 'user', 'user', 'Build it.', {activityId: 'a1', inputKind: 'human', time: t0});
  const s1 = new Steps(store, {sessionId: 's', activityId: 'a1', ownerId: 'logox'}, () => t0 + 1000);
  const t1 = s1.thinking();
  store.appendMessage(t1, 'planning');
  s1.finish(t1, 'completed');
  store.message('s', 'logox', 'assistant', 'Dispatched companions.', {activityId: 'a1', time: t0 + 1500});
  const fail1 = s1.thinking();
  s1.interrupted(fail1, {attempt: 4, max: 3, reason: 'HTTP 503 service unavailable', provider: 'workbuddy', model: 'deepseek-v4', startedAt: t0 + 2000, endedAt: t0 + 6500});
  store.activities.update('s', 'a1', {status: 'failed', detail: 'Model service temporarily unavailable\nworkbuddy · deepseek-v4 · HTTP 503 · 4 attempts', finishedAt: t0 + 6500});
  store.system({id: randomUUID(), sessionId: 's', ownerId: 'logox', activityId: 'a1', time: t0 + 6600,
    text: 'Execution failed: Model service temporarily unavailable', presentation: 'timeline', kind: 'model_error'});

  // Before a2 runs, a1's terminal failure shows AFTER Thought and AFTER earlier prose (chronological, NOT hoisted above Thought), with 4s wall time.
  const beforeRows = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 140, {}, null));
  const thoughtIdx = beforeRows.findIndex(line => line.includes('Thought for'));
  const proseIdx = beforeRows.findIndex(line => line.includes('Dispatched companions.'));
  const failIdx = beforeRows.findIndex(line => line.includes('[Network] workbuddy / deepseek-v4'));
  assert.ok(thoughtIdx >= 0 && proseIdx > thoughtIdx && failIdx > proseIdx, 'terminal failure renders chronologically after thought and prose:\n' + beforeRows.join('\n'));
  assert.match(beforeRows[failIdx]!, /· 4s$/, 'wall time from first attempt to final failure');
  assert.match(beforeRows[failIdx + 1]!, /^⎿ Error · HTTP 503 service unavailable after 4 retries/);

  // Now a later Director wake a2 in the same round does work -> a1's failure is superseded and disappears.
  store.activities.create({sessionId: 's', activityId: 'a2', rootActivityId: 'a1', ownerId: 'logox', kind: 'director', title: 'Wake', status: 'running', stage: 'x', detail: '', startedAt: t0 + 10_000});
  store.message('s', 'logox', 'assistant', 'Final delivery.', {activityId: 'a2', time: t0 + 12_000});
  store.activities.update('s', 'a2', {status: 'completed', finishedAt: t0 + 12_000});
  const afterRows = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 140, {}, null));
  assert.equal(afterRows.filter(line => line.includes('[Network]')).length, 0, 'superseded failure leaves nothing in timeline:\n' + afterRows.join('\n'));

  // 2. Same superseded rule in an actor's own window.
  const aStore = new RuntimeStore();
  aStore.activities.create({sessionId: 's', activityId: 'k1', ownerId: 'kalon', kind: 'actor', title: 'Art', status: 'running', stage: 'x', detail: '', startedAt: t0});
  aStore.message('s', 'kalon', 'user', 'Draw SVG.', {activityId: 'k1', inputKind: 'director', source: 'logox', time: t0});
  const ks1 = new Steps(aStore, {sessionId: 's', activityId: 'k1', ownerId: 'kalon'}, () => t0 + 500);
  const kt1 = ks1.thinking();
  ks1.interrupted(kt1, {attempt: 4, max: 3, reason: 'HTTP 503 service unavailable', provider: 'workbuddy', model: 'deepseek-v4', startedAt: t0 + 500, endedAt: t0 + 5500});
  aStore.activities.update('s', 'k1', {status: 'failed', detail: 'Model service temporarily unavailable\nworkbuddy · deepseek-v4 · HTTP 503 · 4 attempts', finishedAt: t0 + 5500});
  const kBefore = lines(buildStageRows(aStore.getSnapshot(), 's', 'kalon', 140, {}, null));
  assert.ok(kBefore.some(line => /\[Network\] workbuddy \/ deepseek-v4 · 5s$/.test(line)), kBefore.join('\n'));
  assert.ok(kBefore.some(line => /^⎿ Error · HTTP 503 service unavailable after 4 retries/.test(line)), kBefore.join('\n'));
  aStore.activities.create({sessionId: 's', activityId: 'k2', rootActivityId: 'k1', ownerId: 'kalon', kind: 'actor', title: 'Art follow-up', status: 'completed', stage: 'Completed', detail: '', startedAt: t0 + 6000, finishedAt: t0 + 8000});
  aStore.message('s', 'kalon', 'assistant', 'SVG done.', {activityId: 'k2', time: t0 + 8000});
  const kAfter = lines(buildStageRows(aStore.getSnapshot(), 's', 'kalon', 140, {}, null));
  assert.equal(kAfter.filter(line => line.includes('[Network]')).length, 0, 'superseded actor failure hidden:\n' + kAfter.join('\n'));
});

test('restore matches live for retry count, wall time, superseded failures, and hides stale actor retry notices', {timeout: 15_000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-retry-restore-'));
  try {
    const journal = new Journal(join(dir, 'sessions'));
    const t0 = 1_700_000_000_000;
    // Director activity d1: normal turn, then fails after 4 attempts (only final attempt persisted to ledger, 3 retry notices in events.json).
    await journal.append({version: 1, sessionId: 'rs', ownerId: 'logox', activityId: 'd1', role: 'user', text: 'Ship it.', inputKind: 'human', time: t0});
    await journal.append({version: 1, sessionId: 'rs', ownerId: 'logox', activityId: 'd1', role: 'assistant', text: 'Working on it.', message: {role: 'assistant', text: 'Working on it.', reasoning: 'thinking'}, step: {title: 'Thinking', groupId: 'g1', state: 'completed', elapsedMs: 1200}, time: t0 + 1500});
    await journal.append({version: 1, sessionId: 'rs', ownerId: 'logox', activityId: 'd1', role: 'assistant', text: 'The final fragment', message: {role: 'assistant', text: 'The final fragment'}, step: {title: 'Thinking', groupId: 'g2', state: 'failed', interrupted: true, elapsedMs: 300, retry: {attempt: 4, max: 3, reason: 'HTTP 503 service unavailable', provider: 'workbuddy', model: 'deepseek-v4'}}, time: t0 + 7000});
    await journal.checkpoint('rs', {activityId: 'd1', ownerId: 'logox', rootActivityId: 'd1', inputKind: 'human', source: 'direct', prompt: 'Ship it.', status: 'failed', time: t0, stopReason: 'error', error: 'Model service temporarily unavailable\nworkbuddy · deepseek-v4 · HTTP 503 · 4 attempts'});
    const systemRetry = (ownerId: string, activityId: string, attempt: number, time: number) => {
      const networkNotice = {...retryNotice(attempt), reason: 'Service unavailable (HTTP 503)'};
      return journal.appendSystem({version: 1, id: randomUUID(), sessionId: 'rs', ownerId, activityId, time, kind: 'task_notice',
        text: formatRetryNotice(networkNotice), networkNotice, presentation: 'timeline'});
    };
    await systemRetry('logox', 'd1', 1, t0 + 2000);
    await systemRetry('logox', 'd1', 2, t0 + 3000);
    await systemRetry('logox', 'd1', 3, t0 + 4500);
    await journal.appendSystem({version: 1, id: randomUUID(), sessionId: 'rs', ownerId: 'logox', activityId: 'd1', time: t0 + 7100, kind: 'model_error', text: 'Execution failed: Model service temporarily unavailable', presentation: 'timeline'});

    // Actor activity k1: had 2 retries that SUCCEEDED (so no interrupted step in ledger, only retry notices in events.json).
    await journal.append({version: 1, sessionId: 'rs', ownerId: 'kalon', activityId: 'k1', role: 'user', text: 'Draw it.', inputKind: 'director', source: 'logox', time: t0 + 1000});
    await systemRetry('kalon', 'k1', 1, t0 + 1200);
    await systemRetry('kalon', 'k1', 2, t0 + 1800);
    await journal.append({version: 1, sessionId: 'rs', ownerId: 'kalon', activityId: 'k1', role: 'assistant', text: 'Finished drawing.', message: {role: 'assistant', text: 'Finished drawing.'}, step: {title: 'Thinking', groupId: 'kg1', state: 'completed', elapsedMs: 1100}, time: t0 + 3000});
    await journal.checkpoint('rs', {activityId: 'k1', ownerId: 'kalon', rootActivityId: 'd1', parentActivityId: 'd1', inputKind: 'director', source: 'logox', prompt: 'Draw it.', status: 'completed', time: t0 + 1000, stopReason: 'completed'});

    const config = await loadConfig(dir, {}, {}, dir, dir);
    const actors = new ActorCatalog(dir, {home: dir}); await actors.load();
    const rStore = new RuntimeStore();
    const deliveries = new DeliveryQueue('rs', journal);
    const ensemble = new DynamicEnsemble('rs', rStore, journal, async () => {}, {concurrency: 'actor', deliveries, member: o => actors.find(o), handoff: async () => {}});
    const actorServices = new ActorServices({projectDir: dir, sessionId: 'rs', catalog: actors, config, journal, deliveries, registry: new ProviderRegistry(config, {}),
      resources: new Resources(dir, {home: dir, boundary: dir}), getSnapshot: () => rStore.getSnapshot(), getActiveTask: () => undefined,
      canReceiveMessage: () => true, requireIdle() {}, enqueue: (o, p, s, or) => ensemble.dispatch(o, p, s, or),
      pauseBatch: () => {}, resumeBatch: () => {}});
    const checkpoints = await journal.activeTasks('rs');
    const replay = await replaySession({session: 'rs', journal, store: rStore, ensemble, actors, actorServices, notice: () => {}, checkpoints, owners: ['logox', 'kalon'], savedModels: []});
    await replay.heldTail(); replay.stopHeld();

    // Director view: terminal failure preserves attempt count (4 retries), wall duration (5s from first notice to final fail), and chronological position.
    const logoxLines = lines(buildStageRows(rStore.getSnapshot(), 'rs', 'logox', 140, {}, null));
    const thoughtIdx = logoxLines.findIndex(line => line.includes('Thought for'));
    const proseIdx = logoxLines.findIndex(line => line.includes('Working on it.'));
    const failIdx = logoxLines.findIndex(line => line.includes('[Network] workbuddy / deepseek-v4'));
    assert.ok(thoughtIdx >= 0 && proseIdx > thoughtIdx && failIdx > proseIdx, logoxLines.join('\n'));
    assert.equal(logoxLines.filter(line => line === 'The final fragment').length, 1);
    assert.equal(logoxLines.filter(line => line.includes('Reply interrupted')).length, 1);
    assert.match(logoxLines[failIdx]!, /· 5s$/, logoxLines[failIdx]!);
    assert.match(logoxLines[failIdx + 1]!, /^⎿ Error · HTTP 503 service unavailable after 4 retries/, logoxLines[failIdx + 1]!);
    assert.equal(logoxLines.filter(line => line.includes('Retrying')).length, 0, 'no dangling Retrying rows in director view');

    // Actor window: stale Retrying notices from succeeded retry leave nothing behind.
    const kalonLines = lines(buildStageRows(rStore.getSnapshot(), 'rs', 'kalon', 140, {}, null));
    assert.equal(kalonLines.filter(line => line.includes('[Network]') || line.includes('Retrying')).length, 0, 'stale actor retry notices hidden:\n' + kalonLines.join('\n'));
    assert.ok(kalonLines.some(line => line.includes('Finished drawing.')), kalonLines.join('\n'));

    actorServices.close(); await ensemble.close();
  } finally {await rm(dir, {recursive: true, force: true});}
});
