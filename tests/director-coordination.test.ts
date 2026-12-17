import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DynamicEnsemble, type ActorContext, type TaskResult} from '../src/actors/ensemble.js';
import {ActorServices} from '../src/actors/services.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {DeliveryQueue} from '../src/actors/delivery-queue.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {Resources} from '../src/resources/manager.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Journal} from '../src/store/journal.js';
import {loadConfig} from '../src/config/config.js';
import {waitForSnapshot} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';
import {createAgent} from '../src/kernel/agent.js';
import {Tools} from '../src/tools/tools.js';
import {DIRECTOR_AUTOMATED_EVENT, DIRECTOR_RESULTS_READY} from '../src/prompts/runtime/director.js';

function gate() {let resolve!: () => void; const promise = new Promise<void>(done => {resolve = done;}); return {promise, resolve};}
const dispatch = (owners: string[]) => ({id: 'assign', name: 'Actor', arguments: JSON.stringify({tasks: owners.map(ownerId => ({ownerId, prompt: 'child work'}))})});
async function fixture(execute: (prompt: string, context: ActorContext, services: ActorServices) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'logox-test-coordination-'));
  const config = await loadConfig(directory, {}, {}, directory, directory);
  const catalog = new ActorCatalog(directory, {home: directory}); await catalog.load();
  const journal = new Journal(join(directory, 'journal')), store = new RuntimeStore(), deliveries = new DeliveryQueue('s', journal);
  let services!: ActorServices;
  const ensemble = new DynamicEnsemble('s', store, journal, async (prompt, context) => {
    services.definition(context); await execute(prompt, context, services);
  }, {concurrency: 'actor', deliveries, member: owner => catalog.find(owner), handoff: result => services.handoff(result),
    settled: (activity, status) => services.settled(activity, status)});
  services = new ActorServices({projectDir: directory, sessionId: 's', catalog, config, journal, deliveries, registry: new ProviderRegistry(config, {}),
    resources: new Resources(directory, {home: directory, boundary: directory}), getSnapshot: () => store.getSnapshot(),
    getActiveTask: owner => ensemble.getActiveTask(owner), canReceiveMessage: owner => ensemble.canReceiveMessage(owner),
    requireIdle() {}, enqueue: (owner, prompt, source, origin) => ensemble.dispatch(owner, prompt, source, origin),
    pauseBatch: id => ensemble.pauseBatch(id), resumeBatch: id => ensemble.resumeBatch(id), coordinationPath: join(directory, 'coordination.json')});
  await services.recover();
  return {ensemble, services, deliveries, journal, store, async close() {await ensemble.close(); await services.flush(); await rm(directory, {recursive: true, force: true});}};
}
async function allIdle(ensemble: DynamicEnsemble) {
  const end = Date.now() + 5000;
  while (ensemble.isBusy()) {if (Date.now() > end) throw new Error('Coordination did not settle'); await new Promise(resolve => setTimeout(resolve, 5));}
}

test('formal child delivery reaches a busy Director boundary without a redundant Director activity', {timeout: 8000}, async () => {
  const assigned = gate(), childRelease = gate(), parentRelease = gate();
  let director!: ActorContext;
  const report = 'Complete untruncated report. ' + 'evidence '.repeat(1000);
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {director = context; await services.execute(dispatch(['techne']), context); assigned.resolve(); await parentRelease.promise; context.say('Director completed.');}
    else if (context.ownerId === 'techne') {await childRelease.promise; context.say(report);}
    else {await context.drainInbox?.(); context.say('Unexpected duplicate coordination.');}
  });
  try {
    const parent = f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'});
    await assigned.promise; childRelease.resolve();
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'completed'));
    assert.equal(f.store.activities.list().filter(activity => activity.ownerId === 'logox').length, 1);
    const incoming = await director.drainInbox?.();
    assert.equal(incoming?.length, 1); assert.ok(incoming?.[0]?.text.includes(report));
    assert.match(incoming![0]!.text, /not new human authorization/);
    assert.equal(director.signal.aborted, false);
    parentRelease.resolve(); await parent.done; await allIdle(f.ensemble);
  } finally {childRelease.resolve(); parentRelease.resolve(); await f.close();}
});

const OWNERS = ['techne', 'kalon', 'aletheia'] as const;
const done = (f: Awaited<ReturnType<typeof fixture>>, owner: string) => waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === owner && ['completed', 'failed', 'cancelled'].includes(activity.status)));
const count = (text: string, needle: string) => text.split(needle).length - 1;
/** Three companions dispatched in one call; each runs until its gate opens and then reports (or throws). A Director that stays busy collects through `drain`, an idle one is woken. */
async function ensembleOf(options: {busy: boolean; failing?: string[]; tasks?: object[]}) {
  const release = Object.fromEntries(OWNERS.map(owner => [owner, gate()])) as Record<typeof OWNERS[number], ReturnType<typeof gate>>;
  const parentRelease = gate(), assigned = gate(), rework = gate(); const runs = new Map<string, number>(); const wakes: string[] = []; let director!: ActorContext; let wakeRuns = 0;
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId !== 'logox') {
      runs.set(context.ownerId, (runs.get(context.ownerId) ?? 0) + 1);
      if (runs.get(context.ownerId)! > 1) {await rework.promise; context.say('Reworked.'); return;}
      await Promise.race([release[context.ownerId as typeof OWNERS[number]].promise, new Promise<never>((_, reject) => context.signal.addEventListener('abort', () => reject(context.signal.reason), {once: true}))]);
      if (options.failing?.includes(context.ownerId)) throw new Error('boom');
      context.say(context.ownerId + ' full report.'); return;
    }
    if (prompt === 'start') {
      director = context;
      await services.execute({id: 'assign', name: 'Actor', arguments: JSON.stringify({tasks: options.tasks ?? OWNERS.map(ownerId => ({ownerId, prompt: 'child work'}))})}, context);
      assigned.resolve();
      if (options.busy) await parentRelease.promise;
      context.say('Dispatched.'); return;
    }
    wakeRuns++; if (prompt === 'continue') {services.resumeDirector(context.activityId); await services.flush();}
    wakes.push(...(await context.drainInbox?.() ?? []).map(message => message.text)); context.say('Handled.');
  });
  const id = (owner: string) => f.store.activities.list().find(activity => activity.ownerId === owner)!.activityId;
  const logoxRuns = () => f.store.activities.list().filter(activity => activity.ownerId === 'logox').length;
  const finish = async () => {for (const owner of OWNERS) release[owner].resolve(); parentRelease.resolve(); rework.resolve(); await f.close();};
  return {f, release, parentRelease, assigned, rework, wakes, id, logoxRuns, finish, director: () => director, wakeRuns: () => wakeRuns};
}

test('a working Director reads completed reports at each step without waiting for the last companion', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: true});
  try {
    const parent = e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}); await e.assigned.promise;
    e.release.techne.resolve(); e.release.kalon.resolve(); await done(e.f, 'techne'); await done(e.f, 'kalon');
    assert.equal(e.director().hasPendingInbox?.(), false, 'a partial batch alone does not interrupt a wait');
    assert.equal(e.f.deliveries.held('logox').length, 2);
    const early = await e.f.services.execute({id: 'read', name: 'ReadActor', arguments: JSON.stringify({ownerId: 'techne', activityId: e.id('techne')})}, e.director());
    assert.match(early.text, /techne full report\./); assert.match(early.text, /held/);
    assert.match(e.f.services.facts(e.director()), /Reported 2\/3; still running: Aletheia/);
    const incoming = await e.director().drainInbox?.();
    assert.equal(incoming?.length, 1);
    const text = incoming![0]!.text;
    for (const owner of ['techne', 'kalon']) assert.ok(text.includes(owner + ' full report.'), owner);
    assert.equal(count(text, DIRECTOR_RESULTS_READY), 1); assert.equal(count(text, '[Event '), 2);
    assert.ok(text.indexOf(DIRECTOR_RESULTS_READY) < text.indexOf('[Event '), 'the results line comes first');
    assert.deepEqual(await e.director().drainInbox?.(), []);
    assert.equal(e.f.deliveries.held('logox').length, 0);
    assert.equal(e.f.store.getSnapshot().messages.filter(m => m.reportOf).length, 2);
    e.release.aletheia.resolve(); await done(e.f, 'aletheia');
    const last = await e.director().drainInbox?.();
    assert.equal(last?.length, 1);
    assert.match(last![0]!.text, /aletheia full report/);
    assert.equal(count(last![0]!.text, '[Event '), 1);
    assert.equal(e.f.store.getSnapshot().messages.filter(m => m.reportOf).length, 3);
    e.parentRelease.resolve(); await parent.done; await allIdle(e.f.ensemble);
    assert.equal(e.logoxRuns(), 1);
  } finally {await e.finish();}
});

test('an idle Director is woken once for three held reports', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: false});
  try {
    await e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    for (const owner of OWNERS.slice(0, 2)) {e.release[owner].resolve(); await done(e.f, owner);}
    assert.equal(e.logoxRuns(), 1, 'no wake while a sibling is still working');
    e.release.aletheia.resolve(); await done(e.f, 'aletheia'); await allIdle(e.f.ensemble);
    assert.equal(e.logoxRuns(), 2); assert.equal(e.wakes.length, 1);
    for (const owner of OWNERS) assert.ok(e.wakes[0]!.includes(owner + ' full report.'));
    assert.equal(count(e.wakes[0]!, DIRECTOR_RESULTS_READY), 1);
  } finally {await e.finish();}
});

test('a non-deferred failure wakes an idle Director at once with the held sibling reports attached', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: false, failing: ['kalon']});
  try {
    await e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    e.release.techne.resolve(); await done(e.f, 'techne');
    assert.equal(e.f.deliveries.held('logox').length, 1);
    e.release.kalon.resolve(); await done(e.f, 'kalon');
    await waitFor(() => e.wakes.length, count => count > 0, {timeoutMs: 5000, label: 'wake'});
    assert.equal(e.f.store.activities.list().find(activity => activity.ownerId === 'aletheia')?.status === 'running', true, 'a sibling is still working');
    assert.equal(e.wakes.length, 1);
    assert.ok(e.wakes[0]!.includes('techne full report.')); assert.match(e.wakes[0]!, /Actor kalon activity \S+ \(failed\)/);
    assert.equal(e.f.deliveries.held('logox').length, 0);
  } finally {await e.finish();}
});

test('a help request reaches a busy Director with the held reports', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: true});
  try {
    const parent = e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}); await e.assigned.promise;
    e.release.techne.resolve(); await done(e.f, 'techne');
    assert.equal(e.f.deliveries.held('logox').length, 1);
    const kalon = e.f.store.activities.list().find(activity => activity.ownerId === 'kalon')!;
    await e.f.services.execute({id: 'help', name: 'SendMessage', arguments: JSON.stringify({to: 'logox', message: 'Urgent: the API shape changed.', type: 'ask'})}, {...e.director(), ownerId: 'kalon', activityId: kalon.activityId, rootActivityId: kalon.rootActivityId});
    const incoming = await e.director().drainInbox?.();
    assert.equal(incoming?.length, 1);
    assert.ok(incoming![0]!.text.includes('Urgent: the API shape changed.')); assert.ok(incoming![0]!.text.includes('techne full report.'));
    assert.ok(incoming![0]!.text.indexOf('Urgent') < incoming![0]!.text.indexOf('techne full report.'), 'help sorts before reports');
    e.parentRelease.resolve(); await parent.done;
  } finally {await e.finish();}
});

test('stopping one of three companions keeps the Director asleep; the next human message delivers all three items together', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: false});
  try {
    await e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    const stopped = e.id('aletheia');
    e.f.services.stopActor(stopped); e.f.ensemble.cancel(stopped, 'user');
    await done(e.f, 'aletheia');
    e.release.techne.resolve(); e.release.kalon.resolve(); await done(e.f, 'techne'); await done(e.f, 'kalon'); await allIdle(e.f.ensemble);
    assert.equal(e.logoxRuns(), 1, 'the Director is not woken behind the human back');
    assert.equal(e.f.deliveries.pending('logox').filter(item => !item.deferredUntilHuman).length, 0);
    assert.equal(e.f.deliveries.held('logox').length, 2);
    assert.equal(e.f.deliveries.snapshot().filter(item => item.deferredUntilHuman && item.status === 'pending').length, 1);
    assert.match(e.f.services.facts({ownerId: 'logox', activityId: 'x', rootActivityId: e.f.store.activities.list().find(activity => activity.ownerId === 'techne')!.rootActivityId}), /held until the human speaks again/);
    await e.f.ensemble.dispatch('logox', 'continue', 'logox', {inputKind: 'human'}).done; await allIdle(e.f.ensemble);
    assert.equal(e.wakes.length, 1);
    const text = e.wakes[0]!;
    assert.equal(count(text, '[Event '), 3); assert.ok(text.includes('techne full report.')); assert.ok(text.includes('kalon full report.')); assert.match(text, /Actor aletheia/);
    assert.equal(e.f.deliveries.held('logox').length, 0);
  } finally {await e.finish();}
});

test('Logox cancelling a companion wakes it at once with the held reports', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: false});
  try {
    await e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    e.release.techne.resolve(); await done(e.f, 'techne');
    assert.equal(e.f.ensemble.cancelActor('kalon', 'activity').success, true); await done(e.f, 'kalon');
    await waitFor(() => e.wakes.length, count => count > 0, {timeoutMs: 5000, label: 'wake'});
    assert.ok(e.wakes[0]!.includes('techne full report.')); assert.match(e.wakes[0]!, /Actor kalon/);
  } finally {await e.finish();}
});

test('an after pipeline reports once, in one batch, when its last task ends', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: false, tasks: [{id: 'review', ownerId: 'aletheia', prompt: 'review'}, {ownerId: 'kalon', prompt: 'fix', after: ['review']}]});
  try {
    await e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    e.release.aletheia.resolve(); await done(e.f, 'aletheia');
    e.release.kalon.resolve(); await done(e.f, 'kalon'); await allIdle(e.f.ensemble);
    assert.equal(e.logoxRuns(), 2); assert.equal(e.wakes.length, 1);
    assert.ok(e.wakes[0]!.includes('aletheia full report.')); assert.ok(e.wakes[0]!.includes('kalon full report.'));
  } finally {await e.finish();}
});

test('a closing Director does not start another step just for a partial batch', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: true, tasks: [{ownerId: 'techne', prompt: 'a'}, {ownerId: 'kalon', prompt: 'b'}]});
  try {
    const parent = e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}); await e.assigned.promise;
    e.release.techne.resolve(); await done(e.f, 'techne');
    await e.f.services.execute({id: 'more', name: 'Actor', arguments: JSON.stringify({tasks: [{ownerId: 'aletheia', prompt: 'c'}]})}, e.director());
    e.release.kalon.resolve(); await done(e.f, 'kalon');
    assert.deepEqual(await e.director().closeInbox?.(), [], 'the new task keeps the wake batch open');
    e.parentRelease.resolve(); await parent.done;
    assert.equal(e.logoxRuns(), 1);
    e.release.aletheia.resolve(); await done(e.f, 'aletheia'); await allIdle(e.f.ensemble);
    assert.equal(e.wakeRuns(), 1); assert.equal(count(e.wakes[0]!, '[Event '), 3);
  } finally {await e.finish();}
});

test('a teammate message that wakes a reported companion keeps the batch open until the rework ends', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: true, tasks: [{ownerId: 'techne', prompt: 'a'}, {ownerId: 'kalon', prompt: 'b'}]});
  try {
    const parent = e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}); await e.assigned.promise;
    e.release.techne.resolve(); await done(e.f, 'techne');
    const kalon = e.f.store.activities.list().find(activity => activity.ownerId === 'kalon')!;
    const sent = await e.f.services.execute({id: 'w', name: 'SendMessage', arguments: JSON.stringify({to: 'techne', message: 'Please adjust.', wake: true})},
      {...e.director(), ownerId: 'kalon', activityId: kalon.activityId, rootActivityId: kalon.rootActivityId, inputKind: 'director' as const});
    assert.equal(sent.isError, false);
    assert.equal(e.f.store.activities.list().filter(activity => activity.ownerId === 'techne').length, 2, 'the wake opens a rework activity');
    e.release.kalon.resolve(); await done(e.f, 'kalon');
    assert.equal(e.f.deliveries.held('logox').length, 2, 'the rework keeps the wake batch open');
    e.rework.resolve(); await waitForSnapshot(e.f.store, snapshot => snapshot.activities.filter(activity => activity.ownerId === 'techne').every(activity => activity.status === 'completed'));
    const batch = await e.director().drainInbox?.();
    assert.equal(batch?.length, 1); assert.equal(count(batch![0]!.text, '[Event '), 2);
    e.parentRelease.resolve(); await parent.done;
  } finally {await e.finish();}
});

test('an inform to an idle Director waits in its inbox: no wake, held reports stay held, the next wake reads it', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: false});
  try {
    await e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    e.release.techne.resolve(); await done(e.f, 'techne');
    const kalon = e.f.store.activities.list().find(activity => activity.ownerId === 'kalon')!;
    const sent = await e.f.services.execute({id: 'fyi', name: 'SendMessage', arguments: JSON.stringify({to: 'logox', message: 'FYI: renamed the helper.'})},
      {...e.director(), ownerId: 'kalon', activityId: kalon.activityId, rootActivityId: kalon.rootActivityId, inputKind: 'director' as const});
    assert.equal(sent.isError, false); assert.match(sent.text, /without waking it.*"ask" or wake: true/);
    await e.f.services.flush();
    assert.equal(e.logoxRuns(), 1, 'an inform never wakes the Director');
    assert.equal(e.f.deliveries.held('logox').length, 1, 'an inform never releases held reports');
    e.release.kalon.resolve(); e.release.aletheia.resolve(); await done(e.f, 'kalon'); await done(e.f, 'aletheia'); await allIdle(e.f.ensemble);
    assert.equal(e.wakeRuns(), 1, 'one wake for the whole batch');
    assert.ok(e.wakes.some(text => text.includes('FYI: renamed the helper.')), 'the wake reads the inbox note');
  } finally {await e.finish();}
});

test('a passive delivery to a reported companion does not block the batch', {timeout: 10000}, async () => {
  const e = await ensembleOf({busy: true, tasks: [{ownerId: 'techne', prompt: 'a'}, {ownerId: 'kalon', prompt: 'b'}]});
  try {
    const parent = e.f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}); await e.assigned.promise;
    e.release.techne.resolve(); await done(e.f, 'techne');
    const kalon = e.f.store.activities.list().find(activity => activity.ownerId === 'kalon')!;
    const kalonContext = {...e.director(), ownerId: 'kalon', activityId: kalon.activityId, rootActivityId: kalon.rootActivityId, inputKind: 'director' as const};
    const passive = await e.f.services.execute({id: 'p', name: 'SendMessage', arguments: JSON.stringify({to: 'techne', message: 'FYI only.'})}, kalonContext);
    assert.equal(passive.isError, false);
    assert.equal(e.f.store.activities.list().filter(activity => activity.ownerId === 'techne').length, 1, 'no activity for a passive delivery');
    e.release.kalon.resolve(); await done(e.f, 'kalon');
    const batch = await e.director().drainInbox?.();
    assert.equal(batch?.length, 1);
    assert.equal(count(batch![0]!.text, '[Event '), 2);
    e.parentRelease.resolve(); await parent.done;
  } finally {await e.finish();}
});

test('the batch release does not depend on whether the reporting activity already reads as terminal', async () => {
  for (const status of ['running', 'completed'] as const) {
    const f = await fixture(async () => {});
    try {
      f.store.activities.create({sessionId: 's', activityId: 'child-' + status, ownerId: 'techne', kind: 'actor', title: 'child', status, stage: '', detail: '', rootActivityId: 'root-' + status, inputKind: 'director'});
      await f.services.handoff({sessionId: 's', ownerId: 'techne', activityId: 'child-' + status, source: 'logox', rootActivityId: 'root-' + status,
        inputKind: 'director', status: 'completed', summary: {title: 'Done.', report: 'Report body.', source: 'local'}} as TaskResult);
      assert.equal(f.deliveries.held('logox').length, 0, status);
      assert.equal(f.deliveries.pending('logox').length, 1, status);
    } finally {await f.close();}
  }
});

test('restart: held reports of an ended root are released, those of a root with live work stay held', async () => {
  const f = await fixture(async () => {});
  try {
    f.store.activities.create({sessionId: 's', activityId: 'live-child', ownerId: 'kalon', kind: 'actor', title: 'live', status: 'queued', stage: '', detail: '', rootActivityId: 'live-root', inputKind: 'director'});
    for (const root of ['old-root', 'live-root']) await f.deliveries.enqueue({id: 'report-' + root, ownerId: 'logox', source: 'techne', rootActivityId: root, kind: 'report', inputKind: 'actor', text: 'Report ' + root, hold: 'root'});
    await f.services.recover();
    assert.equal(f.deliveries.held('logox').length, 2, 'nothing is released before the session replays');
    await f.services.settleHeldAfterRestore();
    assert.deepEqual(f.deliveries.pending('logox').map(item => item.id), ['report-old-root']);
    assert.deepEqual(f.deliveries.held('logox').map(item => item.id), ['report-live-root']);
  } finally {await f.close();}
});

test('idle Director wakes once for available reports and a repeated terminal handoff is deduplicated', {timeout: 8000}, async () => {
  const childRelease = gate(), wakeStarted = gate(), wakeRelease = gate(); let directorRuns = 0;
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId !== 'logox') {await childRelease.promise; context.say('Saved report.'); return;}
    directorRuns++;
    if (prompt === 'start') await services.execute(dispatch(['techne']), context);
    else {wakeStarted.resolve(); await wakeRelease.promise; await context.drainInbox?.();}
    context.say('Director result.');
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    childRelease.resolve(); await wakeStarted.promise;
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'completed'));
    const child = f.store.activities.list().find(activity => activity.ownerId === 'techne')!;
    await f.services.handoff({sessionId: 's', ownerId: 'techne', activityId: child.activityId, source: 'logox', rootActivityId: child.rootActivityId,
      inputKind: 'director', status: 'completed', summary: {title: 'Saved report.', report: 'Saved report.', source: 'local'}} as TaskResult);
    wakeRelease.resolve(); await allIdle(f.ensemble);
    assert.equal(directorRuns, 2);
    assert.equal(f.deliveries.snapshot().filter(item => item.kind === 'report').length, 1);
  } finally {childRelease.resolve(); wakeRelease.resolve(); await f.close();}
});

test('late child results cannot undo explicit human stop and remain pending for new human work', {timeout: 8000}, async () => {
  const assigned = gate(), release = gate(); let directorRuns = 0;
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'logox') {directorRuns++; await services.execute(dispatch(['techne']), context); assigned.resolve(); await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), {once: true}));}
    else {await release.promise; context.say('Late full report.');}
  });
  try {
    const parent = f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}); await assigned.promise;
    f.services.stopDirector(parent.activityId); parent.cancel(); await parent.done;
    release.resolve(); await allIdle(f.ensemble);
    assert.equal(directorRuns, 1); assert.equal(f.services.recovery.stopped(), true);
    assert.ok(f.deliveries.pending('logox').some(item => item.text.includes('Late full report.')));
  } finally {release.resolve(); await f.close();}
});

for (const stopTarget of ['active', 'queued-wake'] as const) test(`stopping ${stopTarget} invalidates a wake queued behind a sealed Director`, {timeout: 8000}, async () => {
  const sealed = gate(), release = gate(); let requests = 0;
  const f = await fixture(async (prompt, context) => {
    if (prompt === 'finishing') {await context.closeInbox?.(); sealed.resolve(); await release.promise; return;}
    const agent = createAgent({cwd: '.', store: f.store, tools: new Tools('.'), iterations: 1, retries: 0,
      requestBase: async () => ({system: 'fixture', tools: []}),
      provider: () => ({async respond() {requests++; return {message: {role: 'assistant', text: 'Unexpected wake.'}, stop: 'complete'};}})});
    await agent(prompt, context);
  });
  try {
    const parent = f.ensemble.dispatch('logox', 'finishing', 'logox', {inputKind: 'human'}); await sealed.promise;
    await f.services.handoff({ownerId: 'techne', activityId: 'finished-child', rootActivityId: parent.activityId, source: 'logox',
      inputKind: 'director', status: 'completed', summary: {title: 'Saved report', report: 'Report survives stop.', source: 'local'}});
    const wake = f.store.activities.list().find(activity => activity.ownerId === 'logox' && activity.status === 'queued')!;
    assert.ok(wake, 'A report admitted after sealing queues a successor');
    f.services.stopDirector(stopTarget === 'active' ? parent.activityId : wake.activityId);
    if (stopTarget === 'active') parent.cancel(); else f.ensemble.cancel(wake.activityId);
    release.resolve(); await parent.done; await allIdle(f.ensemble);
    assert.equal(requests, 0, 'Explicit stop prevents queued notification work from making a model request');
    assert.equal(f.services.recovery.stopped(), true);
    assert.ok(f.deliveries.pending('logox').some(item => item.text.includes('Report survives stop.')));
  } finally {release.resolve(); await f.close();}
});

test('direct Actor failure stays in the direct conversation rather than silently transferring its transcript to Director', {timeout: 8000}, async () => {
  let directorRuns = 0;
  const f = await fixture(async (_prompt, context) => {if (context.ownerId === 'techne') throw new Error('Direct private failure'); directorRuns++; context.say('Should not run.');});
  try {
    await f.ensemble.dispatch('techne', 'private task', 'direct', {inputKind: 'human'}).done; await allIdle(f.ensemble);
    assert.equal(directorRuns, 0); assert.equal(f.deliveries.pending('logox').length, 0);
    assert.equal((await f.journal.load('s', 'logox')).length, 0);
  } finally {await f.close();}
});

test('notification wake-ups retain the existing no-progress dispatch depth instead of resetting it', {timeout: 8000}, async () => {
  const decisions: boolean[] = [];
  const f = await fixture(async (_prompt, context, services) => {
    if (context.ownerId !== 'logox') {context.say('Child observation.'); return;}
    await context.drainInbox?.();
    if (decisions.length < 5) decisions.push((await services.execute(dispatch(['techne']), context)).isError);
    context.say('Director round.');
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done; await allIdle(f.ensemble);
    assert.deepEqual(decisions, [false, false, false, true]);
  } finally {await f.close();}
});

for (const sameRoot of [false, true]) test(`exhausted recovery cannot be weakened by ${sameRoot ? 'a later sibling report' : 'an unrelated busy Director'}`, {timeout: 8000}, async () => {
  const started = gate(), release = gate(); let director!: ActorContext;
  const f = await fixture(async (_prompt, context) => {director = context; started.resolve(); await release.promise;});
  try {
    const parent = f.ensemble.dispatch('logox', 'current work', 'logox', {inputKind: 'human'}); await started.promise;
    const root = sameRoot ? parent.activityId : 'previous-root';
    await f.journal.checkpoint('s', {activityId: 'failed-child', ownerId: 'techne', rootActivityId: root,
      inputKind: 'director', source: 'logox', prompt: 'Original task', status: 'failed', time: 1});
    await f.deliveries.enqueue({id: 'exhausted', ownerId: 'logox', source: 'techne', sourceActivityId: 'failed-child', rootActivityId: root,
      kind: 'failure', inputKind: 'actor', text: 'Recovery requires a human decision.',
      origin: {rootActivityId: root, recovery: {key: 'interrupted', attempt: 2, exhausted: true}}});
    if (sameRoot) await f.deliveries.enqueue({id: 'older-sibling', ownerId: 'logox', source: 'kalon', rootActivityId: root,
      kind: 'report', inputKind: 'actor', text: 'Sibling finished under an earlier attempt.',
      origin: {rootActivityId: root, recovery: {key: 'interrupted', attempt: 1}}});
    await director.drainInbox?.();
    const inherited = director.inboundRecovery?.();
    const result = await f.services.execute({id: 'resume-exhausted', name: 'Actor', arguments: JSON.stringify({tasks: [
      {ownerId: 'techne', resumeTask: 'failed-child', prompt: 'Continue remaining work'},
    ]})}, {...director, ...(inherited ? {recovery: inherited} : {})});
    assert.equal(result.isError, true, 'Delivery of a report does not grant a new recovery attempt for its root');
    assert.equal(f.store.activities.list().filter(activity => activity.ownerId === 'techne').length, 0);
    if (sameRoot) assert.equal(inherited?.exhausted, true, 'Older reports cannot replace an exhausted failure');
    release.resolve(); await parent.done;
  } finally {release.resolve(); await f.close();}
});

test('a human continuation grant unlocks only its own exhausted root', {timeout: 8000}, async () => {
  const started = gate(), release = gate(); let director!: ActorContext;
  const f = await fixture(async (_prompt, context) => {director = context; started.resolve(); await release.promise;});
  try {
    const parent = f.ensemble.dispatch('logox', 'Explicitly continue this root', 'logox', {inputKind: 'human', grantExecution: true}); await started.promise;
    for (const root of [parent.activityId, 'unrelated-root']) {
      await f.journal.checkpoint('s', {activityId: 'failed-' + root, ownerId: 'techne', rootActivityId: root,
        inputKind: 'director', source: 'logox', prompt: 'Original task', status: 'failed', time: 1});
      await f.deliveries.enqueue({id: 'exhausted-' + root, ownerId: 'logox', source: 'techne', rootActivityId: root,
        kind: 'failure', inputKind: 'actor', text: 'Recovery exhausted.', origin: {recovery: {key: 'interrupted', attempt: 2, exhausted: true}}});
    }
    await f.services.grantExecution(director); await director.drainInbox?.();
    const request = (root: string) => ({id: 'continue-' + root, name: 'Actor', arguments: JSON.stringify({tasks: [
      {ownerId: 'techne', resumeTask: 'failed-' + root, prompt: 'Continue only remaining work'},
    ]})});
    assert.equal((await f.services.execute(request('unrelated-root'), director)).isError, true);
    const inherited = director.inboundRecovery?.();
    assert.equal((await f.services.execute(request(parent.activityId), {...director, ...(inherited ? {recovery: inherited} : {})})).isError, false);
    await f.deliveries.enqueue({id: 'new-exhaustion', ownerId: 'logox', source: 'techne', rootActivityId: parent.activityId,
      kind: 'failure', inputKind: 'actor', text: 'A new failure exhausted the fresh grant.',
      origin: {recovery: {key: 'interrupted', attempt: 2, exhausted: true}}});
    await director.drainInbox?.();
    assert.equal(director.inboundRecovery?.()?.exhausted, true, 'A grant cannot suppress future exhaustion');
    release.resolve(); await parent.done;
  } finally {release.resolve(); await f.close();}
});

for (const recoverAfterRestart of [false, true]) test(`terminal report survives queue persistence failure through ${recoverAfterRestart ? 'restart recovery' : 'settlement retry'}`, {timeout: 8000}, async () => {
  const assigned = gate(), childRelease = gate(), parentRelease = gate();
  const report = 'Full handoff evidence. ' + 'preserved output '.repeat(1000);
  const f = await fixture(async (prompt, context, services) => {
    if (prompt === 'start') {await services.execute(dispatch(['techne']), context); assigned.resolve(); await parentRelease.promise;}
    else if (context.ownerId === 'techne') {await childRelease.promise; context.say(report);}
    else await context.drainInbox?.();
  });
  const save = f.journal.saveDeliveries.bind(f.journal); let fail = true;
  f.journal.saveDeliveries = async (session, records) => {
    if (fail && records.some(item => item.kind === 'report')) {
      if (!recoverAfterRestart) fail = false;
      throw new Error('Transient terminal queue write failure');
    }
    await save(session, records);
  };
  try {
    const parent = f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}); await assigned.promise;
    childRelease.resolve();
    await waitForSnapshot(f.store, snapshot => snapshot.activities.some(activity => activity.ownerId === 'techne' && activity.status === 'completed'));
    fail = false;
    const queue = recoverAfterRestart ? new DeliveryQueue('s', f.journal) : f.deliveries;
    if (recoverAfterRestart) {
      const restored = new ActorServices({...f.services.options, deliveries: queue}); await restored.recover(); await restored.flush();
    }
    const records = queue.snapshot().filter(item => item.kind === 'report');
    assert.equal(records.length, 1, 'A terminal handoff retains one retry identity until durable admission');
    assert.ok(records[0]!.text.includes(report), 'Recovery retains the complete formal report, not the summary fallback');
    assert.equal(f.store.activities.list().filter(activity => activity.ownerId === 'techne').length, 1, 'Recovering delivery never reruns child work');
    parentRelease.resolve(); await parent.done;
  } finally {childRelease.resolve(); parentRelease.resolve(); await f.close();}
});

test('broadcasts cannot bypass the stopped Director gate or create an untracked Director task', {timeout: 8000}, async () => {
  let directorRuns = 0;
  const f = await fixture(async (_prompt, context) => {if (context.ownerId === 'logox') directorRuns++; context.say('Received.');});
  try {
    f.services.stopDirector('stopped-director');
    const context: ActorContext = {sessionId: 's', ownerId: 'techne', activityId: 'broadcast-source', history: [],
      signal: new AbortController().signal, report() {}, say() {}, async record() {},
      async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {return false;}};
    const result = await f.services.execute({id: 'broadcast', name: 'SendMessage', arguments: JSON.stringify({to: 'all', message: 'A shared boundary needs attention.'})}, context);
    assert.equal(result.isError, false); await allIdle(f.ensemble);
    assert.equal(directorRuns, 0); assert.equal(f.services.recovery.stopped(), true);
    assert.ok(f.deliveries.pending('logox').some(item => item.text.includes('A shared boundary needs attention.')));
  } finally {await f.close();}
});

test('explicit assistance reaches a busy Director as a priority event without process interruption', {timeout: 8000}, async () => {
  const started = gate(), release = gate(); let director!: ActorContext;
  const f = await fixture(async (_prompt, context) => {director = context; started.resolve(); await release.promise; context.say('Done.');});
  try {
    const parent = f.ensemble.dispatch('logox', 'active', 'logox', {inputKind: 'human'}); await started.promise;
    const result = await f.services.execute({id: 'help-1', name: 'SendMessage', arguments: JSON.stringify({to: 'logox', message: 'Need a decision on the shared boundary.', summary: 'Boundary help', type: 'ask'})},
      {...director, ownerId: 'techne', activityId: 'direct-child', source: 'direct'});
    assert.equal(result.isError, false);
    assert.ok(f.deliveries.pending('logox', parent.activityId).some(item => item.kind === 'help'));
    const incoming = await director.drainInbox?.(); assert.ok(incoming?.[0]?.text.includes('Need a decision on the shared boundary.'));
    assert.equal(f.store.activities.list().filter(activity => activity.ownerId === 'logox').length, 1);
    assert.equal(director.signal.aborted, false);
    release.resolve(); await parent.done;
  } finally {release.resolve(); await f.close();}
});

test('the Director wake prompt opens with the automated-event line once; delivered reports and human entries do not', {timeout: 10000}, async () => {
  const release = gate(), wakePrompts: string[] = [], drained: string[] = [];
  const f = await fixture(async (prompt, context, services) => {
    if (context.ownerId === 'techne') {await release.promise; context.say('techne full report.'); return;}
    if (prompt === 'start') {await services.execute(dispatch(['techne']), context); context.say('Dispatched.'); return;}
    wakePrompts.push(prompt); drained.push(...(await context.drainInbox?.() ?? []).map(message => message.text)); context.say('Handled.');
  });
  try {
    await f.ensemble.dispatch('logox', 'start', 'logox', {inputKind: 'human'}).done;
    release.resolve(); await done(f, 'techne'); await allIdle(f.ensemble);
    assert.equal(wakePrompts.length, 1);
    assert.ok(wakePrompts[0]!.startsWith(DIRECTOR_AUTOMATED_EVENT + '\n'));
    assert.equal(count(wakePrompts[0]!, DIRECTOR_AUTOMATED_EVENT), 1);
    assert.equal(drained.length, 1);
    assert.equal(count(drained[0]!, DIRECTOR_AUTOMATED_EVENT), 0, 'delivered reports already carry their provenance label');
    assert.ok(drained[0]!.includes('techne full report.'));
    const ledger = (await f.journal.loadRaw('s', 'logox')).filter(entry => entry.role === 'user');
    const human = ledger.filter(entry => entry.inputKind === 'human'), automated = ledger.filter(entry => entry.inputKind !== 'human');
    assert.equal(human.length, 1); assert.ok(!human[0]!.text.includes(DIRECTOR_AUTOMATED_EVENT));
    assert.equal(automated.length, 2);
    assert.equal(automated.filter(entry => entry.text.startsWith(DIRECTOR_AUTOMATED_EVENT)).length, 1, 'only the wake prompt carries the line');
  } finally {release.resolve(); await f.close();}
});
