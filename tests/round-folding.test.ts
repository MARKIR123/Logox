import test, {mock} from 'node:test';
import {CacheKeeper} from '../src/kernel/cache-keepalive.js';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/store/journal.js';
import {createTestApplication} from './runtime-fixture.js';
import {ContextManager, type ContextOptions} from '../src/context/manager.js';
import {formatPlanDigest} from '../src/context/round-memory.js';
import {estimateRequest, estimateText} from '../src/context/budget.js';
import {contextPolicySchema, loadConfig, modelSettings} from '../src/config/config.js';
import {cacheLifetimeMs, LONG_CACHE_MS, SHORT_CACHE_MS} from '../src/providers/cache.js';
import {builtinActors} from '../src/actors/builtins.js';
import {parseActor, serializeActor} from '../src/actors/definitions.js';
import {Ensemble} from '../src/actors/ensemble.js';
import {RuntimeStore} from '../src/runtime/store.js';
import type {ModelRequest, Provider} from '../src/runtime/messages.js';
import type {RoundStatus} from '../src/context/contracts.js';

const SESSION = 's';
const base = {system: 'rules', tools: []};
const signal = new AbortController().signal;
const noModel = () => {throw new Error('A routine fold must not ask the model.');};

async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), 'logox-round-folding-'));
  return {directory, journal: new Journal(directory), cleanup: () => rm(directory, {recursive: true, force: true})};
}
/** One closed round: the human task, a working reply, and the round record with `status`. */
async function round(journal: Journal, ownerId: string, activityId: string, status: RoundStatus = 'completed', chars = 400, time?: number) {
  const id = {version: 1 as const, sessionId: SESSION, ownerId, activityId};
  await journal.append({...id, role: 'user', text: 'task ' + activityId, ...(time !== undefined ? {time} : {})});
  await journal.append({...id, role: 'assistant', text: 'work '.repeat(Math.ceil(chars / 5)) + activityId, ...(time !== undefined ? {time} : {})});
  await journal.finishRecord(SESSION, ownerId, activityId, status);
}
const open = (journal: Journal, ownerId: string, activityId: string, text = 'current task') =>
  journal.append({version: 1, sessionId: SESSION, ownerId, activityId, role: 'user', text});
const root = (journal: Journal, ownerId: string, activityId: string, rootActivityId: string, extra: {resumeTaskId?: string} = {}) =>
  journal.checkpoint(SESSION, {activityId, ownerId, prompt: 'p', source: 'logox', status: 'completed', time: Date.now(), rootActivityId, ...extra});
const folds = async (journal: Journal, ownerId: string) =>
  [...(await journal.loadContext(SESSION, ownerId, await journal.load(SESSION, ownerId)))?.folded ?? []].sort((a, b) => a - b);
const options = (journal: Journal, extra: Partial<ContextOptions> = {}, policy: object = {}): ContextOptions => ({cwd: tmpdir(), journal, maxOutput: 256,
  model: () => ({identity: 'test', window: 131072}), summarizer: noModel,
  policy: ({ownerId}) => contextPolicySchema.parse({keep_recent_rounds: ownerId === 'logox' ? 2 : 0, keep_recent_tools: 0, ...policy}), ...extra});
const coldClock = {now: () => Date.now() + 2 * 3_600_000};
const texts = (request: ModelRequest) => request.messages.map(message => message.text);

test('resume measures the saved projection without performing maintenance or clipping an invalid view', async t => {
  const f = await workspace(), identity = {sessionId: SESSION, ownerId: 'techne'};
  try {
    await round(f.journal, identity.ownerId, 'past', 'completed', 80_000);
    await open(f.journal, identity.ownerId, 'next');
    const active = new ContextManager(options(f.journal, coldClock));
    const {request} = await active.prepare(identity, {system: '', tools: []}, signal, false, {keepLast: false});
    assert.deepEqual(await folds(f.journal, identity.ownerId), [0]);
    const save = t.mock.method(f.journal, 'saveContext'), report = t.mock.fn(), summarizer = t.mock.fn(noModel);
    const config = options(f.journal, {model: () => ({identity: 'test', window: 16_000}), report, summarizer});
    const resumed = new ContextManager(config);
    await resumed.restoreReading(identity);
    const reading = resumed.status(identity)!;
    assert.equal(reading.input, estimateRequest(request));
    assert.equal(reading.estimated, true);
    assert.deepEqual(reading.categories, active.status(identity)?.categories);
    t.mock.method(f.journal, 'loadContext', async () => {throw new Error('Invalid saved view');});
    const fallback = new ContextManager(config);
    await fallback.restoreReading(identity);
    assert.ok(fallback.status(identity)!.input > 16_000);
    for (const fn of [save, report, summarizer]) assert.equal(fn.mock.callCount(), 0);
  } finally {await f.cleanup();}
});

test('an in-flight resume never replaces a provider reading', async () => {
  const f = await workspace(), identity = {sessionId: SESSION, ownerId: 'techne'};
  try {
    await open(f.journal, identity.ownerId, 'next');
    const config = options(f.journal), manager = new ContextManager(config);
    const restoring = manager.restoreReading(identity);
    manager.observe(identity, {...base, messages: []}, {message: {role: 'assistant', text: 'ok'}, stop: 'complete',
      usage: {input: 900, output: 10}}, config.model(identity));
    await restoring;
    assert.equal(manager.status(identity)?.input, 910);
    assert.equal(manager.status(identity)?.estimated, false);
  } finally {await f.cleanup();}
});

test('a failed or cancelled companion round stays in full until its Director round is closed, then folds as its runtime line', async () => {
  const f = await workspace();
  try {
    for (const [owner, status, marker] of [['techne', 'failed', '[failed]'], ['kalon', 'cancelled', '[interrupted]']] as const) {
      await open(f.journal, 'logox', 'dir-' + owner, 'build it');
      await round(f.journal, owner, 'stopped-' + owner, status);
      await root(f.journal, owner, 'stopped-' + owner, 'dir-' + owner);
      await round(f.journal, owner, 'fine-' + owner);
      await root(f.journal, owner, 'fine-' + owner, 'other-root');
      await open(f.journal, owner, 'next-' + owner);
      const identity = {sessionId: SESSION, ownerId: owner, activityId: 'next-' + owner};
      const manager = new ContextManager(options(f.journal, coldClock));
      await manager.roundStart(identity, base, signal, {keepLast: false});
      assert.deepEqual(await folds(f.journal, owner), [2], owner + ': only the ordinary round folds while the Director round is open');
      assert.ok(texts((await manager.prepare(identity, base, signal)).request).some(text => text.startsWith('work ')), 'the stopped round keeps its detail');
      // The Director round that dispatched it closes (its record exists in the Director ledger).
      await f.journal.append({version: 1, sessionId: SESSION, ownerId: 'logox', activityId: 'dir-' + owner, role: 'assistant', text: 'accepted'});
      await f.journal.finishRecord(SESSION, 'logox', 'dir-' + owner, 'completed');
      await manager.roundStart(identity, base, signal, {keepLast: false});
      assert.deepEqual(await folds(f.journal, owner), [0, 2], owner + ': the stopped round folds once its root task ended');
      const request = (await manager.prepare(identity, base, signal)).request;
      assert.ok(texts(request).some(text => text.startsWith('T1|') && text.includes(marker + ' ')), 'it renders its runtime-written ' + marker + ' line');
      assert.ok(!texts(request).some(text => text.startsWith('work ')));
    }
  } finally {await f.cleanup();}
});

test('the folded callback fires once per saved fold and never when nothing folds', async () => {
  const f = await workspace();
  try {
    await round(f.journal, 'techne', 'r1'); await root(f.journal, 'techne', 'r1', 'old-root');
    await open(f.journal, 'techne', 'next');
    const folded: string[] = [];
    const manager = new ContextManager(options(f.journal, {...coldClock, folded: identity => {folded.push(identity.ownerId);}}));
    const identity = {sessionId: SESSION, ownerId: 'techne', activityId: 'next'};
    await manager.roundStart(identity, base, signal, {keepLast: true});
    assert.deepEqual(folded, [], 'a task that continues the latest root folds nothing');
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(folded, ['techne']);
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(folded, ['techne'], 'already folded: no second callback');
  } finally {await f.cleanup();}
});

test('a stopped round that was resumed to completion is an ordinary round', async () => {
  const f = await workspace();
  try {
    await open(f.journal, 'logox', 'dir', 'build it');
    await round(f.journal, 'techne', 'stopped', 'failed');
    await root(f.journal, 'techne', 'stopped', 'dir');
    await round(f.journal, 'techne', 'retry'); // `resumeTask` starts a new activity of the same root task
    await root(f.journal, 'techne', 'retry', 'dir', {resumeTaskId: 'stopped'});
    await open(f.journal, 'techne', 'next');
    await new ContextManager(options(f.journal, coldClock)).roundStart({sessionId: SESSION, ownerId: 'techne', activityId: 'next'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'techne'), [0, 2], 'the Director round is still open, yet the resumed round no longer holds');
  } finally {await f.cleanup();}
});

test('a stopped round whose resumption was not completed stays pinned', async () => {
  const f = await workspace();
  try {
    await open(f.journal, 'logox', 'dir', 'build it');
    await round(f.journal, 'techne', 'stopped', 'cancelled');
    await root(f.journal, 'techne', 'stopped', 'dir');
    await round(f.journal, 'techne', 'retry', 'failed');
    await root(f.journal, 'techne', 'retry', 'dir', {resumeTaskId: 'stopped'});
    await open(f.journal, 'techne', 'next');
    await new ContextManager(options(f.journal, coldClock)).roundStart({sessionId: SESSION, ownerId: 'techne', activityId: 'next'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'techne'), []);
  } finally {await f.cleanup();}
});

test('the watermark fallback may still fold pinned rounds', async () => {
  const f = await workspace();
  try {
    await open(f.journal, 'logox', 'dir', 'build it');
    await round(f.journal, 'techne', 'stopped', 'failed', 9000);
    await root(f.journal, 'techne', 'stopped', 'dir');
    await open(f.journal, 'techne', 'next');
    const result = await new ContextManager(options(f.journal, {}, {max_budget_tokens: 1500}))
      .prepare({sessionId: SESSION, ownerId: 'techne', activityId: 'next'}, base, signal);
    assert.equal(result.compacted, true);
    assert.deepEqual(await folds(f.journal, 'techne'), [0]);
  } finally {await f.cleanup();}
});

test('Logox pins a stopped round until a later round completes normally', async () => {
  const f = await workspace();
  try {
    await round(f.journal, 'logox', 'l1');
    await round(f.journal, 'logox', 'l2', 'cancelled');
    await round(f.journal, 'logox', 'l3', 'failed');
    await round(f.journal, 'logox', 'l4');
    await round(f.journal, 'logox', 'l5');
    await open(f.journal, 'logox', 'l6');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'l6'};
    // Cache expired: fold all but the latest two rounds. l2 and l3 have a normal completion after them (l4, l5), so they fold.
    const manager = new ContextManager(options(f.journal, {cacheLifetime: () => ({ms: 1, confidence: 'known'}), now: () => Date.now() + 10_000}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 2, 4]);
    // Without a later completed round the stopped ones stay.
    await rm(join(f.directory), {recursive: true, force: true}); await mkdir(f.directory, {recursive: true});
    const journal = new Journal(f.directory);
    await round(journal, 'logox', 'm1');
    await round(journal, 'logox', 'm2', 'cancelled');
    await round(journal, 'logox', 'm3', 'failed');
    await round(journal, 'logox', 'm4', 'failed');
    await open(journal, 'logox', 'm5');
    await new ContextManager(options(journal, {cacheLifetime: () => ({ms: 1, confidence: 'known'}), now: () => Date.now() + 10_000}))
      .roundStart({sessionId: SESSION, ownerId: 'logox', activityId: 'm5'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(journal, 'logox'), [0], 'only the ordinary round folds');
  } finally {await f.cleanup();}
});

const rework = {sessionId: SESSION, ownerId: 'kalon', activityId: 'rework'};
const lastReply = 1_000_000;

async function openRework(journal: Journal) {
  const first = {version: 1 as const, ...rework, activityId: 'first'};
  await journal.append({...first, role: 'user', inputKind: 'director', text: 'Draw the wheels.', time: 100});
  await journal.append({...first, role: 'assistant', text: 'Drawn.', time: 200,
    message: {role: 'assistant', text: 'Drawn.', reasoning: 'Old reasoning', signature: 'old',
      toolCalls: [{id: 'draw', name: 'Write', arguments: '{"file_path":"art.svg"}'}]}});
  await journal.append({...first, role: 'tool', text: 'saved', time: 250,
    message: {role: 'tool', text: 'saved', name: 'Write', callId: 'draw', isError: false}});
  const current = {version: 1 as const, ...rework};
  await journal.append({...current, roundId: 'first', role: 'user', inputKind: 'director', text: 'Align them.', time: 300});
  await journal.append({...current, role: 'assistant', text: 'Checking.', time: lastReply,
    message: {role: 'assistant', text: 'Checking.', reasoning: 'Current reasoning', signature: 'current',
      toolCalls: [{id: 'inspect', name: 'Read', arguments: '{"file_path":"art.svg"}'}]}});
  await journal.append({...current, role: 'tool', text: 'drawing', time: lastReply + 100,
    message: {role: 'tool', text: 'drawing', name: 'Read', callId: 'inspect', isError: false}});
}

test('a cold cache drops earlier thinking in the same open round but keeps the rework and its tool step across restart', async () => {
  const f = await workspace();
  try {
    await openRework(f.journal);
    const entries = await f.journal.load(SESSION, rework.ownerId);
    let foldCount = 0;
    const manager = new ContextManager(options(f.journal, {cacheLifetime: () => ({ms: SHORT_CACHE_MS, confidence: 'known'}), now: () => lastReply + SHORT_CACHE_MS,
      folded: () => {foldCount++;}}));
    const {request, compacted} = await manager.prepare(rework, base, signal);
    assert.deepEqual(request.messages[1], {role: 'assistant', text: 'Drawn.',
      toolCalls: [{id: 'draw', name: 'Write', arguments: '{"file_path":"art.svg"}'}]});
    assert.deepEqual(request.messages[2], entries[2]!.message);
    assert.deepEqual(request.messages.slice(4), entries.slice(4).map(entry => entry.message));
    assert.equal(foldCount, 0);
    assert.equal(compacted, false);
    const saved = await f.journal.loadContext(SESSION, rework.ownerId, entries);
    assert.equal(saved?.thinkingCut, 3);
    assert.deepEqual(saved.folded, []);
    assert.equal(saved.memo, undefined);
    assert.equal(saved.working, undefined);
    const journal = new Journal(f.directory);
    assert.deepEqual(await journal.load(SESSION, rework.ownerId), entries);
    const restarted = new ContextManager(options(journal));
    assert.equal(JSON.stringify((await restarted.prepare(rework, base, signal)).request), JSON.stringify(request));
  } finally {await f.cleanup();}
});

test('warm caches and append-only protocols leave earlier thinking intact on rework', async () => {
  const f = await workspace();
  try {
    await openRework(f.journal);
    for (const [lifetime, age, appendOnly] of [[SHORT_CACHE_MS, SHORT_CACHE_MS - 1, false], [SHORT_CACHE_MS, LONG_CACHE_MS, true]] as const) {
      const manager = new ContextManager(options(f.journal, {cacheLifetime: () => ({ms: lifetime, confidence: 'known'}), now: () => lastReply + age}));
      await manager.roundStart(rework, base, signal, {keepLast: true}, appendOnly);
      const {request} = await manager.prepare(rework, base, signal, false, undefined, appendOnly);
      assert.deepEqual(request.messages.filter(m => m.role === 'assistant').map(m => m.reasoning), ['Old reasoning', 'Current reasoning']);
      assert.equal(await f.journal.loadContext(SESSION, rework.ownerId, await f.journal.load(SESSION, rework.ownerId)), undefined);
    }
  } finally {await f.cleanup();}
});

test('an unknown cache lifetime protects earlier thinking for one hour after the last reply', async () => {
  const f = await workspace();
  try {
    await openRework(f.journal);
    let now = lastReply + 59 * 60_000;
    const manager = new ContextManager(options(f.journal, {now: () => now}));
    const thinking = async () => (await manager.prepare(rework, base, signal)).request.messages
      .filter(m => m.role === 'assistant').map(m => m.reasoning);
    assert.deepEqual(await thinking(), ['Old reasoning', 'Current reasoning']);
    now = lastReply + 60 * 60_000;
    assert.equal(await manager.cacheExpired(rework, lastReply), true, 'the fallback expires at exactly one hour');
    now = lastReply + 61 * 60_000;
    assert.deepEqual(await thinking(), [undefined, 'Current reasoning']);
    assert.equal(await manager.cacheExpired(rework, undefined), false, 'expiry requires a reply timestamp');
  } finally {await f.cleanup();}
});

test('a human input, peer message or delivered report starts a new thinking boundary even within one activity', async () => {
  const f = await workspace();
  try {
    await openRework(f.journal);
    const manager = new ContextManager(options(f.journal, {cacheLifetime: () => ({ms: SHORT_CACHE_MS, confidence: 'known'}), now: () => lastReply + SHORT_CACHE_MS}));
    for (const inputKind of ['human', 'collaboration', 'actor'] as const) {
      await f.journal.append({version: 1, ...rework, role: 'user', inputKind, text: 'New input'});
      const {request} = await manager.prepare(rework, base, signal);
      assert.ok(request.messages.every(m => m.role !== 'assistant' || !m.reasoning && !m.signature));
      const entries = await f.journal.load(SESSION, rework.ownerId);
      assert.equal((await f.journal.loadContext(SESSION, rework.ownerId, entries))?.thinkingCut, entries.length - 1);
      await f.journal.append({version: 1, ...rework, role: 'assistant', text: 'Reply', time: lastReply,
        message: {role: 'assistant', text: 'Reply', reasoning: 'New reasoning'}});
    }
  } finally {await f.cleanup();}
});

async function summarized(journal: Journal, id: string) {
  const who = {version: 1 as const, sessionId: SESSION, ownerId: 'logox', activityId: id};
  await journal.append({...who, role: 'user', text: 'request ' + id});
  await journal.append({...who, role: 'assistant', text: '', message: {role: 'assistant', text: '', toolCalls: [{id, name: 'Read', arguments: '{}'}]}});
  const text = 'raw process '.repeat(1400);
  await journal.append({...who, role: 'tool', text, message: {role: 'tool', name: 'Read', text, callId: id, isError: false}});
  await journal.append({...who, role: 'assistant', text: 'done\n<synopsis title="' + id + '">Keep offline; tests pending: ' + id + '.</synopsis>'});
  await journal.finishRecord(SESSION, 'logox', id, 'completed');
}

for (const pressure of [false, true]) test('cold return prefers recent model summaries before tool archives; pressure=' + pressure, async () => {
  const f = await workspace();
  try {
    const id = {sessionId: SESSION, ownerId: 'logox', activityId: 'next'};
    await summarized(f.journal, 'first'); await summarized(f.journal, 'second');
    await open(f.journal, 'logox', 'next', 'continue here');
    const config = options(f.journal, coldClock, pressure ? {max_budget_tokens: 5000} : {});
    const manager = new ContextManager(config);
    const archive = mock.method(f.journal, 'archive');
    await manager.roundStart(id, base, signal, {keepLast: false});
    const sent = (await manager.prepare(id, base, signal)).request;
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 4]);
    assert.equal(archive.mock.callCount(), 0);
    assert.ok(texts(sent).some(s => s.startsWith('T2|second|Keep offline; tests pending: second.') && s.endsWith('|5-8')));
    assert.ok(texts(sent).includes('continue here'));
    assert.ok(!texts(sent).join('').includes('raw process'));
    assert.deepEqual((await new ContextManager({...config, journal: new Journal(f.directory)}).prepare(id, base, signal)).request, sent);
    assert.equal((await f.journal.loadRaw(SESSION, 'logox')).length, 9);
  } finally {await f.cleanup();}
});

test('cold recent expansion leaves active work, outstanding peer work and a stopped tail intact', async () => {
  const f = await workspace();
  try {
    const id = {sessionId: SESSION, ownerId: 'logox', activityId: 'next'};
    await summarized(f.journal, 'first'); await round(f.journal, 'logox', 'halt', 'cancelled', 4000);
    await open(f.journal, 'logox', 'next');
    for (const extra of [{}, {...coldClock, peerWork: () => true}]) {
      await new ContextManager(options(f.journal, extra)).roundStart(id, base, signal, {keepLast: false});
      assert.deepEqual(await folds(f.journal, 'logox'), []);
    }
    await new ContextManager(options(f.journal, coldClock)).roundStart(id, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [0]);
  } finally {await f.cleanup();}
});

test('Logox folds to its latest two rounds when its cache has expired, measured from the ledger timestamp of its last reply', async () => {
  const f = await workspace();
  try {
    const stamp = 5_000_000;
    for (const id of ['l1', 'l2', 'l3', 'l4']) await round(f.journal, 'logox', id, 'completed', 400, stamp);
    await open(f.journal, 'logox', 'l5');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'l5'}, lifetime = 300_000;
    let now = stamp + lifetime - 1;
    const manager = new ContextManager(options(f.journal, {cacheLifetime: () => ({ms: lifetime, confidence: 'known'}), now: () => now}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [], 'one millisecond before the lifetime the cache is still alive');
    now = stamp + lifetime;
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 2], 'at the lifetime everything but the latest two rounds folds');
    const state = await f.journal.loadContext(SESSION, 'logox', await f.journal.load(SESSION, 'logox'));
    assert.equal(state?.thinkingCut, (await f.journal.load(SESSION, 'logox')).length);
    // A restart reads the same persisted state; the clock is not needed again.
    const restarted = (await new ContextManager(options(new Journal(f.directory))).prepare(identity, base, signal)).request;
    assert.ok(texts(restarted).some(text => text.startsWith('T1|')) && texts(restarted).some(text => text.startsWith('T2|')));
    assert.equal(texts(restarted).filter(text => text.startsWith('work ')).length, 2, 'the latest two rounds are still in full');
  } finally {await f.cleanup();}
});

test('a peer ping keeps the Director warm until restart, then the ledger is the fallback', async () => {
  const f = await workspace(), stamp = 5_000_000;
  const who = {sessionId: SESSION, ownerId: 'logox', activityId: 'l5'};
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: stamp});
  const manager = new ContextManager(options(f.journal, {cacheLifetime: () => ({ms: LONG_CACHE_MS, confidence: 'known'})}));
  const keeper = new CacheKeeper({clock: manager.cacheClock, enabled: () => true, certain: () => 'peer', charge: () => {},
    pricing: {models: {'test/fixture': {prices: {currency: 'USD', input: 3, output: 15, cache_read: 0.3, cache_write: 3.75}}}}});
  try {
    for (const id of ['l1', 'l2', 'l3', 'l4']) await round(f.journal, who.ownerId, id, 'completed', 400, stamp);
    await open(f.journal, who.ownerId, who.activityId);
    const usage = {input: 100_000, output: 1, cacheRead: 100_000};
    await keeper.arm(who, {model: JSON.stringify(['test', 'fixture']), request: {...base, messages: []}, startedAt: stamp, usage, provider: {
      async cacheProfile() {return {ttlMs: LONG_CACHE_MS, replayable: true};},
      async respond() {return {message: {role: 'assistant', text: ''}, stop: 'length', usage};},
    }});
    mock.timers.tick(54 * 60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(manager.cacheClock.lastRefresh(who), stamp + 54 * 60_000);
    mock.timers.tick(16 * 60_000);
    await manager.roundStart(who, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, who.ownerId), []);
    const restarted = new ContextManager(options(new Journal(f.directory)));
    await restarted.roundStart(who, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, who.ownerId), [0, 2]);
  } finally {keeper.dispose(); mock.timers.reset(); await f.cleanup();}
});

test('request starts outrank later ledger appends and stale refreshes cannot rewind the clock', async () => {
  const f = await workspace();
  try {
    const who = {sessionId: SESSION, ownerId: 'logox'};
    const manager = new ContextManager(options(f.journal, {now: () => LONG_CACHE_MS}));
    manager.cacheClock.refresh(who, 0);
    assert.equal(manager.cacheExpired(who, LONG_CACHE_MS - 1), true);
    manager.cacheClock.refresh(who, 1000);
    manager.cacheClock.refresh(who, 0);
    assert.equal(manager.cacheExpired(who, 0), false);
  } finally {await f.cleanup();}
});

test('Logox folds a small history after an hour idle when the cache lifetime is unknown', async () => {
  const f = await workspace();
  try {
    for (const id of ['l1', 'l2', 'l3', 'l4']) await round(f.journal, 'logox', id, 'completed', 400, lastReply);
    await open(f.journal, 'logox', 'l5');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'l5'};
    let now = lastReply + 59 * 60_000;
    const manager = new ContextManager(options(f.journal, {now: () => now}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), []);
    now = lastReply + 61 * 60_000;
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 2]);
  } finally {await f.cleanup();}
});

test('the application uses the GPT estimate for context expiry and honors longer retention and configured lifetimes', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-cache-expiry-')));
  try {
    for (const [settings, minutes] of [[{}, 30], [{cache_retention: 'long'}, 720], [{cache_ttl_seconds: 5400}, 90]] as const) {
      const config = await loadConfig(cwd, {provider: {name: 'test', kind: 'openai_compat', model: 'gpt-5.6',
        base_url: 'https://api.openai.com/v1', context_window: 131072, ...settings}}, {}, cwd, cwd);
      const app = await createTestApplication({cwd, config, provider: {respond: noModel}, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
      try {
        const identity = {sessionId: app.sessionId, ownerId: 'logox', activityId: 'test'};
        const stamp = Date.now() - minutes * 60_000;
        assert.equal(await app.contexts.cacheExpired(identity, stamp + 60_000), false, minutes + ' minutes, still warm');
        assert.equal(await app.contexts.cacheExpired(identity, stamp), true, minutes + ' minutes, expired');
      } finally {await app.close();}
    }
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('a small warm fold preserves the request and joins the next cold batch, even across restart', async () => {
  const f = await workspace();
  try {
    const ownerId = 'logox', identity = {sessionId: SESSION, ownerId, activityId: 'next'};
    for (const [name, size] of [['tiny', 1800], ['big', 6200], ['recent', 4200]] as const) await round(f.journal, ownerId, name, 'completed', size);
    await open(f.journal, ownerId, 'next');
    const notices: string[] = [];
    const config = options(f.journal, {folded: () => notices.push('saved'), report: (_, text) => notices.push(text)}, {max_budget_tokens: 5000});
    const manager = new ContextManager(config);
    const before = await manager.prepare(identity, base, signal);
    // An inflated provider anchor must not masquerade as tokens saved by the fold.
    const [user, reply] = before.request.messages;
    assert.ok(user && reply?.role === 'assistant');
    manager.meter(identity).observe({...base, messages: [user]}, {message: reply, stop: 'complete', usage: {input: 1350, output: 500}}, before.model);
    assert.ok(manager.meter(identity).anchored(before.request, before.model));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.ok(manager.meter(identity).anchored(before.request, before.model));
    assert.deepEqual(notices, []);
    assert.deepEqual(await new ContextManager(config).prepare(identity, base, signal), before);
    await f.journal.finishRecord(SESSION, ownerId, 'next', 'completed');
    await open(f.journal, ownerId, 'later');
    await new ContextManager({...config, ...coldClock}).roundStart({...identity, activityId: 'later'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, ownerId), [0, 2]);
    assert.equal(notices[0], 'saved');
    assert.match(notices[1]!, /Folded 2 closed rounds/);
    assert.equal(notices.length, 2);
  } finally {await f.cleanup();}
});

test('a small fold can still bring a warm request below the high watermark', async () => {
  const f = await workspace();
  try {
    const ownerId = 'logox', identity = {sessionId: SESSION, ownerId, activityId: 'next'};
    for (const [name, size] of [['tiny', 1600], ['big', 7600], ['recent', 7600]] as const) await round(f.journal, ownerId, name, 'completed', size);
    await open(f.journal, ownerId, 'next');
    const manager = new ContextManager(options(f.journal, {}, {max_budget_tokens: 4250}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, ownerId), [0]);
  } finally {await f.cleanup();}
});

test('a warm half-full request keeps its prefix until expiry even when a large batch is available', async () => {
  const f = await workspace();
  try {
    for (const id of ['l1', 'l2', 'l3', 'l4']) await round(f.journal, 'logox', id, 'completed', 2400);
    await open(f.journal, 'logox', 'l5');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'l5'}, reports: string[] = [];
    // The high watermark is 4000 tokens; four rounds of about 600 tokens reach half of it (2000).
    await new ContextManager(options(f.journal, {report: (_who, text) => {reports.push(text);}}, {max_budget_tokens: 4000}))
      .roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), []);
    assert.equal(reports.length, 0);
    await new ContextManager(options(f.journal, {...coldClock, report: (_who, text) => reports.push(text)}, {max_budget_tokens: 4000}))
      .roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 2]);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /^\[Context\] Folded 2 closed rounds into index lines/);
    // Below half the watermark nothing happens.
    const small = await workspace();
    try {
      for (const id of ['l1', 'l2', 'l3', 'l4']) await round(small.journal, 'logox', id, 'completed', 400);
      await open(small.journal, 'logox', 'l5');
      await new ContextManager(options(small.journal, {}, {max_budget_tokens: 4000})).roundStart(identity, base, signal, {keepLast: false});
      assert.deepEqual(await folds(small.journal, 'logox'), []);
    } finally {await small.cleanup();}
  } finally {await f.cleanup();}
});

test('folding at twenty-one or more index lines asks the model for nothing', async () => {
  const f = await workspace();
  try {
    for (let n = 1; n <= 25; n++) await round(f.journal, 'techne', 'r' + n, 'completed', 100);
    await open(f.journal, 'techne', 'next');
    const identity = {sessionId: SESSION, ownerId: 'techne', activityId: 'next'};
    const manager = new ContextManager(options(f.journal, coldClock));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    const forced = await manager.prepare(identity, base, signal, true);
    const lines = texts(forced.request).filter(text => /^T\d+\|/.test(text));
    assert.equal(lines.length, 25, 'every round keeps its own index line; none is merged into an overview');
    assert.ok(!texts(forced.request).some(text => text.startsWith('[Historical working overview')));
    assert.equal((await f.journal.loadContext(SESSION, 'techne', await f.journal.load(SESSION, 'techne')))?.memo, undefined);
  } finally {await f.cleanup();}
});

test('the index-line merge fires only when the lines themselves keep the request over the high watermark', async () => {
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {requests.push(request); return {message: {role: 'assistant', text: 'MERGED OVERVIEW'}, stop: 'complete'};}};
  const model = {identity: 'test', window: 2400};
  const summarizer = () => ({model: {identity: 'summarizer', window: 200000}, provider});
  // A huge current round keeps the request over the watermark although the index lines are small: no merge.
  const first = await workspace();
  try {
    for (let n = 1; n <= 4; n++) await round(first.journal, 'techne', 'r' + n, 'completed', 80);
    await open(first.journal, 'techne', 'next', 'big '.repeat(9000));
    await new ContextManager(options(first.journal, {model: () => model, summarizer})).prepare({sessionId: SESSION, ownerId: 'techne', activityId: 'next'}, base, signal, true).catch(() => undefined);
    assert.equal(requests.length, 0, 'the lines are not the cause, so no overview is requested');
  } finally {await first.cleanup();}
  // Many lines over the watermark: one merge whose input is the lines.
  const second = await workspace();
  try {
    for (let n = 1; n <= 40; n++) await round(second.journal, 'techne', 'r' + n, 'completed', 700);
    await open(second.journal, 'techne', 'next');
    const result = await new ContextManager(options(second.journal, {model: () => model, summarizer})).prepare({sessionId: SESSION, ownerId: 'techne', activityId: 'next'}, base, signal);
    assert.equal(result.compacted, true);
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.messages.map(message => message.text).join('\n'), /T1\|/);
    assert.ok(texts(result.request).some(text => text.includes('MERGED OVERVIEW')));
  } finally {await second.cleanup();}
});

test('an absent round record is not evidence of a failed task', async () => {
  const f = await workspace();
  try {
    await open(f.journal, 'techne', 'unsealed', 'Review the UI only');
    await f.journal.append({version: 1, sessionId: SESSION, ownerId: 'techne', activityId: 'unsealed', role: 'assistant', text: 'Draft. '.repeat(800)});
    await round(f.journal, 'techne', 'broken', 'failed');
    // A later completion unpins the real failure so both spans appear in the same index.
    await round(f.journal, 'techne', 'later');
    await open(f.journal, 'techne', 'next');
    const {request} = await new ContextManager(options(f.journal)).prepare({sessionId: SESSION, ownerId: 'techne'}, base, signal, true);
    const index = texts(request).find(line => line.startsWith('T1|'))!;
    assert.match(index, /Review the UI only.*\[runtime\] Outcome unknown.*\|1-2$/);
    assert.doesNotMatch(index, /failed/i);
    assert.ok(texts(request).some(line => /^T2\|.*\[failed\]/.test(line)));
  } finally {await f.cleanup();}
});

test('after an overview, later summaries append once and the next merge consumes the prior overview, not its hidden rounds', async () => {
  const f = await workspace();
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {
    requests.push(request);
    return {message: {role: 'assistant', text: 'Overview ' + requests.length}, stop: 'complete'};
  }};
  const identity = {sessionId: SESSION, ownerId: 'techne'};
  const view = (window: number) => new ContextManager(options(new Journal(f.directory), {
    model: () => ({identity: 'test', window}), summarizer: () => ({model: {identity: 'summary', window: 200000}, provider}),
  }));
  try {
    for (let n = 1; n <= 40; n++) await round(f.journal, 'techne', 'old' + n, 'completed', 700);
    await view(2400).prepare(identity, base, signal);
    assert.equal(requests.length, 1);
    await open(f.journal, 'techne', 'decision');
    await f.journal.append({...identity, version: 1, activityId: 'decision', role: 'assistant', text: 'Draft. '.repeat(300) + '\n<synopsis title="Choice">No release.</synopsis>'});
    await f.journal.finishRecord(SESSION, 'techne', 'decision', 'completed');
    const {request} = await view(131072).prepare(identity, base, signal, true);
    const lines = texts(request);
    assert.ok(lines[0]!.includes('Overview 1') && lines[0]!.includes('Source ledger:'));
    assert.ok(!lines.some(l => l.startsWith('T1|')));
    assert.equal(lines.filter(l => l === 'T41|Choice|No release.|81-82').length, 1);
    for (let n = 0; n < 40; n++) await round(f.journal, 'techne', 'later' + n, 'completed', 700);
    const merged = await view(2400).prepare(identity, base, signal);
    assert.equal(requests.length, 2);
    const input = texts(requests[1]!).join('\n');
    assert.match(input, /Overview 1[\s\S]*T41\|Choice\|No release/);
    assert.doesNotMatch(input, /T1\|/);
    assert.match(texts(merged.request)[0]!, /Overview 2/);
    assert.equal((await f.journal.rounds(SESSION, 'techne', await f.journal.load(SESSION, 'techne'))).length, 81);
  } finally {await f.cleanup();}
});

test('routine fold state survives a restart', async () => {
  const f = await workspace();
  try {
    await round(f.journal, 'techne', 'old');
    await open(f.journal, 'techne', 'next');
    const identity = {sessionId: SESSION, ownerId: 'techne', activityId: 'next'};
    await new ContextManager(options(f.journal, coldClock)).roundStart(identity, base, signal, {keepLast: false});
    const restarted = await new ContextManager(options(new Journal(f.directory))).prepare(identity, base, signal);
    assert.equal(restarted.compacted, false, 'nothing is compacted again');
    assert.ok(texts(restarted.request).some(text => text.startsWith('T1|')));
    assert.ok(!texts(restarted.request).some(text => text.startsWith('work ')));
  } finally {await f.cleanup();}
});

test('/compact takes the watermark ladder: it folds the closed rounds, keeps pinned ones, and reports the result', async () => {
  const f = await workspace();
  try {
    await open(f.journal, 'logox', 'dir', 'build it');
    await round(f.journal, 'techne', 'stopped', 'failed');
    await root(f.journal, 'techne', 'stopped', 'dir');
    await round(f.journal, 'techne', 'a');
    await round(f.journal, 'techne', 'b');
    await open(f.journal, 'techne', 'next');
    const reports: string[] = [];
    const result = await new ContextManager(options(f.journal, {report: (_who, text) => {reports.push(text);}}))
      .prepare({sessionId: SESSION, ownerId: 'techne', activityId: 'next'}, base, signal, true);
    assert.equal(result.compacted, true);
    assert.deepEqual(await folds(f.journal, 'techne'), [2, 4], 'the pinned round stays');
    assert.ok(reports.some(text => text.startsWith('[Context] Compacted')));
  } finally {await f.cleanup();}
});

test('the ensemble tells the fold whether the new task shares the root task of the latest round', async () => {
  const f = await workspace();
  try {
    const seen: boolean[] = [], starts: string[] = [];
    const ensemble = new Ensemble(SESSION, new RuntimeStore(), f.journal, async (_prompt, context) => context.say('done'), {
      roundStart: async (context, info) => {seen.push(info.keepLast); starts.push(context.inputKind ?? '');},
    });
    await ensemble.dispatch('techne', 'first', 'logox', {inputKind: 'director', rootActivityId: 'root-a'}).done;
    await ensemble.dispatch('techne', 'rework', 'logox', {inputKind: 'director', rootActivityId: 'root-a'}).done;
    await ensemble.dispatch('techne', 'unrelated', 'logox', {inputKind: 'director', rootActivityId: 'root-b'}).done;
    await ensemble.dispatch('techne', 'aside', 'kalon', {inputKind: 'collaboration', rootActivityId: 'root-b'}).done;
    assert.deepEqual(seen, [false, true, false], 'asides never start a fold');
    await ensemble.close();
  } finally {await f.cleanup();}
});

test('cacheLifetimeMs returns configured and Anthropic lifetimes without estimates', () => {
  const anthropic = {kind: 'anthropic' as const};
  assert.equal(cacheLifetimeMs(anthropic, {cacheRetention: {role: 'short'}}), SHORT_CACHE_MS);
  assert.equal(cacheLifetimeMs(anthropic, {cacheRetention: {role: 'long'}}), LONG_CACHE_MS);
  assert.equal(cacheLifetimeMs({...anthropic, cacheRetention: 'short'}, {cacheRetention: {role: 'long'}}), SHORT_CACHE_MS, 'the model setting beats the role default');
  assert.equal(cacheLifetimeMs(anthropic, {cacheRetention: {actor: 'long', role: 'short'}}), LONG_CACHE_MS, 'the actor beats the role');
  assert.equal(cacheLifetimeMs({...anthropic, cacheTtlMs: 1}, {cacheRetention: {role: 'short'}}), 1, 'a configured lifetime wins, for a gateway that speaks the Anthropic protocol');
  assert.equal(cacheLifetimeMs({kind: 'openai_compat', cacheRetention: 'long'}, {cacheRetention: {role: 'long'}}), undefined);
  assert.equal(cacheLifetimeMs({kind: 'openai_compat', cacheTtlMs: 1_800_000}, {cacheRetention: {role: 'long'}}), 1_800_000);
});

test('cache_ttl_seconds follows the cache_retention cascade', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'logox-retired-keys-')));
  try {
    await mkdir(join(home, '.logox'), {recursive: true});
    await writeFile(join(home, '.logox', 'config.toml'), [
      '[context]', 'keep_recent_rounds = 3', 'keep_index_lines = 7', 'task_end_floor_ratio = 0.4', 'compact_accept_ratio = 0.6', '',
      '[provider]', 'name = "gw"', 'model = "m"', 'cache_ttl_seconds = 120', '',
      '[providers.gw]', 'base_url = "http://127.0.0.1:1/v1"', 'cache_ttl_seconds = 60', '',
      '[models."gw/m"]', 'context_window = 100000', '',
    ].join('\n'));
    const config = await loadConfig(home, {}, {}, home, home);
    assert.equal(config.context.keep_recent_rounds, 3);
    assert.equal(modelSettings(config).cacheTtlMs, 120_000, 'the provider table beats the providers entry');
    const declared = await loadConfig(home, {models: {'gw/m': {cache_ttl_seconds: 30}}}, {}, home, home);
    assert.equal(modelSettings(declared).cacheTtlMs, 30_000, 'the model entry is the most specific');
    const fallback = await loadConfig(home, {provider: {cache_ttl_seconds: undefined}}, {}, home, home);
    assert.equal(modelSettings(fallback).cacheTtlMs, 60_000, 'without a provider value the providers entry applies');
    const unset = await loadConfig(home, {provider: {name: 'plain', model: 'm', base_url: 'http://127.0.0.1:1/v1'}}, {}, home, home);
    assert.equal(modelSettings(unset).cacheTtlMs, undefined, 'unset means unknown');
  } finally {await rm(home, {recursive: true, force: true});}
});

test('actor profiles reject unknown context keys', () => {
  const role = builtinActors[1]!;
  const text = serializeActor(role).replace('\ncontext:\n', '\ncontext:\n  keep_index_lines: 5\n  task_end_floor_ratio: 0.3\n  compact_accept_ratio: 0.9\n');
  assert.ok(text.includes('keep_index_lines: 5'));
  assert.throws(() => parseActor(text), /Unknown context field: keep_index_lines/);
  assert.throws(() => parseActor(text.replace('keep_index_lines: 5', 'bogus_key: 5')), /Unknown context field: bogus_key/);
});

// ---------------------------------------------------------------------------------------------------------------------------------- plan segments
const segmentsOf = (planRoot?: string, openRoot?: string, digests: Record<string, string> = {}) => () => ({planRoot, openRoot, digest: (root: string) => digests[root]});

test('a new plan waits for expiry before indexing earlier segments, preserving its own rounds', async () => {
  const f = await workspace();
  try {
    const stamp = 5_000_000;
    for (const id of ['o1', 'o2']) {await round(f.journal, 'logox', id, 'completed', 400, stamp); await root(f.journal, 'logox', id, 'old');}
    for (const id of ['p1', 'p2', 'p3']) {await round(f.journal, 'logox', id, 'completed', 400, stamp); await root(f.journal, 'logox', id, 'P');}
    await open(f.journal, 'logox', 'p4'); await root(f.journal, 'logox', 'p4', 'P');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'p4'};
    // The cache is warm and the request small: the cost rule alone would fold nothing.
    const manager = new ContextManager(options(f.journal, {segments: segmentsOf('P', 'P'), cacheLifetime: () => ({ms: 300_000, confidence: 'known'}), now: () => stamp + 1}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [], 'changing plan is not a reason to rewrite a warm prefix');
    const cold = new ContextManager(options(f.journal, {segments: segmentsOf('P', 'P'), cacheLifetime: () => ({ms: 300_000, confidence: 'known'}), now: () => stamp + 1e9}));
    await cold.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 2], 'a cold cache does not fold the plan rounds');
    assert.equal(texts((await cold.prepare(identity, base, signal)).request).filter(text => text.startsWith('work ')).length, 3);
  } finally {await f.cleanup();}
});

test('loose rounds after a closed plan keep the cost rule: warm and small folds nothing, cold folds the closed plan like any older round', async () => {
  const f = await workspace();
  try {
    const stamp = 5_000_000, lifetime = 300_000;
    for (const id of ['p1', 'p2']) {await round(f.journal, 'logox', id, 'completed', 400, stamp); await root(f.journal, 'logox', id, 'P');}
    for (const id of ['l1', 'l2']) {await round(f.journal, 'logox', id, 'completed', 400, stamp); await root(f.journal, 'logox', id, id);}
    await open(f.journal, 'logox', 'l3'); await root(f.journal, 'logox', 'l3', 'l3');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'l3'};
    let now = stamp + 1;
    const manager = new ContextManager(options(f.journal, {segments: segmentsOf('P', undefined), cacheLifetime: () => ({ms: lifetime, confidence: 'known'}), now: () => now}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [], 'the closed plan is not folded while the cache is warm');
    now = stamp + lifetime;
    await manager.roundStart(identity, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 2], 'cold: all but keep_recent_rounds fold');
  } finally {await f.cleanup();}
});

test('a cold companion folds the previous plan at its first task in a new plan and keeps all plan rounds at later tasks', async () => {
  const f = await workspace();
  try {
    await round(f.journal, 'techne', 'a1'); await root(f.journal, 'techne', 'a1', 'old');
    await open(f.journal, 'techne', 'a2'); await root(f.journal, 'techne', 'a2', 'P');
    const manager = new ContextManager(options(f.journal, {...coldClock, segments: segmentsOf('P', 'P')}));
    await manager.roundStart({sessionId: SESSION, ownerId: 'techne', activityId: 'a2'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'techne'), [0], 'the old plan folds');
    await f.journal.finishRecord(SESSION, 'techne', 'a2', 'completed');
    await open(f.journal, 'techne', 'a3'); await root(f.journal, 'techne', 'a3', 'P');
    await manager.roundStart({sessionId: SESSION, ownerId: 'techne', activityId: 'a3'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'techne'), [0], 'the second task of the same plan keeps its round of that plan');
    // Outside the plan the companion rule is unchanged.
    await f.journal.finishRecord(SESSION, 'techne', 'a3', 'completed');
    await open(f.journal, 'techne', 'a4'); await root(f.journal, 'techne', 'a4', 'a4');
    await manager.roundStart({sessionId: SESSION, ownerId: 'techne', activityId: 'a4'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'techne'), [0, 2, 3], 'a loose task folds every closed round');
  } finally {await f.cleanup();}
});

test('inside a plan a stopped round of an earlier segment stays pinned', async () => {
  const f = await workspace();
  try {
    await open(f.journal, 'logox', 'dir-x', 'build it');
    await round(f.journal, 'techne', 'stopped', 'failed'); await root(f.journal, 'techne', 'stopped', 'dir-x');
    await round(f.journal, 'techne', 'fine'); await root(f.journal, 'techne', 'fine', 'old');
    await open(f.journal, 'techne', 'next'); await root(f.journal, 'techne', 'next', 'P');
    await new ContextManager(options(f.journal, {...coldClock, segments: segmentsOf('P', 'P')})).roundStart({sessionId: SESSION, ownerId: 'techne', activityId: 'next'}, base, signal, {keepLast: false});
    assert.deepEqual(await folds(f.journal, 'techne'), [2], 'only the ordinary round folds while the Director round of the stopped one is open');
  } finally {await f.cleanup();}
});

test('only a single completed Director round with a model synopsis can refer out for plan evidence', async () => {
  const f = await workspace();
  try {
    const j = f.journal;
    for (const [id, key] of [['single', 'P'], ['before', 'Q'], ['after', 'Q'], ['runtime', 'R']] as const) {
      if (id === 'runtime') await round(j, 'logox', id, 'completed', 400, 1);
      else await summarized(j, id);
      await root(j, 'logox', id, key);
    }
    await open(j, 'logox', 'next'); await root(j, 'logox', 'next', 'N');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'next'};
    const manager = new ContextManager(options(j, {...coldClock, segments: () => ({planRoot: 'N',
      digest: (key, compact) => key + (compact ? ' ref' : ' details')})}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    const all = texts((await manager.prepare(identity, base, signal)).request);
    assert.deepEqual(all.filter(text => /^[PQR] /.test(text)), ['P ref', 'Q details', 'R details']);
    assert.match(all[all.indexOf('P ref') + 1]!, /^T1\|single\|Keep offline; tests pending: single\.\|1-4$/);
  } finally {await f.cleanup();}
});

test('a whole ended plan segment shows one plan digest line before its index lines, and the projected prefix stays byte-stable', async () => {
  const f = await workspace();
  try {
    for (const id of ['p1', 'p2']) {await round(f.journal, 'logox', id, 'completed', 400, 1); await root(f.journal, 'logox', id, 'P1');}
    await open(f.journal, 'logox', 'q1'); await root(f.journal, 'logox', 'q1', 'P2');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'q1'};
    const line = 'Plan p1 "Ship it" closed: 1 Build (accepted: Changed by Techne: a.ts); 2 Docs (abandoned)';
    const manager = new ContextManager(options(f.journal, {segments: segmentsOf('P2', 'P2', {P1: line})}));
    await manager.roundStart(identity, base, signal, {keepLast: false});
    const first = (await manager.prepare(identity, base, signal)).request;
    const all = texts(first);
    assert.equal(all.filter(text => text === line).length, 1, 'one digest line');
    assert.ok(all.indexOf(line) < all.findIndex(text => text.startsWith('T1|')) && all.findIndex(text => text.startsWith('T1|')) < all.findIndex(text => text.startsWith('T2|')), 'before the segment index lines');
    // The plan changes later (a different digest, the plan reopened): bytes already written never move.
    await f.journal.finishRecord(SESSION, 'logox', 'q1', 'completed');
    await open(f.journal, 'logox', 'q2'); await root(f.journal, 'logox', 'q2', 'P2');
    const later = new ContextManager(options(f.journal, {segments: segmentsOf('P2', 'P2', {P1: 'Plan p1 "Other" abandoned'})}));
    await later.roundStart({...identity, activityId: 'q2'}, base, signal, {keepLast: false});
    const second = (await later.prepare({...identity, activityId: 'q2'}, base, signal)).request;
    const prefix = JSON.stringify(first.messages.slice(0, first.messages.findIndex(message => message.text.startsWith('T2|')) + 1));
    assert.equal(JSON.stringify(second.messages.slice(0, first.messages.findIndex(message => message.text.startsWith('T2|')) + 1)), prefix);
    assert.equal(texts(second).filter(text => text.startsWith('Plan p1')).length, 1);
  } finally {await f.cleanup();}
});

test('no digest line while the segment is only partly folded or the plan has no digest', async () => {
  const f = await workspace();
  try {
    for (const id of ['p1', 'p2']) {await round(f.journal, 'logox', id, 'completed', 400, 1); await root(f.journal, 'logox', id, 'P1');}
    await open(f.journal, 'logox', 'q1'); await root(f.journal, 'logox', 'q1', 'P2');
    const identity = {sessionId: SESSION, ownerId: 'logox', activityId: 'q1'};
    await new ContextManager(options(f.journal, {segments: segmentsOf('P2', 'P2', {})})).roundStart(identity, base, signal, {keepLast: false});
    const request = (await new ContextManager(options(f.journal, {segments: segmentsOf('P2', 'P2', {P1: 'Plan p1'})})).prepare(identity, base, signal)).request;
    assert.deepEqual(await folds(f.journal, 'logox'), [0, 2]);
    assert.equal(texts(request).filter(text => text.startsWith('Plan p1')).length, 0, 'the line is decided at fold time');
  } finally {await f.cleanup();}
});

test('compact plan header retains a usable path or keeps the evidence and any exceptions inline', () => {
  const accepted = {evidence: ['249 checks passed including the five handoff paths']};
  const plan = {id: 'p126', title: 'Handoff', status: 'closed', nodes: [{id: '1', title: 'Check', accepted}]};
  const path = '.logox/plans/custom-p126.md';
  assert.equal(formatPlanDigest(plan, path), 'Plan p126 "Handoff" closed · ' + path);
  assert.match(formatPlanDigest(plan), /249 checks/);
  assert.equal(formatPlanDigest(plan, 'a'.repeat(200)), formatPlanDigest(plan));
  assert.match(formatPlanDigest({...plan, status: 'abandoned'}, path), /249 checks/);
  assert.match(formatPlanDigest({...plan, nodes: [...plan.nodes, {id: '2', title: 'Dropped', abandoned: true}]}, path), /Dropped \(abandoned\)/);
});

test('formatPlanDigest names plan, final status and top-level nodes with at most the first evidence item, capped', () => {
  const text = formatPlanDigest({id: 'p2', title: 'Ship', status: 'closed', nodes: [
    {id: '1', title: 'Build', accepted: {evidence: ['Changed by Techne: a.ts', 'Ran: npm test (exit 0)']}},
    {id: '1.1', title: 'Nested', abandoned: false},
    {id: '2', title: 'Docs', abandoned: true}, {id: '3', title: 'Release'}]});
  assert.equal(text, 'Plan p2 "Ship" closed: 1 Build (accepted: Changed by Techne: a.ts); 2 Docs (abandoned); 3 Release (open)');
  const big = formatPlanDigest({id: 'p9', title: 'x', status: 'closed', nodes: Array.from({length: 40}, (_, index) => ({id: String(index + 1), title: 'node title number ' + index}))});
  assert.ok(estimateText(big) <= 200 + 2, 'capped near 200 tokens');
});
