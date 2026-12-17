import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication, projectData, waitForSnapshot} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {ProviderError} from '../src/providers/http.js';
import type {ModelRequest, Provider} from '../src/runtime/messages.js';

function gate() {let resolve!: () => void; const promise = new Promise<void>(done => {resolve = done;}); return {promise, resolve};}
async function fixture(respond: Provider['respond'], retries = 0) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-test-human-input-'));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, kernel: {max_retries: retries}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, sessionId: 's', provider: {respond}, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  return {app, cwd, async close() {await app.close(); await rm(cwd, {recursive: true, force: true});}};
}
function steer(app: Awaited<ReturnType<typeof createTestApplication>>, text: string, activityId: string, source = 'logox') {
  return Reflect.apply(app.submit, app, [text, source, {mode: 'steer', activityId}]) as Promise<void>;
}
const done = () => ({stop: 'complete' as const, message: {role: 'assistant' as const, text: 'Completed the requested work.'}});
const label = () => ({stop: 'tools' as const, message: {role: 'assistant' as const, text: '',
  toolCalls: [{id: 'label', name: 'Glob', arguments: '{"pattern":"*.logox-none"}'}]}});
async function idle(app: Awaited<ReturnType<typeof createTestApplication>>) {
  const end = Date.now() + 5000;
  while (app.ensemble.isBusy() || app.store.getSnapshot().pending.length) {if (Date.now() > end) throw new Error('Input delivery did not settle'); await new Promise(resolve => setTimeout(resolve, 5));}
}

test('public Queue and Steer survive the managed-session wrapper and reach different model requests', {timeout: 10000}, async () => {
  const started = gate(), release = gate(); const requests: ModelRequest[] = [];
  const f = await fixture(async (request, _delta, signal) => {
    requests.push(request);
    if (requests.length === 1) {started.resolve(); await release.promise; assert.equal(signal.aborted, false); return label();}
    return done();
  });
  try {
    await f.app.submit('original human goal'); await started.promise;
    const target = f.app.store.activities.list().find(activity => activity.ownerId === 'logox' && activity.status === 'running')!;
    await f.app.submit('later independent goal', 'logox', {mode: 'queue'});
    assert.equal(f.app.store.getSnapshot().pending.length, 1, 'Enter holds the message while the round runs');
    await steer(f.app, 'correct the current path', target.activityId);
    assert.equal(f.app.store.activities.list().length, 1, 'Steering and the pending message must not create another task yet');
    release.resolve(); await idle(f.app);
    assert.ok(requests[1]?.messages.some(message => message.text.includes('correct the current path')));
    assert.ok(!requests[1]?.messages.some(message => message.text === 'later independent goal'));
    assert.ok(requests[2]?.messages.some(message => message.text === 'later independent goal'));
    const steering = (await f.app.journal.load('s', 'logox')).find(entry => entry.text.includes('correct the current path'));
    assert.equal(steering?.activityId, target.activityId); assert.equal(steering?.inputKind, 'human');
  } finally {release.resolve(); await f.close();}
});

test('only staged images survive trim, routing, Queue and Steer; identical typed tags never send a file', {timeout: 15000}, async () => {
  const started = gate(), release = gate(); const requests: ModelRequest[] = [];
  const f = await fixture(async request => {
    requests.push(request);
    if (requests.length === 1) {started.resolve(); await release.promise; return label();}
    return done();
  });
  const dir = f.app.ensemble.deliveries.pastedImages!;
  try {
    await mkdir(dir, {recursive: true});
    await writeFile(join(dir, 'image-12.png'), 'synthetic-image');
    const tag = '[Image #12]', body = '🦢 ' + tag + ' ' + tag;
    const routed = '  @logox： ' + body + '  ';
    const refs = [{start: body.lastIndexOf(tag), number: 12}];
    await f.app.submit('typed ' + tag); await started.promise;
    const activityId = f.app.store.activities.list()[0]!.activityId;
    await f.app.submit(routed, 'logox', {mode: 'queue', attachments: [{start: routed.lastIndexOf(tag), number: 12}]});
    assert.deepEqual(f.app.store.getSnapshot().pending[0]?.attachments, refs);
    await f.app.submit('  ' + tag, 'logox', {mode: 'steer', activityId, attachments: [{start: 2, number: 12}]});
    await steer(f.app, 'plain ' + tag, activityId);
    release.resolve(); await idle(f.app);
    const count = (i: number, tail: string) => {
      const msg = requests[i]?.messages.find(m => m.role === 'user' && m.text.endsWith(tail));
      assert.ok(msg?.role === 'user', tail);
      return msg.images?.length ?? 0;
    };
    assert.equal(count(0, 'typed ' + tag), 0);
    assert.equal(count(1, '\n' + tag), 1);
    assert.equal(count(1, 'plain ' + tag), 0);
    assert.equal(count(2, body), 1);
    const entries = await f.app.journal.load('s', 'logox');
    assert.deepEqual(entries.find(entry => entry.text === body)?.attachments, refs);
    assert.deepEqual(f.app.store.getSnapshot().messages.find(m => m.text === body)?.attachments, refs);
  } finally {release.resolve(); await f.close(); await rm(dir, {recursive: true, force: true});}
});

test('public steering rejects stale targets and routing commands without queue fallback', {timeout: 10000}, async () => {
  const started = gate(), release = gate();
  const f = await fixture(async () => {started.resolve(); await release.promise; return done();});
  try {
    await f.app.submit('original goal'); await started.promise;
    const target = f.app.store.activities.list()[0]!;
    await assert.rejects(steer(f.app, 'stale correction', 'closed-target'), /no longer|not active|unavailable/i);
    await assert.rejects(steer(f.app, '/status', target.activityId), /command|routing/i);
    await assert.rejects(steer(f.app, '@kalon misroute', target.activityId), /command|routing/i);
    await assert.rejects(steer(f.app, 'wrong window', target.activityId, 'kalon'), /target|window|owner/i);
    assert.equal(f.app.store.activities.list().length, 1);
    assert.equal(f.app.ensemble.getActiveTask('logox')?.activityId, target.activityId);
  } finally {release.resolve(); await f.close();}
});

test('steering admitted while context preparation waits is included in the next actual provider request', {timeout: 10000}, async () => {
  const preparing = gate(), releasePrepare = gate(); const requests: ModelRequest[] = [];
  const f = await fixture(async request => {requests.push(request); return done();});
  const original = f.app.contexts.prepare.bind(f.app.contexts);
  let first = true;
  f.app.contexts.prepare = async (...args) => {
    const result = await original(...args);
    if (first) {first = false; preparing.resolve(); await releasePrepare.promise;}
    return result;
  };
  try {
    await f.app.submit('prepare original goal'); await preparing.promise;
    const target = f.app.store.activities.list()[0]!;
    await steer(f.app, 'correction during preparation', target.activityId);
    releasePrepare.resolve(); await idle(f.app);
    assert.ok(requests[0]?.messages.some(message => message.text.endsWith('correction during preparation')));
    assert.equal(requests.length, 1);
  } finally {releasePrepare.resolve(); await f.close();}
});

test('queuing a message that joins the open plan does not reset recovery budgets in the still-running activity', {timeout: 10000}, async () => {
  const secondStarted = gate(), releaseSecond = gate(); let calls = 0;
  const f = await fixture(async () => {
    if (++calls === 1) return {stop: 'complete', message: {role: 'assistant', text: '', reasoning: 'Preparing the next step.'}};
    if (calls === 2) {secondStarted.resolve(); await releaseSecond.promise;}
    return done();
  });
  try {
    await f.app.submit('original recovery goal'); await secondStarted.promise;
    const root = f.app.store.activities.list()[0]!.activityId;
    const path = join(await projectData(f.cwd), 'state', 'actor-coordination', createHash('sha256').update('s').digest('hex') + '.json');
    const state = () => readFile(path, 'utf8').then(text => JSON.parse(text));
    assert.equal((await state()).execution[root].noDelivery.used, 1);
    // The open plan's root is this work's root: a human message joins it (and, once delivered, grants the budget again).
    assert.ok((await f.app.plans.apply([{op: 'create', title: 'Recovery goal', nodes: [{title: 'Work', owner: 'techne'}]}], 'logox', {root})).ok);
    await f.app.submit('carry on', 'logox', {mode: 'queue'});
    assert.equal((await state()).execution[root].noDelivery.used, 1);
    releaseSecond.resolve(); await idle(f.app);
    assert.equal((await state()).execution[root].noDelivery.used, 0);
  } finally {releaseSecond.resolve(); await f.close();}
});

test('retry boundaries consume new steering instead of resampling a stale request', {timeout: 10000}, async () => {
  const requests: ModelRequest[] = [];
  const f = await fixture(async request => {
    requests.push(request);
    if (requests.length === 1) throw new ProviderError('Temporary service unavailable', true, 'temporary', {status: 503});
    return done();
  }, 1);
  try {
    await f.app.submit('retry original goal');
    await waitForSnapshot(f.app.store, snapshot => snapshot.activities.some(activity => activity.phase === 'retry'));
    const target = f.app.store.activities.list()[0]!;
    await steer(f.app, 'correction before retry', target.activityId);
    await idle(f.app);
    assert.ok(requests[1]?.messages.some(message => message.text.endsWith('correction before retry')));
  } finally {await f.close();}
});

test('Enter during a running round holds the message pending: nothing in the timeline, no request change, delivered as the next round', {timeout: 10000}, async () => {
  const started = gate(), release = gate(); const requests: ModelRequest[] = [];
  const f = await fixture(async request => {
    requests.push(request);
    if (requests.length === 1) {started.resolve(); await release.promise; return label();}
    return done();
  });
  try {
    await f.app.submit('original human goal'); await started.promise;
    await f.app.submit('wait your turn');
    const snapshot = f.app.store.getSnapshot();
    assert.deepEqual(snapshot.pending.map(item => [item.ownerId, item.windowId, item.text]), [['logox', 'logox', 'wait your turn']]);
    assert.ok(!snapshot.messages.some(message => message.text.includes('wait your turn')), 'A pending message never reaches the timeline');
    assert.equal(f.app.store.activities.list().filter(item => item.ownerId === 'logox').length, 1, 'No second round is created');
    release.resolve(); await idle(f.app);
    assert.ok(!requests[1]?.messages.some(message => message.text.includes('wait your turn')), 'The running round never sees it');
    assert.ok(requests.at(-1)?.messages.some(message => message.text === 'wait your turn'), 'The next round carries it');
    assert.equal(f.app.store.activities.list().filter(item => item.ownerId === 'logox').length, 2);
    assert.equal(f.app.store.getSnapshot().pending.length, 0, 'Delivered messages leave the pending list');
    await f.app.submit('fresh idle goal'); await idle(f.app);
    assert.equal(f.app.store.activities.list().filter(item => item.ownerId === 'logox').length, 3, 'Idle target starts a new round');
  } finally {release.resolve(); await f.close();}
});

test('Send now steers a pending message into the running round at the next boundary and removes it from the pending list', {timeout: 10000}, async () => {
  const started = gate(), release = gate(); const requests: ModelRequest[] = [];
  const f = await fixture(async request => {
    requests.push(request);
    if (requests.length === 1) {started.resolve(); await release.promise; return label();}
    return done();
  });
  try {
    await f.app.submit('original human goal'); await started.promise;
    await f.app.submit('first queued'); await f.app.submit('actually use the other path');
    const [first, second] = f.app.store.getSnapshot().pending;
    await f.app.sendPendingNow(second!.id);
    assert.deepEqual(f.app.store.getSnapshot().pending.map(item => item.id), [first!.id], 'Only the sent message leaves the list');
    const row = f.app.store.getSnapshot().messages.find(message => message.text === 'actually use the other path');
    assert.equal(row?.source, 'steered'); assert.equal(row?.activityId, f.app.store.activities.list()[0]!.activityId);
    release.resolve(); await idle(f.app);
    const seen = requests[1]?.messages.find(message => message.text.includes('actually use the other path'));
    assert.ok(seen, 'The next request of the same round carries the steered message');
    assert.ok(seen.text.startsWith('[The user sent this while you were working.'));
    assert.ok(!requests[1]?.messages.some(message => message.text.includes('first queued')));
    assert.ok(requests.at(-1)?.messages.some(message => message.text === 'first queued'), 'The rest is delivered after the round');
    const entry = (await f.app.journal.load('s', 'logox')).find(item => item.text.includes('actually use the other path'));
    assert.equal(entry?.source, 'steered'); assert.equal(entry?.inputKind, 'human'); assert.equal(entry?.role, 'user');
  } finally {release.resolve(); await f.close();}
});

test('discarding a pending message returns its text and nothing is delivered', {timeout: 10000}, async () => {
  const started = gate(), release = gate(); const requests: ModelRequest[] = [];
  const f = await fixture(async request => {
    requests.push(request);
    if (requests.length === 1) {started.resolve(); await release.promise; return done();}
    return done();
  });
  try {
    await f.app.submit('original human goal'); await started.promise;
    await f.app.submit('take me back');
    const id = f.app.store.getSnapshot().pending[0]!.id;
    assert.equal(f.app.discardPending(id), 'take me back');
    assert.equal(f.app.discardPending(id), undefined);
    release.resolve(); await idle(f.app);
    assert.equal(requests.length, 1);
  } finally {release.resolve(); await f.close();}
});

test('an actor window keeps its own pending message and Send now steers that actor with a persisted delivery id', {timeout: 10000}, async () => {
  const started = gate(), release = gate(); const requests: ModelRequest[] = [];
  const f = await fixture(async request => {
    requests.push(request);
    if (requests.length === 1) {started.resolve(); await release.promise; return label();}
    return done();
  });
  try {
    await f.app.submit('@kalon design the panel'); await started.promise;
    await f.app.submit('@kalon make it darker', 'logox');
    assert.equal(f.app.store.activities.list().filter(item => item.ownerId === 'kalon').length, 1);
    const [pending] = f.app.store.getSnapshot().pending;
    assert.deepEqual([pending!.ownerId, pending!.windowId], ['kalon', 'kalon']);
    await f.app.sendPendingNow(pending!.id);
    release.resolve(); await idle(f.app);
    assert.ok(requests[1]?.messages.some(message => message.text.includes('make it darker') && message.text.includes('while you were working')));
    const entry = (await f.app.journal.load('s', 'kalon')).find(item => item.text.includes('make it darker'));
    assert.equal(entry?.source, 'steered'); assert.ok(entry?.deliveryIds?.length);
  } finally {release.resolve(); await f.close();}
});

test('replay links only unambiguous numbered images actually carried by that human message', async () => {
  const f = await fixture(async () => done());
  const dir = f.app.ensemble.deliveries.pastedImages!;
  const image = (n: number, folder = dir) => ({path: join(folder, `image-${n}.png`), data: 'eA==', mimeType: 'image/png'});
  const text = '[Image #17]现在我们来优化图片\n1.[Image #18]输入框\n2.[IMAGE #12]手打\n3.[Image #19]顶部';
  const ambiguous = '[Image #17] and [Image #17] and [Image #20]';
  const add = (body: string, images: ReturnType<typeof image>[]) => f.app.journal.append({version: 1, role: 'user', text: body,
    inputKind: 'human', source: 'direct', activityId: 'round', sessionId: 's', ownerId: 'logox', message: {role: 'user', text: body, images}});
  try {
    await add(ambiguous, [image(17), image(20, f.cwd)]);
    await add('typed [Image #17]', []);
    await add(text, [image(17), image(18), image(19)]);
    await f.app.journal.append({version: 1, sessionId: 's', ownerId: 'logox', activityId: 'round', role: 'assistant', text: 'reply\n'.repeat(20)});
    await f.app.close();
    const config = await loadConfig(f.cwd, {provider: {model: 'fixture'}}, {}, f.cwd, f.cwd);
    const again = await createTestApplication({cwd: f.cwd, config, sessionId: 's', provider: {respond: async () => done()}, resourceOptions: {home: f.cwd, boundary: f.cwd}, env: {}, authPath: join(f.cwd, 'auth.json')});
    try {
      const snap = again.store.getSnapshot();
      const row = snap.messages.find(m => m.text === text)!;
      assert.deepEqual(row.attachments, [17, 18, 19].map(number => ({number, start: text.indexOf(`[Image #${number}]`)})));
      for (const body of [ambiguous, 'typed [Image #17]']) assert.equal(snap.messages.find(m => m.text === body)!.attachments, undefined);
      const {buildStageRows} = await import('../src/tui/timeline/stage.js');
      const {overlayView} = await import('../src/tui/timeline/timeline-overlay.js');
      const rows = buildStageRows(snap, 's', 'logox', 74, {}, null);
      const links = rows.filter(r => r.messageId === row.id).flatMap(r => r.hits ?? []).map(hit => hit.action.imageNumber).filter(Boolean);
      assert.deepEqual(links, [17, 18, 19]);
      const top = overlayView({rows, width: 74, height: 4, anchor: null}).rows[0] as typeof rows[number];
      assert.ok(top.hits?.some(hit => hit.action.imageNumber === 17));
      assert.equal((await again.journal.load('s', 'logox')).find(e => e.text === text)!.attachments, undefined);
    } finally {await again.close();}
  } finally {await rm(f.cwd, {recursive: true, force: true});}
});

test('resume restores the steered message as a steered row with the human text, and the model ledger keeps the notice', {timeout: 15000}, async () => {
  const started = gate(), release = gate(); let calls = 0;
  const f = await fixture(async () => {
    if (++calls === 1) {started.resolve(); await release.promise; return label();}
    return done();
  });
  let closed = false;
  try {
    await f.app.submit('resume goal'); await started.promise;
    const correction = 'resume correction [Image #12]';
    const attachments = [{number: 12, start: correction.indexOf('[')}];
    await f.app.submit(correction, 'logox', {mode: 'queue', attachments});
    await f.app.sendPendingNow(f.app.store.getSnapshot().pending[0]!.id);
    release.resolve(); await idle(f.app);
    await f.app.close(); closed = true;
    const config = await loadConfig(f.cwd, {provider: {model: 'fixture', context_window: 131072}, permissions: {mode: 'creative'}}, {}, f.cwd, f.cwd);
    const again = await createTestApplication({cwd: f.cwd, config, sessionId: 's', provider: {respond: async () => done()}, resourceOptions: {home: f.cwd, boundary: f.cwd}, env: {}, authPath: join(f.cwd, 'auth.json')});
    try {
      const row = again.store.getSnapshot().messages.find(message => message.role === 'user' && message.text.includes('resume correction'));
      assert.equal(row?.text, correction);
      assert.deepEqual(row?.attachments, attachments);
      assert.equal(row?.source, 'steered');
      const ledger = (await again.journal.load('s', 'logox')).find(entry => entry.text.includes('resume correction'));
      assert.ok(ledger?.message?.text.startsWith('[The user sent this while you were working.'));
    } finally {await again.close();}
  } finally {release.resolve(); if (!closed) await f.app.close(); await rm(f.cwd, {recursive: true, force: true});}
});
