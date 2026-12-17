import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {loadConfig} from '../src/config/config.js';
import {workspaceDataDir} from '../src/config/project-data.js';
import {WorkspaceHubError, workspaceHubSnapshotSchema, workspaceHubEventSchema, type WorkspaceHubEvent} from '../src/host/contracts.js';
import {createSharedServices} from '../src/host/shared-services.js';
import {createWorkspaceHub, type WorkspaceHubOptions} from '../src/host/workspace-hub.js';
import {getActorScratchpadDir, pastedImageDir} from '../src/kernel/scratchpad.js';
import {ProjectHost} from '../src/project-host.js';
import type {Provider} from '../src/runtime/messages.js';
import {SessionManager} from '../src/store/sessions.js';
import {listBackgroundJobs, startBackgroundProcess} from '../src/tools/process.js';
import {finalizingProvider} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

const reply = {stop: 'complete', message: {role: 'assistant', text: 'Done'}} as const;
async function fixture(t: test.TestContext, options: WorkspaceHubOptions = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'logox-workspace-hub-')));
  const config = await loadConfig(home, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072},
    workspace: {maxActiveHosts: 2, idleEvictMs: 60_000}}, {}, home, home);
  const hub = await createWorkspaceHub({config, resourceOptions: {home, boundary: home}, env: {}, interactive: false,
    provider: finalizingProvider({async respond() {return reply;}}), ...options});
  t.after(async () => {
    try {await hub.shutdown();} finally {await rm(home, {recursive: true, force: true, maxRetries: 10});}
  });
  async function add(name: string) {
    const path = join(home, name);
    await mkdir(path, {recursive: true});
    return (await hub.addWorkspace(path)).key;
  }
  const summary = (key: string) => hub.getSnapshot().workspaces.find(w => w.key === key)!;
  return {hub, home, add, summary};
}

test('four concurrent sessions in two colliding workspaces keep requests, leases, plans and journals isolated', async t => {
  const requests: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  const provider: Provider = finalizingProvider({async respond(request) {
    requests.push([request.system, ...request.messages.map(m => m.text)].join('\n'));
    await gate;
    return reply;
  }});
  const {hub, add, summary} = await fixture(t, {provider});
  const a = await add('a-b'), b = await add(join('a', 'b'));
  assert.match(b, /~[0-9a-f]{10}$/);
  const handles = await Promise.all([a, b, a, b].map(key => hub.createSession(key)));
  assert.equal(summary(a).open, 2);
  await assert.rejects(hub.deleteSession(a, handles[0]!.id), {code: 'SESSION_IN_USE'});
  assert.equal(summary(b).open, 2);
  assert.equal(hub.project(a)?.shared, hub.project(b)?.shared);
  assert.notEqual(hub.project(a)?.dataDir, hub.project(b)?.dataDir);
  const scratch = handles.map(s => getActorScratchpadDir(s.projectRoot, s.id, 'logox'));
  assert.equal(new Set(scratch).size, 4);
  const left = hub.project(a)!.permissions;
  const rule = await left.add({scope: 'session', decision: 'deny', tool: 'shell', pattern: 'npm test'}, handles[0]!.id);
  const project = await left.add({scope: 'project', decision: 'deny', tool: 'shell', pattern: 'npm run build'});
  await Promise.all(handles.map(async ({workspaceKey: key, id, projectRoot}, i) => {
    const app = hub.application(key, id)!;
    assert.equal(projectRoot, summary(key).path);
    assert.equal(app.projectRoot, projectRoot);
    assert.equal(app.permissions.snapshot(id).some(r => r.id === rule.id), i === 0);
    assert.equal(app.permissions.snapshot(id).some(r => r.id === project.id), key === a);
    for (const [j, path] of scratch.entries()) {
      const decision = app.permissions.evaluate({tool: 'write', paths: [path], risky: true}, id);
      assert.equal(decision.decision === 'allow', i === j);
    }
    await hub.planOp(key, id, {op: 'create', title: 'Plan ' + i, nodes: [{title: 'Test', owner: 'techne'}]});
    assert.deepEqual(hub.plans(key, id).map(p => p.title), ['Plan ' + i]);
  }));
  try {
    await Promise.all(handles.map((s, i) => hub.submit(s.workspaceKey, s.id, 'marker-' + i)));
    await waitFor(() => requests.length, n => n === 4, {label: 'four simultaneous requests'});
    for (const [i, path] of scratch.entries()) {
      const request = requests.find(text => text.includes('marker-' + i))!;
      assert.ok(request.includes(path) || request.includes(JSON.stringify(path).slice(1, -1)), 'actor scratch path in request');
      assert.ok(request.includes(handles[i]!.projectRoot) || request.includes(JSON.stringify(handles[i]!.projectRoot).slice(1, -1)));
    }
  } finally {release();}
  await waitFor(() => hub.canRestart(), Boolean, {label: 'sessions and usage writes settled'});
  for (const [i, {workspaceKey: key, id}] of handles.entries()) {
    const ledger = await hub.project(key)!.journal.load(id, 'logox');
    assert.deepEqual(ledger.filter(m => m.role === 'user').map(m => m.text).filter(s => s.startsWith('marker-')), ['marker-' + i]);
    assert.deepEqual(await hub.project(key === a ? b : a)!.journal.load(id, 'logox'), []);
  }
  await assert.rejects(hub.submit(b, handles[0]!.id, 'wrong project'), {code: 'SESSION_NOT_FOUND'});
  await hub.closeWorkspace(a);
  assert.equal(summary(a).host, 'cold');
  assert.equal(hub.session(b, handles[1]!.id), handles[1]);
});

test('identical session IDs resolve only the attached occurrence in their own workspace after trimming', async t => {
  const {hub, add} = await fixture(t);
  const raw = '  [Image #1] and [Image #1]  ', text = raw.trim();
  const sessions = await Promise.all([await add('left'), await add('right')].map(key => hub.createSession(key, 'same')));
  for (const {workspaceKey, id, projectRoot} of sessions) {
    const dir = pastedImageDir(projectRoot, id);
    await mkdir(dir, {recursive: true});
    t.after(() => rm(dir, {recursive: true, force: true}));
    await writeFile(join(dir, 'image-1.png'), workspaceKey);
    await hub.submit(workspaceKey, id, raw, 'logox', {mode: 'queue', attachments: [{start: raw.lastIndexOf('['), number: 1}]});
  }
  await waitFor(() => hub.canRestart(), Boolean, {label: 'image submissions settled'});
  for (const {workspaceKey, id} of sessions) {
    const entries = await hub.project(workspaceKey)!.journal.load(id, 'logox');
    const entry = entries.find(item => item.role === 'user' && item.text === text);
    assert.deepEqual(entry?.attachments, [{start: text.lastIndexOf('['), number: 1}]);
    assert.ok(entry?.message?.role === 'user');
    assert.deepEqual(entry.message.images?.map(image => image.data), [Buffer.from(workspaceKey).toString('base64')]);
  }
});

test('cold actions never start services, opens coalesce, recovered history registers only after success', async t => {
  const {hub, home, add, summary} = await fixture(t);
  const key = await add('repo');
  const s = await hub.createSession(key);
  await hub.submit(key, s.id, 'Saved');
  await waitFor(() => hub.canRestart(), Boolean, {label: 'session idle'});
  await hub.closeWorkspace(key);
  const open = t.mock.method(ProjectHost, 'open');
  await hub.refresh();
  await hub.renameWorkspace(key, 'Project');
  await hub.pinWorkspace(key, true);
  await hub.renameSession(key, s.id, 'Title');
  await hub.pinSession(key, s.id, true);
  assert.equal((await hub.sessions(key))[0]?.title, 'Title');
  assert.ok((await hub.sessions(key))[0]?.pinned);
  assert.equal(open.mock.callCount(), 0);
  const [one, two] = await Promise.all([hub.openSession(key, s.id), hub.openSession(key, s.id)]);
  assert.equal(one, two);
  assert.equal(open.mock.callCount(), 1);
  assert.equal((await hub.sessions(key))[0]?.state, 'open');
  await assert.rejects(hub.sessions(key, {signal: AbortSignal.abort()}), {name: 'AbortError'});
  await assert.rejects(hub.deleteSession(key, s.id), {code: 'SESSION_IN_USE'});
  await hub.closeWorkspace(key);
  await hub.deleteSession(key, s.id);
  assert.deepEqual(await hub.sessions(key), []);
  await hub.hideWorkspace(key);
  assert.equal(summary(key), undefined);
  const path = join(home, 'history');
  await mkdir(path);
  const manager = await SessionManager.open(path, {dataDir: workspaceDataDir('recovered', home)});
  await manager.touch('known');
  await hub.refresh();
  assert.equal(summary('recovered').state, 'history-only');
  await assert.rejects(hub.openSession('recovered', 'unknown'), {code: 'SESSION_NOT_FOUND'});
  assert.equal((await hub.registry.read()).length, 1);
  await hub.openSession('recovered', 'known');
  assert.equal(summary('recovered').state, 'registered');
  assert.equal(summary('recovered').path, path);
  assert.equal(hub.project('recovered')?.dataDir, workspaceDataDir('recovered', home));
  assert.ok(Object.isFrozen(hub.getSnapshot().workspaces));
  assert.deepEqual(workspaceHubSnapshotSchema.parse(JSON.parse(JSON.stringify(hub.getSnapshot()))), hub.getSnapshot());
});

test('unknown, offline, pathless and failed hosts have distinct codes, and a failed open is retryable', async t => {
  const {hub, home, add, summary} = await fixture(t);
  const key = await add('missing');
  await rm(summary(key).path!, {recursive: true});
  await mkdir(workspaceDataDir('unknown', home), {recursive: true});
  await hub.refresh();
  await assert.rejects(hub.sessions('absent'), {code: 'WORKSPACE_NOT_FOUND'});
  await assert.rejects(hub.createSession('unknown'), {code: 'WORKSPACE_HISTORY_ONLY'});
  await assert.rejects(hub.createSession(key), {code: 'WORKSPACE_MISSING'});
  await assert.rejects(hub.openSession(key, 'id'), {code: 'WORKSPACE_MISSING'});
  assert.deepEqual(await hub.sessions(key), []);
  const bad = await add('bad');
  const file = join(workspaceDataDir(bad, home), 'permissions.json');
  await mkdir(workspaceDataDir(bad, home), {recursive: true});
  await writeFile(file, '{invalid');
  await assert.rejects(hub.createSession(bad), {code: 'HOST_FAILED'});
  assert.equal(summary(bad).host, 'failed');
  await rm(file);
  await hub.createSession(bad);
  assert.equal(summary(bad).host, 'active');
  await hub.shutdown();
  await assert.rejects(hub.createSession(bad), {code: 'HUB_CLOSED'});
});

test('incremental events are synchronous, JSON-safe, scoped and unsubscribe cleanly', async t => {
  const {hub, add} = await fixture(t);
  const a = await add('first'), b = await add('next'), c = await add('last');
  const {id} = await hub.createSession(a);
  const events: WorkspaceHubEvent[] = [];
  const stop = hub.subscribeEvents(event => events.push(event));
  const app = hub.application(a, id)!;
  const start = performance.now();
  const ticket = app.store.interactions.open({kind: 'question', sessionId: id, activityId: 'local',
    ownerId: 'logox', title: 'Question', questions: [{id: 'q', header: 'Pick', question: 'Ready?'}]});
  assert.ok(performance.now() - start < 50);
  assert.ok(events.some(e => e.type === 'session.needs_you' && e.item.interactionId === ticket.requestId && e.workspaceKey === a));
  assert.ok(events.some(e => e.type === 'snapshot.changed' && e.needsYouCount === 1 && e.changedWorkspaces.join() === a));
  app.store.interactions.cancel(ticket.requestId, 'Cancelled');
  assert.ok(events.some(e => e.type === 'session.needs_you_resolved' && e.interactionId === ticket.requestId));
  assert.equal(events.filter(e => e.type === 'session.turn_settled' && e.sessionId === id && !e.busy).length, 1);
  await hub.createSession(b);
  await hub.createSession(c);
  await hub.closeWorkspace(b);
  assert.ok(events.some(e => e.type === 'host.evicted' && e.workspaceKey === a && e.reason === 'lru'));
  assert.ok(events.some(e => e.type === 'host.evicted' && e.workspaceKey === b && e.reason === 'closed'));
  for (const event of events) assert.deepEqual(workspaceHubEventSchema.parse(JSON.parse(JSON.stringify(event))), event);
  stop();
  const before = events.length;
  await hub.closeWorkspace(c);
  assert.equal(events.length, before);
});

test('attention is immediate across hosts, busy work guards mode changes, stop keeps the lease', async t => {
  const provider: Provider = {async respond() {
    return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [
      {name: 'shell', id: 'call', arguments: JSON.stringify({command: 'node -e "process.exit(0)"'})}]}};
  }};
  const {hub, add, summary} = await fixture(t, {provider});
  const a = await add('left'), b = await add('right');
  const first = await hub.createSession(a), second = await hub.createSession(b);
  const lease = hub.project(b)!.manager;
  let seen = 0;
  const stop = hub.subscribe(() => {seen = Math.max(seen, hub.getSnapshot().needsYou.length);});
  await hub.submit(b, second.id, 'Run');
  await waitFor(() => hub.getSnapshot().needsYou, items => items.length === 1, {label: 'approval'});
  assert.equal(summary(b).waiting, 1);
  assert.equal(hub.canRestart(), false);
  await assert.rejects(hub.closeWorkspace(b), {code: 'WORKSPACE_BUSY'});
  await assert.rejects(hub.project(a)!.permissions.setMode('creative'), /right/);
  const question = {sessionId: first.id, ownerId: 'logox', activityId: 'local', kind: 'question' as const};
  const ticket = hub.application(a, first.id)!.store.interactions.open({...question, title: 'One\nline',
    questions: [{id: 'q', header: 'Pick', question: 'Ready?'}]});
  assert.equal(seen, 2);
  const item = hub.getSnapshot().needsYou.find(n => n.workspaceKey === a)!;
  assert.equal(item.summary, 'One line');
  assert.equal(item.interactionId, ticket.requestId);
  assert.ok(hub.respond(a, first.id, {...question, requestId: ticket.requestId, answers: {q: {type: 'text', text: 'yes'}}}).ok);
  assert.equal(hub.getSnapshot().needsYou.length, 1);
  await startBackgroundProcess(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], second.projectRoot, {sessionId: second.id, ownerId: 'logox'}, 25);
  assert.equal(summary(b).backgroundJobs, 1);
  await hub.stopSession(b, second.id);
  await waitFor(() => hub.canRestart(), Boolean, {label: 'stop settles'});
  assert.equal(hub.session(b, second.id), second);
  assert.equal(hub.getSnapshot().needsYou.length, 0);
  assert.equal(summary(b).backgroundJobs, 0);
  assert.ok(second.getSnapshot().activities.some(act => act.status === 'cancelled'));
  await assert.rejects(lease.acquire(second.id), /in use/);
  await hub.submit(a, first.id, '/permissions mode creative');
  assert.equal(hub.shared.permissionMode.get(), 'creative');
  await hub.closeSession(b, second.id);
  assert.deepEqual(listBackgroundJobs(second.id), []);
  await (await lease.acquire(second.id)).release();
  stop();
});

test('hiding leaves live sessions usable, and shutdown drains activation without closing borrowed services', async t => {
  const {home, hub: owner, add} = await fixture(t);
  const key = await add('project');
  const shared = await createSharedServices({home, interactive: false});
  const close = t.mock.method(shared, 'close');
  const hub = await createWorkspaceHub({shared, resourceOptions: {boundary: home}, env: {}});
  try {
    const session = await hub.createSession(key);
    await hub.hideWorkspace(key);
    assert.equal(hub.getSnapshot().workspaces.length, 0);
    assert.equal(hub.session(key, session.id), session);
    await hub.stopSession(key, session.id);
    await hub.closeWorkspace(key);
    await owner.registry.unhide(key);
    await hub.refresh();
    const opening = hub.createSession(key);
    const shutdown = hub.shutdown();
    await assert.rejects(opening, {code: 'HUB_CLOSED'});
    await shutdown;
    assert.equal(hub.project(key), undefined);
    assert.equal(close.mock.callCount(), 0);
  } finally {await hub.shutdown(); await shared.close();}
});

test('idle timeout and explicit close both protect foreground, drafts, pending work, jobs and maintenance', async t => {
  let foreground: string | undefined, draft = false;
  t.mock.timers.enable({apis: ['Date', 'setInterval'], now: Date.now()});
  const {hub, add, summary} = await fixture(t, {foregroundKey: () => foreground, hasDraft: () => draft});
  const key = await add('idle');
  foreground = key;
  const session = await hub.createSession(key);
  const app = hub.application(key, session.id)!;
  const blocked = async (reason: RegExp) => {
    t.mock.timers.tick(75_000);
    assert.equal(summary(key).host, 'active');
    await assert.rejects(hub.closeWorkspace(key), error =>
      error instanceof WorkspaceHubError && error.code === 'WORKSPACE_BUSY' && reason.test(error.message));
  };
  await blocked(/foreground/);
  foreground = undefined;
  draft = true;
  await blocked(/draft/);
  assert.equal(hub.canRestart(), false);
  draft = false;
  assert.equal(hub.canRestart((k, id) => k === key && id === session.id), false);
  const ask = app.store.interactions.open({kind: 'question', sessionId: session.id, activityId: 'local',
    ownerId: 'logox', title: 'Question', questions: [{id: 'q', header: 'Pick', question: 'Ready?'}]});
  await blocked(/response/);
  app.store.interactions.cancel(ask.requestId, 'Cancelled');
  const active = t.mock.method(app, 'isBusy', () => true);
  await blocked(/tasks/);
  active.mock.restore();
  const harvesting = t.mock.method(app.anamnesis, 'running', () => 'recap');
  await blocked(/harvest/);
  harvesting.mock.restore();
  const saving = t.mock.method(hub.project(key)!.usage, 'isSaving', () => true);
  await blocked(/usage/);
  saving.mock.restore();
  const delivery = t.mock.method(app.shellJobs, 'undelivered', () => 1);
  await blocked(/notifications/);
  assert.equal(hub.canRestart(), false);
  delivery.mock.restore();
  await startBackgroundProcess(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], session.projectRoot,
    {sessionId: session.id, ownerId: 'logox'}, 25);
  await blocked(/jobs/);
  await hub.stopSession(key, session.id);
  assert.equal(hub.canRestart(), true);
  t.mock.timers.tick(59_999);
  assert.equal(summary(key).host, 'active');
  t.mock.timers.tick(1);
  await waitFor(() => summary(key).host, state => state === 'cold', {label: 'idle eviction'});
  assert.equal(hub.session(key, session.id), undefined);
});

test('activation evicts the least recently focused eligible host and releases its session', async t => {
  const {hub, add, summary} = await fixture(t);
  const a = await add('a'), b = await add('b'), c = await add('c');
  const first = await hub.createSession(a), second = await hub.createSession(b);
  await hub.openSession(a, first.id);
  await hub.createSession(c);
  assert.equal(summary(b).host, 'cold');
  assert.equal(hub.session(b, second.id), undefined);
  assert.equal(hub.project(b), undefined);
  assert.equal(summary(a).host, 'active');
  assert.deepEqual(hub.getSnapshot().issues, []);
  hub.setForeground(a, first.id);
  await hub.createSession(b);
  assert.equal(summary(c).host, 'cold');
});

test('LRU skips drafts, foreground, questions, working sessions and pending jobs', async t => {
  let draft = '';
  const {hub, add, summary} = await fixture(t, {hasDraft: key => key === draft});
  draft = await add('draft');
  await hub.createSession(draft);
  const open = async (name: string) => {
    const key = await add(name), {id} = await hub.createSession(key);
    return hub.application(key, id)!;
  };
  const front = await add('front');
  hub.setForeground(front, (await hub.createSession(front)).id);
  const wait = await open('waiting');
  wait.store.interactions.open({kind: 'question', sessionId: wait.sessionId, activityId: 'local',
    ownerId: 'logox', title: 'Question', questions: [{id: 'q', header: 'Pick', question: 'Ready?'}]});
  t.mock.method(await open('busy'), 'isBusy', () => true);
  t.mock.method((await open('running')).shellJobs, 'running', () => 1);
  t.mock.method((await open('undelivered')).shellJobs, 'undelivered', () => 1);
  const idle = await add('idle');
  await hub.createSession(idle);
  await open('another');
  assert.equal(summary(idle).host, 'cold');
  assert.equal(hub.getSnapshot().workspaces.filter(w => w.host === 'active').length, 7);
  assert.ok(hub.getSnapshot().issues.some(issue => issue.includes('limit of 2')));
});

test('soft capacity warns, opening reservations enforce the hard limit, and a closed slot can be reused', async t => {
  const {hub, add, summary} = await fixture(t);
  const keys: string[] = [];
  for (let i = 1; i <= 9; i++) keys.push(await add('project' + i));
  const pending = Promise.all(keys.slice(0, 8).map(key => hub.createSession(key)));
  assert.equal(summary(keys[0]!).host, 'opening');
  await assert.rejects(hub.createSession(keys[8]!), {code: 'HOST_LIMIT'});
  await pending;
  assert.ok(hub.getSnapshot().issues.some(issue => issue.includes('limit of 2')));
  assert.equal(hub.getSnapshot().workspaces.filter(w => w.host === 'active').length, 8);
  await hub.pinWorkspace(keys[8]!, true);
  assert.equal(hub.getSnapshot().workspaces[0]?.key, keys[8]);
  await hub.closeWorkspace(keys[0]!);
  await hub.createSession(keys[8]!);
  assert.equal(summary(keys[8]!).host, 'active');
});

test('failed cleanup still flushes usage and prevents a second host activation', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'logox-close-')));
  t.after(() => rm(home, {recursive: true, force: true, maxRetries: 10}));
  const hub = await createWorkspaceHub({resourceOptions: {home, boundary: home}, interactive: false});
  const {key} = await hub.addWorkspace(home);
  await hub.createSession(key);
  const host = hub.project(key)!;
  t.mock.method(host.permissions, 'flushStats', async () => {throw new Error('stats failure');});
  const flush = t.mock.method(host.usage, 'flush'), close = t.mock.method(host.registry, 'close');
  await assert.rejects(hub.closeWorkspace(key));
  assert.ok(flush.mock.callCount());
  assert.equal(close.mock.callCount(), 1);
  assert.equal(hub.getSnapshot().workspaces.find(w => w.key === key)?.host, 'failed');
  await assert.rejects(hub.createSession(key), {code: 'WORKSPACE_BUSY'});
  assert.equal(hub.project(key), host);
  await assert.rejects(hub.shutdown(), AggregateError);
});

test('explicit closeWorkspace retries and releases a workspace after a failed close', async t => {
  const {hub, add, summary} = await fixture(t);
  const key = await add('retry-close');
  await hub.createSession(key);
  const host = hub.project(key)!;
  let shouldFail = true;
  let attempts = 0;
  const original = host.permissions.flushStats.bind(host.permissions);
  t.mock.method(host.permissions, 'flushStats', async () => {
    attempts++;
    if (shouldFail) throw new Error('transient stats failure');
    return original();
  });
  await assert.rejects(hub.closeWorkspace(key));
  assert.equal(summary(key).host, 'failed');
  assert.equal(hub.project(key), host);
  await assert.rejects(hub.createSession(key), {code: 'WORKSPACE_BUSY'});

  const beforeRetry = attempts;
  shouldFail = false;
  await hub.closeWorkspace(key);
  assert.ok(attempts > beforeRetry);
  assert.equal(summary(key).host, 'cold');
  assert.equal(summary(key).error, undefined);
  assert.equal(hub.project(key), undefined);

  await hub.createSession(key);
  assert.equal(summary(key).host, 'active');
  assert.notEqual(hub.project(key), host);
});

test('opening a session in a workspace mid-LRU-close awaits close and cleanly re-activates', async t => {
  const {hub, add, summary} = await fixture(t);
  const a = await add('victim'), b = await add('second'), c = await add('third');
  await hub.createSession(a);
  await hub.createSession(b);
  const hostA = hub.project(a)!;
  let releaseClose!: () => void;
  const gate = new Promise<void>(resolve => {releaseClose = resolve;});
  let markStarted!: () => void;
  const closeStarted = new Promise<void>(resolve => {markStarted = resolve;});
  const originalFlush = hostA.usage.flush.bind(hostA.usage);
  t.mock.method(hostA.usage, 'flush', async () => {
    markStarted();
    await gate;
    return originalFlush();
  });

  const openingC = hub.createSession(c);
  await closeStarted;
  assert.equal(summary(a).host, 'closing');

  const reopenA = hub.createSession(a);
  releaseClose();
  const [sessionC, sessionA] = await Promise.all([openingC, reopenA]);
  assert.equal(sessionC.workspaceKey, c);
  assert.equal(sessionA.workspaceKey, a);
  assert.equal(summary(a).host, 'active');
  assert.equal(summary(c).host, 'active');
  assert.notEqual(hub.project(a), hostA);
});
