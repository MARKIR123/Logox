import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PassThrough} from 'node:stream';
import {act, Profiler, useState} from 'react';
import {z} from 'zod';
import {formatSessionOpenError} from '../src/app/session-browser.js';
import {SessionManager} from '../src/store/sessions.js';
import {Journal} from '../src/store/journal.js';
import {ProjectHost} from '../src/project-host.js';
import {createTerminalApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {SessionPicker, sessionList} from '../src/tui/panels/session-picker.js';
import {sessionLayout} from '../src/tui/panels/session-picker-layout.js';
import {planSplitPane} from '../src/tui/components/split-pane.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {palette} from '../src/tui/appearance/theme.js';
import {setTerminalTitle} from '../src/tui/terminal/title.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {projectDataDir} from '../src/config/project-data.js';
import {loadTerminalExtensions} from '../src/terminal-extensions.js';
import {runTerminal} from '../src/terminal-launch.js';
import {emptyDraft} from '../src/tui/input/editor.js';
import {ApplicationStage, SessionViews, withBuildReload} from '../src/tui/application.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {perf} from '../src/runtime/perf.js';
import {touchImages} from '../src/tui/terminal/image-source.js';
import {useClassicStyle, finalizingProvider} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
type Application = Awaited<ReturnType<typeof createTerminalApplication>>;
async function fixture(requestReload = false) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-terminal-')));
  await useClassicStyle(cwd);
  const config = await loadConfig(cwd, {permissions: {mode: requestReload ? 'creative' : 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  let resolve!: () => void;
  const promise = new Promise<void>(done => {resolve = done;});
  const gate = {promise, resolve};
  let calls = 0;
  const receipts: string[] = [];
  const provider = finalizingProvider({async respond(request) {
    calls++;
    if (requestReload && calls <= 2) {
      if (calls === 2) receipts.push(request.messages.findLast(m => m.role === 'tool')!.text);
      return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'reload-' + calls, name: 'Reload', arguments: '{}'}]}};
    }
    if (requestReload && calls === 3) receipts.push(request.messages.findLast(m => m.role === 'tool')!.text);
    if (calls === (requestReload ? 3 : 1)) await gate.promise;
    return {stop: 'complete', message: {role: 'assistant', text: 'Done'}};
  }});
  const app = await createTerminalApplication({cwd, config, provider, sessionId: 'first', resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  return {app, cwd, gate, receipts, calls: () => calls, async cleanup() {gate.resolve(); await app.close(); await rm(cwd, {recursive: true, force: true});}};
}
function picker(app: Application) {
  const state = app.surfaces.getSnapshot();
  assert.ok(state?.kind === 'picker');
  return state;
}
function item(app: Application, id: string) {
  const found = picker(app).items.find(entry => JSON.parse(entry.id)[0] === id);
  assert.ok(found);
  return found;
}

test('terminal extensions use installed files only, isolate failures and detect plugin-only updates on reload', async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const home = join(f.cwd, 'user');
  const local = join(f.cwd, '.logox', 'terminal-extensions');
  const installed = join(home, '.logox', 'terminal-extensions');
  await mkdir(local, {recursive: true});
  await writeFile(join(local, 'project.mjs'), 'throw Error("project")');
  const notice = t.mock.method(f.app.activeSession(), 'systemNotice', () => {});
  const empty = await loadTerminalExtensions(f.app, home, f.cwd, {});
  assert.deepEqual(empty.application.commandContext().terminalCommands?.map(c => c.name), ['plugins']);
  const before = empty.version();
  assert.equal(notice.mock.callCount(), 0);
  await mkdir(installed, {recursive: true});
  await writeFile(join(installed, 'broken.mjs'), 'throw Error("private details")');
  await writeFile(join(installed, 'ignored.tmp'), 'throw Error("not installed")');
  const file = join(installed, 'example.mjs');
  await writeFile(file, 'export async function activate({env}) {let v; return {restore: async state => {v=state}, snapshot: () => [env.TEST, v]}}');
  const loaded = await loadTerminalExtensions(f.app, home, f.cwd, {TEST: 'ok'}, {'example.mjs': 42, 'other.mjs': 1});
  assert.equal(notice.mock.callCount(), 1);
  assert.match(notice.mock.calls[0]!.arguments[0]!, /broken.mjs/);
  assert.doesNotMatch(notice.mock.calls[0]!.arguments[0]!, /private details/);
  assert.deepEqual(loaded.snapshot(), {'example.mjs': ['ok', 42]});
  assert.notEqual(empty.version(), before);
  const current = loaded.version();
  assert.equal(current, empty.version());
  await writeFile(file, 'export async function activate() {}');
  assert.notEqual(loaded.version(), current);
});

test('plugin registration is atomic, protects built-ins and closes every cleanup once', async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const installed = join(f.cwd, '.logox', 'terminal-extensions');
  await mkdir(installed, {recursive: true});
  const notices: string[] = [];
  t.mock.method(f.app.activeSession(), 'systemNotice', (message: string) => {notices.push(message);});
  await writeFile(join(installed, 'a.mjs'), `
    export function activate(api) {
      if (api.submit || api.close || api.session().permissions || api.session().ensemble) throw Error();
      api.registerCommand('echo', {description: 'Echo text', handler: (args, session) => session.notice('echo ' + args)});
      api.onDispose(() => {throw Error('private')});
      api.onDispose(() => api.session().notice('disposed'));
      return {snapshot: () => 'x'.repeat(17000)};
    }`);
  for (const name of ['reload', 'cost', 'commands', 'plugins', 'echo']) {
    await writeFile(join(installed, 'bad-' + name + '.mjs'), `
      export function activate(api) {
        const cmd = {description: 'test', handler() {}};
        api.onDispose(() => api.session().notice('rolled back'));
        api.registerCommand('leak-${name}', cmd);
        api.registerCommand('${name}', cmd);
      }`);
  }
  const {application: app, snapshot} = await loadTerminalExtensions(f.app, f.cwd, f.cwd, {});
  assert.deepEqual(app.commandContext().terminalCommands?.map(c => c.name), ['plugins', 'echo']);
  assert.equal(notices.filter(n => n === 'rolled back').length, 5);
  await app.submit('/plugins');
  assert.match(notices.at(-1)!, /a.mjs · active · \/echo/);
  assert.match(notices.at(-1)!, /Command \/cost is already registered/);
  await app.submit(' /ECHO  one two ');
  assert.equal(notices.at(-1), 'echo one two');
  await assert.rejects(app.submit('/echo hidden', 'logox', {mode: 'steer', activityId: 'invalid'}), /Enter/);
  assert.deepEqual(snapshot(), {});
  assert.equal(f.calls(), 0);
  await Promise.all([app.close(), app.close()]);
  assert.equal(notices.filter(n => n === 'disposed').length, 1);
  assert.ok(!notices.some(n => n.includes('private')));
});

test('a build reload waits for clean exit, restores the exact session and never relaunches a failed child', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-reload-')));
  const child = new URL('./terminal-reload-child.js', import.meta.url);
  try {
    assert.equal(await runTerminal(child, [cwd], 'logox'), 0);
    assert.equal(await runTerminal(child, [cwd, 'fail'], 'logox'), 3);
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('resource reload stays local, incomplete builds and busy sessions cannot activate a new build', async () => {
  const f = await fixture();
  let version = 'v1', replacements = 0;
  const app = withBuildReload(f.app, () => version, () => replacements++);
  try {
    await app.submit('/reload');
    app.surfaces.cancel();
    assert.equal(replacements, 0);
    version = '';
    await assert.rejects(app.submit('/reload'), /incomplete/);
    version = 'v2';
    await app.submit('Hold');
    await waitFor(f.calls, count => count === 1);
    await assert.rejects(app.submit('/reload'), /New build pending/);
    const first = app.activeSession();
    await app.submit('/new');
    await assert.rejects(app.submit('/reload'), /New build pending/);
    f.gate.resolve();
    await waitFor(app.backgroundBusy, busy => !busy);
    const ticket = first.store.interactions.open({kind: 'permission', sessionId: 'first', activityId: 'a', ownerId: 'logox', title: 'Check', tool: 'Write', arguments: {}, reason: 'Review'});
    first.store.flush();
    await assert.rejects(app.submit('/reload'), /New build pending/);
    first.store.interactions.cancel(ticket.requestId);
    first.store.flush();
    assert.equal(replacements, 0);
    await app.submit('/reload');
    assert.equal(replacements, 1);
    await assert.rejects(app.submit('/reload'), /in progress/);
  } finally {await f.cleanup();}
});

test('a Director reload is one-shot and bound to the requesting task, session and verified build', async t => {
  for (const scenario of ['success', 'plugin only', 'incomplete', 'rebuilt', 'switch', 'approval', 'cancel', 'job'] as const) {
    await t.test(scenario, async t => {
      const f = await fixture(true);
      t.after(f.cleanup);
      let build = 'v1', plugins = 'a', replacements = 0;
      const app = withBuildReload(f.app, () => build && build + plugins, () => replacements++, () => build);
      const active = app.activeSession(), notice = t.mock.method(active, 'systemNotice');
      if (scenario === 'plugin only') plugins = 'b';
      else build = scenario === 'incomplete' ? '' : 'v2';
      await app.submit('Reload after verification');
      await waitFor(f.calls, count => count === 3);
      const task = active.ensemble.getActiveTask('logox')!;
      assert.equal(replacements, 0);
      if (scenario === 'plugin only' || scenario === 'incomplete') {
        assert.match(f.receipts[0]!, scenario === 'plugin only' ? /no new Logox build/ : /Build incomplete/);
        build = 'v3';
      } else {
        assert.match(f.receipts[0]!, /Reload scheduled/);
        assert.match(f.receipts[1]!, /already scheduled/);
      }
      if (scenario === 'rebuilt') build = 'v3';
      if (scenario === 'switch') await app.submit('/new');
      if (scenario === 'cancel') active.cancel(task.activityId);
      if (scenario === 'job') t.mock.method(active.shellJobs, 'running', () => 1);
      const approval = scenario === 'approval' ? active.store.interactions.open({kind: 'permission', sessionId: 'first', activityId: 'other',
        ownerId: 'techne', title: 'Check', tool: 'Write', arguments: {}, reason: 'Review'}) : undefined;
      f.gate.resolve();
      await task.done;
      if (approval) active.store.interactions.cancel(approval.requestId);
      assert.equal(replacements, scenario === 'success' ? 1 : 0);
      if (scenario === 'success') await assert.rejects(app.submit('/reload'), /in progress/);
      else if (scenario !== 'plugin only' && scenario !== 'incomplete') {
        assert.equal(notice.mock.calls.filter(call => call.arguments[0]?.startsWith('Reload skipped.')).length, 1);
        if (scenario === 'job' || scenario === 'approval') {
          const reason = notice.mock.calls.find(call => call.arguments[0]?.startsWith('Reload skipped.'))!.arguments[0]!;
          assert.match(reason, scenario === 'job' ? /background jobs or notifications pending/ : /waiting for a response/);
          assert.doesNotMatch(reason, /unsent draft/);
        }
        if (scenario === 'approval') {
          await app.submit('Next task');
          await waitFor(active.isBusy, busy => !busy);
          assert.equal(replacements, 0, 'a skipped restart must not be retried');
        }
      }
    });
  }
});

test('typing even a literal /reload draft while the Director is finishing prevents a scheduled restart', async () => {
  const f = await fixture(true);
  let version = 'v1', replacements = 0;
  const app = withBuildReload(f.app, () => version, () => replacements++);
  const input = new Input(), output = new TerminalScreen(); output.columns = 112; output.rows = 25;
  let instance: ReturnType<typeof renderTerminal> | undefined;
  try {
    version = 'v2';
    await app.submit('Verify the build');
    await waitFor(f.calls, count => count === 3);
    const task = app.ensemble.getActiveTask('logox')!;
    await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
    await instance!.waitUntilRenderFlush();
    await act(async () => {input.write('/reload'); f.gate.resolve(); await task.done;});
    await instance!.waitUntilRenderFlush();
    assert.equal(replacements, 0);
    assert.ok(output.lines.some(s => s.includes('/reload')));
    assert.ok(app.store.getSnapshot().messages.some(m => m.text.includes('Reload skipped.') && m.text.includes('unsent draft') && !m.text.includes('approvals')));
  } finally {
    if (instance) {await act(async () => {instance!.unmount();}); await instance.waitUntilExit();}
    input.destroy(); output.destroy(); await f.cleanup();
  }
});

test('terminal keeps a live writer in the background, isolates grants and blocks shared changes', async t => {
  const f = await fixture(), {app} = f;
  try {
    const a = app.activeSession();
    const inspect = t.mock.method(app.journal, 'inspect');
    const rule = await app.permissions.add({scope: 'session', decision: 'allow', tool: 'Read', pattern: 'notes.txt'}, a.sessionId);
    await app.submit('Wait in the first session');
    await waitFor(f.calls, calls => calls === 1);
    await app.submit('/new');
    const b = app.activeSession();
    assert.notEqual(b, a);
    assert.equal(app.isSessionPersistent(), false);
    assert.equal(app.backgroundBusy(), true);
    assert.equal(app.permissions.snapshot(b.sessionId).some(r => r.id === rule.id), false);
    await assert.rejects(app.sessions.acquire(a.sessionId), /in use/);
    await assert.rejects(app.submit('/undo'), /all sessions/);
    await assert.rejects(app.submit('/rewind'), /all sessions/);
    await assert.rejects(app.permissions.setMode('creative'), /affects all sessions/);
    await assert.rejects(app.submit('/resume missing-id'), /No session/);
    assert.equal(app.activeSession(), b);
    const ticket = a.store.interactions.open({kind: 'permission', sessionId: 'first', activityId: 'a', ownerId: 'logox', title: 'Check', tool: 'Write', arguments: {path: 'a.ts'}, reason: 'Review'});
    a.store.flush();
    assert.equal(app.getBackgroundWaiting(), 1);
    await app.submit('/resume');
    assert.equal(item(app, 'first').description, 'Needs approval');
    const beforeCancel = picker(app);
    const browse = t.mock.method(app.sessions, 'browse');
    const text = a.store.message('first', 'logox', 'assistant', 'Stream');
    for (let i = 0; i < 30; i++) {a.store.appendMessage(text, '.'); a.store.flush();}
    await Promise.resolve();
    assert.equal(picker(app), beforeCancel);
    a.store.interactions.cancel(ticket.requestId, 'Done');
    a.store.flush();
    assert.equal(app.getBackgroundWaiting(), 0);
    await Promise.resolve();
    assert.equal(picker(app).id, beforeCancel.id);
    assert.deepEqual(picker(app).items.map(entry => entry.id), beforeCancel.items.map(entry => entry.id));
    assert.equal(browse.mock.callCount(), 0);
    const running = item(app, 'first');
    assert.equal(running.description, 'Running');
    assert.ok(!running.deletable && !running.editable);
    const before = inspect.mock.callCount();
    await app.surfaces.choose(picker(app).id, running.id);
    assert.equal(inspect.mock.callCount(), before);
    assert.equal(app.activeSession(), a);
    assert.ok(app.permissions.snapshot('first').some(r => r.id === rule.id));
    await app.submit('/resume');
    assert.match(item(app, b.sessionId).label, /Temporary/);
    await app.submit('/resume ' + b.sessionId);
    assert.equal(app.activeSession(), b);
    await assert.rejects(a.submit('/new'), /view changed/);
    assert.equal(app.activeSession(), b);
    await app.submit('Work while the first is blocked');
    await waitFor(f.calls, calls => calls === 2);
    await waitFor(b.isBusy, busy => !busy);
    assert.equal(a.isBusy(), true);
    await app.submit('/resume');
    assert.equal(item(app, 'first').session?.state, 'running');
    f.gate.resolve();
    await waitFor(a.isBusy, busy => !busy);
    assert.equal(a.store.getSnapshot().activities[0]?.status, 'completed');
    assert.equal(b.store.getSnapshot().activities[0]?.status, 'completed');
    await waitFor(() => item(app, 'first').editable, editable => editable === true, {label: 'completed session becomes closable in place'});
    await app.surfaces.editItem(picker(app).id, item(app, 'first').id);
    assert.equal(picker(app).title, 'Close Session');
    await app.surfaces.choose(picker(app).id, 'close');
    assert.ok(item(app, 'first').deletable);
    assert.ok(!app.permissions.snapshot('first').some(r => r.id === rule.id));
    await app.submit('/resume first');
    assert.notEqual(app.activeSession(), a);
    assert.equal(f.calls(), 2);
    await app.close();
    for (const id of ['first', b.sessionId]) await (await app.sessions.acquire(id)).release();
  } finally {await f.cleanup();}
});

test('sessions use one identity across fixed scopes, filter by ID and title, and exclude the new action from counts', () => {
  const items = [
    {id: 'a', label: '工具优化', detail: 'a-123', session: {state: 'approval'}},
    {id: 'b', label: '工具升级', detail: 'b-345', session: {state: 'open'}},
    {id: 'c', label: 'Last week', detail: 'c-789', session: {state: 'history'}},
    {id: 'new', label: 'New session', session: {state: 'new'}},
  ] as const;
  assert.deepEqual(sessionList(items, 'All', '').counts, {All: 3, Running: 1, Waiting: 1, Pinned: 0});
  assert.deepEqual(sessionList(items, 'Running', '工具 A-1').matches, [items[0]]);
  assert.equal(sessionList(items, 'Waiting', '').matches[0], items[0]);
  assert.equal(sessionList(items, 'All', 'last').matches[0], items[2]);
  assert.equal(sessionList(items, 'Waiting', 'unknown').matches.length, 0);
  assert.equal(sessionList(items, 'All', 'unknown').matches.length, 0);
});

class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

test('session groups use local dates and pinned rows never duplicate in their calendar group', () => {
  const now = new Date(2026, 11, 17, 12).getTime();
  const items = [0, 1, 3, 10, 2].map((days, i) => ({id: String(i), label: String(i),
    session: {state: 'history' as const, pinned: i === 4, updated: now - days * 86400000}}));
  const {matches, counts, headers} = sessionList(items, 'All', '', now);
  assert.deepEqual(matches.map(row => row.id), ['4', '0', '1', '2', '3']);
  assert.equal(counts.Pinned, 1);
  assert.deepEqual([...headers.values()].map(row => row.label), ['PINNED', 'TODAY', 'YESTERDAY', 'THIS WEEK', 'EARLIER']);
  assert.deepEqual(sessionList(items, 'Pinned', '').matches, [items[4]]);
});

test('pin and rename survive a live state change and reopening the picker without switching sessions', async () => {
  const f = await fixture(), {app} = f;
  try {
    f.gate.resolve();
    await app.submit('First task');
    await waitFor(() => app.activeSession().isBusy(), busy => !busy);
    await app.submit('/resume');
    const id = picker(app).id, row = item(app, 'first');
    await app.surfaces.updateSession(id, row.id, {pin: true});
    await app.surfaces.updateSession(id, row.id, {title: 'New title'});
    const file = join(projectDataDir(f.cwd, f.cwd), 'state', 'session-pins.json');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {version: 1, ids: ['first']});
    const request = app.store.interactions.open({kind: 'permission', sessionId: 'first', activityId: 'a', ownerId: 'logox',
      title: 'Check', tool: 'Read', arguments: {}, reason: 'Review'});
    app.store.flush();
    await waitFor(() => item(app, 'first').session?.state, status => status === 'approval');
    assert.equal(picker(app).id, id);
    assert.equal(item(app, 'first').session?.pinned, true);
    assert.equal(item(app, 'first').label, 'New title');
    app.store.interactions.cancel(request.requestId, 'Done');
    app.surfaces.cancel();
    await app.submit('/resume');
    assert.equal(item(app, 'first').session?.pinned, true);
    assert.equal(item(app, 'first').label, 'New title');
    await app.surfaces.updateSession(picker(app).id, row.id, {pin: true});
    assert.equal(item(app, 'first').session?.pinned, false);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).ids, []);
    assert.equal(app.sessionId, 'first');
  } finally {await f.cleanup();}
});

const browser = {current: 'main', selected: 'main', loading: false, workspaces: [
  {key: 'main', name: 'Logox', state: 'registered', host: 'active', running: 2, waiting: 1, pinned: false},
  {key: 'gone', name: 'Lost', state: 'missing', host: 'cold', running: 0, waiting: 0, pinned: false},
  {key: 'old', name: 'History only · old', state: 'history-only', host: 'cold', running: 0, waiting: 0, pinned: false},
]} as const;

async function renderSessions(width: number, height: number, motion = false, rename = false) {
  const input = new Input(), output = new TerminalScreen();
  output.columns = width; output.rows = height;
  const events: string[] = [];
  const handlers = new Set<(event: SgrMouseEvent) => void>();
  const items = [
    {id: 'a', label: 'Alpha', detail: 'one', editable: true, session: {state: 'approval', running: true, created: 1}},
    {id: 'b', label: 'Beta', detail: 'two', deletable: true, session: {state: 'history'}},
    {id: 'c', label: 'Gamma', detail: 'three', session: {state: 'open', pinned: true}},
    {id: 'new', label: 'New', session: {state: 'new'}},
  ] as const;
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(<MouseHost color={palette.accent} subscribe={handler => {handlers.add(handler); return () => handlers.delete(handler);}}>
      <SessionPicker title="Sessions" width={width} height={height} items={items} browser={browser}
        {...(rename ? {onRename: (id: string, title: string) => events.push(id + ' ' + title)} : {})}
        onManageWorkspace={action => events.push(JSON.stringify(action))}
        onStop={id => events.push('stop ' + id)} onPinWorkspace={() => events.push('pin workspace')}
        onAddWorkspace={path => events.push('add ' + path)} current="a" motion={motion}
        onSelect={id => events.push('open ' + id)} onTogglePin={id => events.push('pin ' + id)} onCancel={() => events.push('close')}
        onEdit={id => events.push('edit ' + id)} onDelete={id => events.push('delete ' + id)}/>
    </MouseHost>, {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
  });
  await instance.waitUntilRenderFlush();
  const frame = () => output.lines.join('\n');
  const key = async (text: string) => {await act(async () => {input.write(text);}); await instance.waitUntilRenderFlush();};
  const mouse = async (action: SgrMouseEvent['action'], label: string, offset = 0) => {
    const y = output.lines.findIndex(row => row.includes(label));
    assert.ok(y >= 0, label + '\n' + frame());
    const x = output.lines[y]!.indexOf(label) + offset;
    await act(async () => {for (const handler of handlers) handler({x, y, action, button: 0});});
    await instance.waitUntilRenderFlush();
  };
  const dispose = async () => {
    await act(async () => {instance.unmount();}); await instance.waitUntilExit();
    input.destroy(); output.destroy();
  };
  return {events, frame, key, mouse, dispose, output, instance};
}

for (const width of [37, 38, 49, 50, 89, 90, 120]) for (const height of [12, 20]) {
  test('session picker at ' + width + 'x' + height, async () => {
    const ui = await renderSessions(width, height);
    try {
      const compact = width < 50 || height < 14, split = !compact && width >= 90;
      if (width < 38) {
        assert.match(ui.frame(), /● Alpha/);
        assert.doesNotMatch(ui.frame(), /PINNED|Type to filter|All▾/);
        await ui.key('\t');
      }
      assert.match(ui.frame(), /WORKSPACES/);
      assert.match(ui.frame(), /❯ ● Logox\s+2▶ 1!/);
      assert.match(ui.frame(), /Lost\s+Missing/);
      assert.match(ui.frame(), /History only · old/);
      assert.match(ui.frame(), /\+ Add workspace…/);
      if (width < 38) return;
      if (!split) await ui.key('\x1b[C');
      const screen = ui.frame();
      assert.equal(screen.match(/❯/g)?.length, 1, screen);
      assert.ok(ui.output.lines.every(row => displayWidth(row) <= width), screen);
      assert.match(screen, /×/);
      assert.match(screen, /\/ Type to filter…/);
      assert.match(screen, /\+ New session in Logox/);
      assert.match(screen, /★ Gamma/);
      if (split) assert.match(screen, /WORKSPACES\s+│\s+SESSIONS · Logox/);
      else assert.match(screen, /‹ Logox/);
      if (compact) {
        assert.match(screen, /All▾ 3/);
        assert.doesNotMatch(screen, /ID one/);
      } else {
        assert.match(screen, /All 3 \| Running 1 \| Waiting 1 \| Pinned 1/);
        assert.match(screen, /PINNED · 1/);
        assert.match(screen, /Approval · Current · ID one/);
      }
    } finally {await ui.dispose();}
  });
}

test('D-pad enters the filtered list, uses single-key row actions and backs out one pane at a time', async () => {
  const ui = await renderSessions(120, 20);
  try {
    await ui.key('s');
    await ui.key('\r');
    assert.match(ui.frame(), /Ctrl\+X Stop/);
    await ui.key('\x18');
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    assert.equal(ui.frame().match(/❯/g)?.length, 1);
    assert.match(ui.frame(), /Pin to top · s/);
    await ui.key('s');
    await ui.key('e');
    await ui.key('\x1b[A');
    assert.match(ui.frame(), /❯ ★ Gamma/);
    assert.match(ui.frame(), /Unpin · s/);
    assert.doesNotMatch(ui.frame(), /╭/);
    await ui.key('s');
    await ui.key('\x1b[D');
    await ui.key('\x1b[A');
    await ui.key('\x1b[C');
    await ui.key('\x1b[B');
    await ui.key('\x1b[B');
    assert.match(ui.frame(), /❯ ☆ Beta/);
    assert.doesNotMatch(ui.frame(), /Ctrl\+X Stop/);
    await ui.key('\x18');
    await ui.key('d');
    await ui.key('\r');
    assert.deepEqual(ui.events, ['pin workspace', 'stop a', 'pin a', 'edit a', 'pin c', 'delete b', 'open b']);
    await ui.key('\x1b[27u');
    assert.equal(ui.events.at(-1), 'close');
  } finally {await ui.dispose();}

  // Single-column drill-down still uses Esc to return to Workspaces before closing.
  const narrow = await renderSessions(72, 20);
  try {
    await narrow.key('\r');
    assert.match(narrow.frame(), /❯ ☆ Alpha/);
    await narrow.key('\x1b[27u');
    assert.match(narrow.frame(), /❯ ● Logox/);
    assert.equal(narrow.events.length, 0);
    await narrow.key('\x1b[27u');
    assert.equal(narrow.events.at(-1), 'close');
  } finally {await narrow.dispose();}
});

test('rename, cancel and save work from the session footer without opening a row', async () => {
  const ui = await renderSessions(120, 20, false, true);
  try {
    await ui.key('\r');
    await ui.mouse('press', 'e Rename');
    await ui.key('Discard');
    await ui.mouse('press', 'Esc Cancel');
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    await ui.mouse('press', 'e Rename');
    await ui.key('New name');
    await ui.mouse('press', 'Enter Save');
    assert.deepEqual(ui.events, ['a New name']);
  } finally {await ui.dispose();}
});

test('mouse clicks target the exact star, title, scope, new row and close control', async () => {
  const ui = await renderSessions(90, 20);
  try {
    await ui.mouse('move', 'Alpha', -2);
    assert.match(ui.frame(), /╭─+/);
    assert.match(ui.frame(), /│ Pin to top · s │/);
    assert.equal(ui.output.lines.findIndex(s => s.includes('╰')), ui.output.lines.findIndex(s => s.includes('Alpha')) - 1);
    await ui.mouse('move', 'Alpha');
    assert.doesNotMatch(ui.frame(), /╭/);
    await ui.mouse('press', '☆');
    assert.doesNotMatch(ui.frame(), /╭/);
    await ui.mouse('press', '★');
    await ui.mouse('press', 'Beta');
    await ui.mouse('press', 'Waiting 1');
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    assert.doesNotMatch(ui.frame(), /Beta/);
    await ui.mouse('press', '+ New session');
    await ui.mouse('press', '×');
    assert.deepEqual(ui.events, ['pin a', 'pin c', 'open b', 'open new', 'close']);
  } finally {await ui.dispose();}
});

test('mouse move across split divider and empty-space clicks switch pane focus cleanly', async () => {
  const ui = await renderSessions(120, 20);
  try {
    assert.match(ui.frame(), /❯ ● Logox/);
    assert.doesNotMatch(ui.frame(), /❯ ☆ Alpha/);
    // Hovering into the right pane wakes it up so sessions are never stuck dimmed.
    await ui.mouse('move', 'Beta');
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    assert.doesNotMatch(ui.frame(), /❯ ● Logox/);
    assert.equal(ui.frame().match(/❯/g)?.length, 1);
    // Moving back across the divider restores left-pane focus.
    await ui.mouse('move', 'Lost');
    assert.match(ui.frame(), /❯ ● Logox/);
    assert.doesNotMatch(ui.frame(), /❯ ☆ Alpha/);
    // Clicking empty space in the right or left split body focuses that pane.
    await ui.mouse('press', '│', 4);
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    await ui.mouse('press', '│', -4);
    assert.match(ui.frame(), /❯ ● Logox/);
    // Keyboard navigation still wins cleanly.
    await ui.key('\x1b[C');
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    await ui.key('\x1b[D');
    assert.match(ui.frame(), /❯ ● Logox/);
  } finally {await ui.dispose();}
});

test('clicking a session row focuses the right pane and selects it even when onSelect keeps the picker open with an error', async () => {
  const input = new Input(), output = new TerminalScreen();
  output.columns = 120; output.rows = 20;
  const handlers = new Set<(event: SgrMouseEvent) => void>();
  const items = [
    {id: 'a', label: 'Alpha', detail: 'one', session: {state: 'open'}},
    {id: 'b', label: 'Beta', detail: 'two', session: {state: 'history'}},
    {id: 'new', label: 'New', session: {state: 'new'}},
  ] as const;
  function Harness() {
    const [error, setError] = useState('');
    return <SessionPicker title="Sessions" width={120} height={20} items={items} browser={browser} current="a" motion={false} error={error}
      onSelect={() => setError('Cannot open session: incompatible data format (unrecognized key "progress").')}
      onTogglePin={() => {}} onCancel={() => {}}/>;
  }
  let instance!: ReturnType<typeof renderTerminal>;
  try {
    await act(async () => {
      instance = renderTerminal(<MouseHost color={palette.accent} subscribe={handler => {handlers.add(handler); return () => handlers.delete(handler);}}>
        <Harness/>
      </MouseHost>, {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
    });
    await instance.waitUntilRenderFlush();
    assert.match(output.lines.join('\n'), /❯ ● Logox/);
    const y = output.lines.findIndex(row => row.includes('Beta'));
    assert.ok(y >= 0, output.lines.join('\n'));
    const x = output.lines[y]!.indexOf('Beta');
    await act(async () => {for (const handler of handlers) handler({x, y, action: 'press', button: 0});});
    await instance.waitUntilRenderFlush();
    const screen = output.lines.join('\n');
    assert.match(screen, /❯ ☆ Beta/);
    assert.doesNotMatch(screen, /❯ ● Logox/);
    assert.equal(screen.match(/❯/g)?.length, 1);
    assert.match(screen, /Cannot open session: incompatible data format \(unrecognized key "progress"\)\./);
  } finally {
    await act(async () => {instance.unmount();}); await instance.waitUntilExit();
    input.destroy(); output.destroy();
  }
});

test('opening a session with incompatible schema data reports a concise human-readable error instead of raw Zod JSON', async () => {
  const f = await fixture(), {app} = f;
  try {
    f.gate.resolve();
    await app.submit('Legacy session');
    await waitFor(() => app.activeSession().isBusy(), busy => !busy);
    const tasksFile = app.journal.path('first', '$session') + '.tasks.json';
    const saved = JSON.parse(await readFile(tasksFile, 'utf8')) as Array<Record<string, unknown>>;
    saved[0] = {...saved[0], progress: {phase: 'legacy'}};
    await writeFile(tasksFile, JSON.stringify(saved));
    await app.submit('/new');
    await app.submit('/resume');
    await app.surfaces.editItem(picker(app).id, item(app, 'first').id);
    await app.surfaces.choose(picker(app).id, 'close');
    await app.surfaces.choose(picker(app).id, item(app, 'first').id);
    const failed = picker(app);
    assert.equal(failed.error, 'Cannot open session: incompatible data format (unrecognized key "progress").');
    assert.doesNotMatch(failed.error, /"code":|unrecognized_keys|\n/);
    await assert.rejects(app.submit('/resume first'), /Cannot open session: incompatible data format \(unrecognized key "progress"\)\./);
    // Other Zod issues and plain errors stay single-line and readable.
    let typeError: unknown;
    try {z.strictObject({version: z.literal(1)}).parse({version: 'bad'});} catch (err) {typeError = err;}
    const formatted = formatSessionOpenError(typeError);
    assert.match(formatted, /^Cannot open session: incompatible data format \(.+\)\.$/);
    assert.doesNotMatch(formatted, /\n|\[|\{/);
    assert.equal(formatSessionOpenError(new Error('Line one\nLine two')), 'Line one Line two');
  } finally {await f.cleanup();}
});

test('only slash or clicking search accepts text, and Enter or Down focuses results without opening', async () => {
  const ui = await renderSessions(120, 20);
  try {
    await ui.key('x');
    assert.match(ui.frame(), /\/ Type to filter/);
    await ui.key('\r');
    await ui.key('\x1b[B');
    assert.match(ui.frame(), /❯ ☆ Beta/);
    for (const key of ['/', ...'dockersed中文']) await ui.key(key);
    assert.match(ui.frame(), /\/ dockersed中文/);
    assert.deepEqual(ui.events, []);
    await ui.key('\x1b[27u');
    await ui.mouse('press', 'Type to filter');
    await ui.key('beta');
    await ui.key('\r');
    assert.match(ui.frame(), /❯ ☆ Beta/);
    assert.deepEqual(ui.events, []);
    await ui.key('d');
    await ui.key('/');
    await ui.key('\x1b[B');
    await ui.key('\r');
    assert.deepEqual(ui.events, ['delete b', 'open b']);
  } finally {await ui.dispose();}
});

test('disabled session cards explain why opening is unavailable', () => {
  const list = sessionList([{id: 'locked', label: 'Waiting', disabled: true, disabledReason: 'Session closing…',
    session: {state: 'history', workspaceName: 'Logox'}}], 'All', '');
  const layout = sessionLayout({panes: planSplitPane({columns: 120, rows: 20, mode: 'dual', focus: 'right'}),
    top: 0, height: 16, padding: 2, scope: 'All', list, index: 0, current: undefined, accent: palette.accent, pointer: null,
    rightLevel: 1, searchLabel: '/ ', empty: '', canPin: true, browser, columns: 120});
  const text = layout.rows.map(line => line.map(part => part.text).join('')).join('\n');
  assert.match(text, /Logox · Unavailable: Session closing…/);
  assert.ok(!layout.hits.some(hit => hit.kind === 'pin'));
});

test('workspace footer and keyboard share rename, hide confirmation and close actions', async () => {
  const ui = await renderSessions(120, 20);
  try {
    await ui.key('e');
    await ui.key('sde中文');
    assert.match(ui.frame(), /❯ ● sde中文/);
    await ui.mouse('press', 'Enter Save');
    await ui.key('d');
    assert.match(ui.frame(), /Hide workspace "Logox"\? Session files stay on disk/);
    await ui.key('\x1b[27u');
    await ui.mouse('press', 'd Hide');
    await ui.mouse('press', 'Enter/y Confirm');
    await ui.key('\x05');
    assert.deepEqual(ui.events, ['{"rename":"sde中文"}', '{"hide":true}', '{"close":true}']);
  } finally {await ui.dispose();}
});

test('keyboard scrolling clears mouse hints and slash search accepts shortcut letters literally', async () => {
  const ui = await renderSessions(120, 20);
  try {
    await ui.mouse('move', '★');
    assert.match(ui.frame(), /│ Unpin · s │/);
    await ui.key('/');
    await ui.key('s');
    await ui.key('e');
    await ui.key('d');
    assert.match(ui.frame(), /\/ sed/);
    assert.match(ui.frame(), /No matches/);
    await ui.key('\x15');
    await ui.key('\x1b[A');
    assert.doesNotMatch(ui.frame(), /╭/);
    assert.deepEqual(ui.events, []);
  } finally {await ui.dispose();}
});

test('session cards share emphasis across both lines and reserve only inter-card gaps', () => {
  const now = new Date(2026, 11, 17, 12).getTime();
  const uuid = 'aBcDeF01-2345-4678-90ab-0123456789ab';
  const items = [
    {id: 'new', label: 'New', session: {state: 'new'}},
    {id: 'a', label: 'Alpha', detail: uuid, session: {state: 'history', updated: now}},
    {id: 'b', label: 'Beta', detail: 'custom-session', session: {state: 'approval', updated: now}},
    {id: 'c', label: 'Gamma', detail: 'other', session: {state: 'running', updated: now - 86400000}},
  ] as const;
  const list = sessionList(items, 'All', '', now);
  const panes = planSplitPane({columns: 80, rows: 18, mode: 'dual', focus: 'right'});
  const render = (height: number, hover?: number) => sessionLayout({panes, list, scope: 'All', index: 0,
    current: undefined, height, top: 0, padding: 2, accent: palette.accent, rightLevel: 1, searchLabel: '/ ',
    pointer: hover === undefined ? null : {x: 10, y: hover}, empty: '', canPin: true});
  const {rows, hits, page} = render(13);
  const lines = rows.map(row => row.map(part => part.text).join('').trim());
  assert.equal(page, 3);
  assert.doesNotMatch(lines.join('\n'), /┃/);
  assert.match(lines[1]!, /New session/);
  assert.match(lines[3]!, /TODAY/);
  assert.match(lines[5]!, /Saved · .* · ID aBcDeF01$/);
  assert.match(lines[8]!, /Approval · .* · ID custom-session$/);
  assert.match(lines[10]!, /YESTERDAY/);
  assert.match(lines[12]!, /Running · 2026-12-16/);
  assert.equal(sessionList(items, 'All', uuid, now).matches[0]?.id, 'a');
  for (const y of [2, 6, 9]) {
    assert.equal(lines[y], '');
    assert.ok(!hits.some(hit => hit.region.y === y));
  }
  assert.equal(rows[5]!.at(-1)?.color, palette.fg);
  assert.equal(rows[8]!.at(-1)?.color, palette.muted);
  for (const y of [7, 8]) {
    const hovered = render(13, y).rows;
    assert.equal(hovered[7]!.find(part => part.text === 'Beta')?.color, palette.accent);
    assert.equal(hovered[8]!.find(part => part.text.includes('Approval'))?.color, palette.warning);
    assert.equal(hovered[8]!.at(-1)?.color, palette.fg);
  }
  const clipped = render(9);
  assert.equal(clipped.page, 2);
  assert.ok(clipped.hits.some(hit => hit.kind === 'open' && hit.index === 1 && hit.region.y === 8));
  assert.ok(clipped.rows[3]!.at(-1)?.text.endsWith('┃'));
});

test('a scrolled selection always keeps its full card, hit area and thumb in the viewport', () => {
  const now = new Date(2026, 11, 17, 12).getTime();
  const items = Array.from({length: 40}, (_, i) => ({id: String(i), label: '会话' + i + '文'.repeat(65),
    session: {state: 'open' as const, pinned: i < 2, updated: now - Math.floor(i / 4) * 86400000}}));
  const list = sessionList([...items, {id: 'new', label: 'New', session: {state: 'new'}}], 'All', '', now);
  for (const [columns, height] of [[38, 8], [50, 9], [90, 10]] as const) {
    const panes = planSplitPane({columns, rows: columns === 38 ? 12 : 14, mode: 'dual', focus: 'right'});
    for (const index of list.matches.keys()) {
      const layout = sessionLayout({panes, list, scope: 'All', index, current: undefined, height, top: 7, padding: 2,
        accent: palette.accent, pointer: null, rightLevel: 1, searchLabel: '/ ', empty: '', canPin: true});
      const rows = layout.rows.map(row => row.map(s => s.text).join(''));
      assert.ok(rows.every(row => displayWidth(row) <= columns - 2));
      const at = rows.findIndex(row => row.includes('❯'));
      assert.ok(at >= 0, index + '\n' + rows.join('\n'));
      if (columns >= 50) assert.match(rows[at + 1]!, /Open ·/);
      assert.ok(rows.some(row => row.includes('┃')));
      assert.ok(layout.hits.some(hit => hit.kind === 'pin' && hit.index === index && hit.region.y === at + 7));
    }
  }
});

test('a screen handoff enters once on the first mount and restores only on the last exit', async () => {
  const f = await fixture();
  try {
    for (const [incoming, outgoing] of [[false, true], [true, true], [true, false]] as const) {
      const input = new Input(), output = new TerminalScreen();
      let ui!: ReturnType<typeof renderTerminal>;
      await act(async () => {
        ui = renderTerminal(<ApplicationStage application={f.app}/>, {stdout: output, stdin: input, stderr: output,
          interactive: true, alternateScreen: true, handoff: {incoming, outgoing: () => outgoing}, patchConsole: false, exitOnCtrlC: false});
      });
      await ui.waitUntilRenderFlush();
      await act(async () => ui.unmount());
      await ui.waitUntilExit();
      assert.equal(output.text.includes('\x1b[?1049h'), !incoming);
      assert.equal(output.text.includes('\x1b[?1049l'), !outgoing);
      input.destroy(); output.destroy();
    }
  } finally {await f.cleanup();}
});

test('OSC 0 strips controls, preserves complete graphemes and skips redirected output', () => {
  const output = new TerminalScreen(), raw: string[] = [];
  const plane = {writeRaw(text: string) {raw.push(text);}};
  setTerminalTitle('A\x00\x07\x1b\x7f\x9b\x9cB\nC', output, plane);
  setTerminalTitle('Temporary session · abc01234', output, plane);
  setTerminalTitle('中'.repeat(27) + '👩‍💻' + '中文', output, plane);
  output.isTTY = false;
  setTerminalTitle('Ignored', output, plane);
  assert.deepEqual(raw, ['\x1b]0;AB C — Logox\x07', '\x1b]0;Logox\x07', '\x1b]0;' + '中'.repeat(27) + '… — Logox\x07']);
  assert.equal(output.text, '');
  output.destroy();
});

test('terminal titles follow the foreground writer across rename and switch, then reset', async t => {
  const f = await fixture(), {app} = f;
  t.after(f.cleanup);
  const input = new Input(), output = new TerminalScreen();
  const titles = () => [...output.text.matchAll(/\x1b\]0;([^\x07]*)\x07/g)].map(match => match[1]);
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdout: output, stdin: input,
    stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
  try {
    await act(async () => {
      await app.submit('/rename');
      await app.surfaces.choose(picker(app).id, 'First');
    });
    await act(async () => app.submit('/new'));
    await act(async () => app.submit('/resume first'));
    assert.deepEqual(titles(), ['Logox', 'First — Logox', 'Logox', 'First — Logox']);
  } finally {
    await act(async () => {instance.unmount();});
    await instance.waitUntilExit();
    input.destroy(); output.destroy();
  }
  assert.equal(titles().at(-1), 'Logox');
});

test('browser New session reuses a live blank writer but preserves drafts and explicit creation', async t => {
  const f = await fixture(), {app} = f;
  t.after(f.cleanup);
  const hub = app.workspaceHub!, key = app.getSessionSnapshot().workspaceKey;
  const create = async () => {
    await app.submit('/resume');
    const surface = picker(app);
    await app.surfaces.choose(surface.id, surface.items.find(row => row.session?.state === 'new')!.id);
    return app.sessionId;
  };
  assert.equal(await create(), 'first');
  assert.equal(await create(), 'first');
  assert.equal([...hub.applications(key)].length, 1);
  app.bindViews((_, id) => id === 'first', () => {}, () => {});
  const next = await create();
  assert.notEqual(next, 'first');
  assert.equal(await create(), next);
  assert.notEqual((await hub.createSession(key)).id, next);
  await assert.rejects(hub.addWorkspace('relative/path'), /must be absolute/);
});

test('raw titles keep whole graphemes at the 100 character boundary', async t => {
  const f = await fixture(), {app} = f;
  t.after(f.cleanup);
  const prefix = '中'.repeat(99);
  await app.sessions.touch('joined', prefix + '👩‍💻');
  assert.equal((await app.sessions.info('joined'))?.title, prefix);
  await app.sessions.touch('combining', prefix + 'e\u0301');
  assert.equal((await app.sessions.info('combining'))?.title, prefix);
});

test('/rename confirms an explicit title and keeps blank sessions temporary', async t => {
  const {app, cleanup, gate} = await fixture();
  t.after(cleanup);
  await app.submit('/rename First title');
  assert.equal(picker(app).layout, 'rename');
  assert.equal(picker(app).current, 'New session');
  await app.surfaces.choose(picker(app).id, 'First title');
  assert.equal(await app.sessions.info('first'), undefined);
  await app.submit('/rename');
  assert.equal(picker(app).current, 'First title');
  app.surfaces.cancel();
  gate.resolve();
  await app.submit('First task');
  await waitFor(() => app.activeSession().isBusy(), busy => !busy);
  assert.equal((await app.sessions.info('first'))?.titleSource, 'user');
  await app.submit('/rename Next title');
  assert.equal(picker(app).current, 'First title');
  await app.surfaces.choose(picker(app).id, 'Next title');
  assert.equal((await app.sessions.info('first'))?.title, 'Next title');
});

test('the terminal opens left at 90 columns and edits live and cold titles in place', async t => {
  const f = await fixture(), {app} = f;
  const input = new Input(), output = new TerminalScreen();
  output.columns = 90;
  let instance: ReturnType<typeof renderTerminal> | undefined;
  try {
    f.gate.resolve();
    const dir = join(f.cwd, 'cold'), hub = app.workspaceHub!, open = t.mock.method(ProjectHost, 'open');
    await mkdir(dir);
    const cold = await hub.addWorkspace(dir);
    const manager = await SessionManager.open(dir, {home: f.cwd});
    await manager.touch('saved', 'Old title');
    const ledger = new Journal(join(manager.directory, 'sessions'));
    await ledger.append({version: 1, sessionId: 'saved', ownerId: 'logox', role: 'user', text: 'Old title'});
    await app.submit('Save this session');
    await waitFor(() => app.activeSession().isBusy(), busy => !busy);
    await app.submit('/resume');
    await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
    const press = async (text: string, saved?: () => boolean) => {
      await act(async () => {
        input.write(text);
        if (saved) await waitFor(saved, Boolean);
      });
      await instance!.waitUntilRenderFlush();
    };
    await instance!.waitUntilRenderFlush();
    assert.match(output.lines.join('\n'), /❯ ● logox-terminal-/);
    assert.equal(output.lines.join('\n').match(/❯/g)?.length, 1);
    await press('\x1b[C');
    await press('s', () => !!item(app, 'first').session?.pinned);
    assert.match(output.lines.join('\n'), /❯ ★ Save this session/);
    const row = output.lines.findIndex(line => line.includes('❯ ★ Save this session'));
    await press('e');
    assert.match(output.lines.join('\n'), /Enter Save · Esc Cancel/);
    for (const key of ['s', 'd', 'e', '/']) await press(key);
    assert.match(output.lines[row]!, /❯ ★ sde\//);
    await press('\x1b[27u');
    assert.match(output.lines[row]!, /❯ ★ Save this session/);
    await press('e');
    for (const key of ['新甲乙名', '\x1b[D', '\x1b[D', '\x1b[3~', '\x1b[C', '\x7f', '\x7f', '标题']) await press(key);
    await press('\r', () => item(app, 'first').label === '新标题');
    assert.match(output.lines[row]!, /❯ ★ 新标题/);
    assert.ok(output.text.includes('\x1b]0;新标题 — Logox\x07'));
    assert.equal((await app.sessions.info('first'))?.titleSource, 'user');

    await act(async () => app.surfaces.previewWorkspace(picker(app).id, cold.key));
    await press('e');
    await press('冷项目');
    await press('\r', () => item(app, 'saved').label === '冷项目');
    const saved = await manager.info('saved');
    assert.deepEqual([saved?.title, saved?.titleSource, open.mock.callCount()], ['冷项目', 'user', 0]);
  } finally {
    if (instance) {await act(async () => {instance!.unmount();}); await instance.waitUntilExit();}
    input.destroy(); output.destroy(); await f.cleanup();
  }
});

test('the full-screen sessions picker skips hidden history layout and catches up on close', async t => {
  const f = await fixture(), {app} = f;
  const input = new Input(), output = new TerminalScreen(); output.resize(112, 25);
  const active = t.mock.getter(perf, 'active', () => true);
  const render = t.mock.method(perf, 'recordRender', () => {});
  const stageCount = () => render.mock.calls.filter(call => call.arguments[0] === 'stage_rows').length;
  let instance: ReturnType<typeof renderTerminal> | undefined;
  try {
    app.store.message('first', 'logox', 'assistant', 'Before opening');
    app.store.flush();
    await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, incrementalRendering: true, patchConsole: false, exitOnCtrlC: false, maxFps: 60});});
    await instance!.waitUntilRenderFlush();
    const before = stageCount();
    assert.ok(before > 0);
    await act(async () => {await app.submit('/resume');});
    await act(async () => {
      touchImages();
      app.store.message('first', 'logox', 'assistant', 'Arrived underneath');
      app.store.flush();
    });
    await instance!.waitUntilRenderFlush();
    assert.ok(output.lines.some(line => /WORKSPACES\s+│\s+SESSIONS · /.test(line)), output.lines.join('\n'));
    assert.equal(stageCount(), before, 'a covered timeline must not be laid out');
    await act(async () => {app.surfaces.cancel();});
    await instance!.waitUntilRenderFlush();
    assert.ok(output.lines.some(line => line.includes('Arrived underneath')));
  } finally {
    active.mock.restore(); render.mock.restore();
    if (instance) {await act(async () => {instance!.unmount();}); await instance.waitUntilExit();}
    input.destroy(); output.destroy(); await f.cleanup();
  }
});

test('Ink Ctrl+R opens a picker without consuming drafts, switching restores the right composer', async () => {
  const f = await fixture(), {app} = f;
  const input = new Input(), output = new TerminalScreen(); output.columns = 112; output.rows = 25;
  let instance: ReturnType<typeof renderTerminal> | undefined;
  try {
    await act(async () => {instance = renderTerminal(<ApplicationStage application={app}/>, {stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, incrementalRendering: true, patchConsole: false, exitOnCtrlC: false, maxFps: 60});});
    const press = async (text: string) => {await act(async () => {input.write(text);}); await instance!.waitUntilRenderFlush();};
    const visible = (text: string) => output.lines.some(line => line.includes(text));
    await press('first draft');
    await press('\x12');
    await act(async () => {await waitFor(() => app.surfaces.getSnapshot(), surface => surface?.kind === 'picker' && surface.status === 'ready' && !surface.browser?.loading);});
    await instance!.waitUntilRenderFlush();
    assert.ok(visible('WORKSPACES') && visible('Waiting 0') && visible('Ctrl+N New'), output.lines.join('\n'));
    const first = app.activeSession();
    await press('\x0e');
    await act(async () => {await waitFor(() => app.sessionId, id => id !== 'first');});
    const second = app.sessionId;
    assert.notEqual(second, 'first');
    await act(async () => {await app.submit('/resume');});
    await press('\x0e');
    await act(async () => {await waitFor(() => app.surfaces.getSnapshot(), state => !state);});
    assert.equal(app.sessionId, second);
    assert.equal([...app.workspaceHub!.applications()].length, 2);
    let version = 'v1';
    const guard = withBuildReload(app, () => version, () => assert.fail('lost a background draft'));
    version = 'v2';
    await assert.rejects(guard.submit('/reload'), /unsent draft/);
    await press('second draft');
    assert.ok(visible('second draft') && !visible('first draft'));
    await act(async () => {await app.submit('/resume');});
    await instance!.waitUntilRenderFlush();
    assert.ok(visible('ID first'), output.lines.join('\n'));
    await press('\t');
    await press('\t');
    assert.ok(visible('No sessions need input.'), output.lines.join('\n'));
    await act(async () => {
      first.store.interactions.open({kind: 'permission', sessionId: 'first', activityId: 'a', ownerId: 'logox', title: 'Check', tool: 'Read', arguments: {}, reason: 'Review'});
      first.store.flush();
    });
    await instance!.waitUntilRenderFlush();
    assert.ok(visible('Waiting 1') && visible('Approval') && visible('ID first'), output.lines.join('\n'));
    await act(async () => {output.resize(40, 13);});
    await instance!.waitUntilRenderFlush();
    assert.ok(visible('Waiting▾ 1') && visible('Approval'), output.lines.join('\n'));
    await press('/');
    await press('zzz');
    assert.ok(visible('No matches'), output.lines.join('\n'));
    await press('\x15');
    await act(async () => {output.resize(112, 25);});
    await press('\r');
    assert.equal(app.sessionId, second);
    await press('\r');
    await act(async () => {await waitFor(() => app.sessionId, id => id === 'first'); first.store.interactions.close(); first.store.flush();});
    await instance!.waitUntilRenderFlush();
    assert.ok(visible('first draft') && !visible('second draft'));
    await act(async () => {await app.submit('/resume ' + second);});
    await instance!.waitUntilRenderFlush();
    assert.ok(visible('second draft') && !visible('first draft'));
  } finally {
    if (instance) {await act(async () => {instance!.unmount();}); await instance.waitUntilExit();}
    input.destroy(); output.destroy(); await f.cleanup();
  }
});

test('switching projects keeps the writer running and isolates foreground renders and attention', async t => {
  const f = await fixture(), {app} = f;
  t.after(f.cleanup);
  const hub = app.workspaceHub!, a = app.activeSession(), key = app.getSessionSnapshot().workspaceKey;
  const folder = join(f.cwd, 'other');
  await mkdir(folder);
  const other = await hub.addWorkspace(folder);
  await app.submit('Keep streaming');
  await waitFor(f.calls, n => n === 1);
  const task = a.ensemble.getActiveTask('logox')!;
  const cancel = t.mock.method(a, 'cancel');
  const second = await hub.createSession(other.key, 'first');
  await app.switchWorkspace(other.key, second.id);
  assert.equal(app.projectRoot, folder);
  assert.equal(app.tools, hub.project(other.key)!.tools);
  assert.equal(task.controller.signal.aborted, false);
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(app.canRestart(), false);
  const input = new Input(), output = new TerminalScreen();
  output.columns = 112; output.rows = 25;
  let commits = 0, changes = 0;
  const stop = app.subscribeAttention(() => changes++);
  let ui!: ReturnType<typeof renderTerminal>;
  try {
    await act(async () => {
      ui = renderTerminal(<Profiler id="foreground" onRender={() => commits++}><ApplicationStage application={app}/></Profiler>,
        {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
    });
    await ui.waitUntilRenderFlush();
    const text = a.store.message('first', 'logox', 'assistant', 'Stream');
    a.store.flush();
    const baseline = commits;
    await act(async () => {
      for (let i = 0; i < 1000; i++) {a.store.appendMessage(text, '.'); a.store.flush();}
    });
    assert.ok(baseline > 0);
    assert.equal(commits, baseline);
    assert.equal(changes, 0);
    await act(async () => {
      a.store.interactions.open({kind: 'permission', sessionId: 'first', activityId: 'a', ownerId: 'logox', title: 'Check', tool: 'Read', arguments: {}, reason: 'Review'});
      a.store.flush();
    });
    assert.equal(changes, 1);
    assert.equal(app.getBackgroundWaiting(), 1);
    await act(async () => {a.store.interactions.close(); a.store.flush(); f.gate.resolve(); await task.done;});
    assert.equal(changes, 2);
    await act(async () => {input.write('B draft');});
    await act(async () => {await app.switchWorkspace(key, 'first');});
    assert.equal(app.activeSession(), a);
    await assert.rejects(hub.closeWorkspace(other.key), /unsent draft/);
    let version = 'a';
    const reload = withBuildReload(app, () => version, () => assert.fail('lost draft'));
    version = 'b';
    await assert.rejects(reload.submit('/reload'), /unsent draft/);
    await act(async () => {await app.switchWorkspace(other.key, 'first');});
    await ui.waitUntilRenderFlush();
    assert.match(output.lines.join('\n'), /B draft/);
    await waitFor(() => hub.project(key)!.usage.isSaving(), saving => !saving);
    await hub.closeWorkspace(key);
    await act(async () => {await app.switchWorkspace(key, 'first');});
    assert.notEqual(app.activeSession(), a);
    assert.equal(app.projectRoot, f.cwd);
  } finally {
    stop();
    if (ui) {await act(async () => ui.unmount()); await ui.waitUntilExit();}
    input.destroy(); output.destroy();
  }
});

test('view LRU keeps recent state by workspace and never loses unsent input under pressure', () => {
  const views = new SessionViews();
  const first = views.get('a', 'same');
  first.activeWindow = 'techne';
  first.drafts = {logox: {...emptyDraft, text: 'hold'}};
  const second = views.get('b', 'same');
  assert.notEqual(second, first);
  for (let i = 0; i < 30; i++) views.get('a', String(i));
  assert.equal(views.get('a', 'same'), first);
  views.get('a', 'extra');
  assert.notEqual(views.get('b', 'same'), second);
  for (let i = 0; i < 32; i++) views.get('c', String(i));
  assert.ok(views.hasDraft('a', 'same'));
  assert.equal(views.get('a', 'same').drafts?.logox?.text, 'hold');
});

test('All workspaces keeps searches cold and routes identical session IDs to the matching project', async t => {
  const f = await fixture(), {app, cwd} = f;
  t.after(f.cleanup);
  const hub = app.workspaceHub!, open = t.mock.method(ProjectHost, 'open');
  const dir = join(cwd, 'Docker');
  await mkdir(dir);
  const cold = await hub.addWorkspace(dir);
  const manager = await SessionManager.open(dir, {home: cwd});
  await manager.touch('first', 'Ship containers');
  const ledger = new Journal(join(manager.directory, 'sessions'));
  await ledger.append({version: 1, sessionId: 'first', ownerId: 'logox', role: 'user', text: 'Ship containers'});
  for (let i = 0; i < 6; i++) {
    const path = join(cwd, 'placeholder' + i);
    await mkdir(path);
    await hub.addWorkspace(path);
  }
  await app.submit('/resume');
  const {surfaces} = app, id = picker(app).id;
  const all = picker(app).browser!.workspaces[0]!;
  assert.equal(all.name, 'All workspaces');
  let reads = 0, max = 0;
  const original = hub.sessions.bind(hub);
  t.mock.method(hub, 'sessions', async (...args: Parameters<typeof hub.sessions>) => {
    assert.ok(args[1]?.signal);
    max = Math.max(max, ++reads);
    try {return await original(...args);} finally {reads--;}
  });
  await surfaces.previewWorkspace(id, all.key, true);
  assert.ok(max > 1 && max <= 4);
  const rows = picker(app).items;
  assert.equal(rows.filter(i => i.detail === 'first').length, 2);
  assert.ok(!rows.some(i => i.session?.state === 'new'));
  const list = sessionList(rows, 'All', 'docker ship fir');
  const layout = sessionLayout({panes: planSplitPane({columns: 120, rows: 20, mode: 'dual', focus: 'right'}),
    top: 0, height: 16, padding: 2, scope: 'All', list, index: 0, current: undefined, accent: palette.accent, pointer: null,
    rightLevel: 1, searchLabel: '/ docker ship fir', empty: '', canPin: true, browser: picker(app).browser, columns: 120});
  const screen = layout.rows.map(line => line.map(part => part.text).join('')).join('\n');
  assert.match(screen, /SESSIONS · All workspaces/);
  assert.match(screen, /Docker · Saved · .*ID first/);
  assert.doesNotMatch(screen, /New session/);
  const match = list.matches;
  assert.equal(match.length, 1);
  const row = match[0]!;
  assert.equal(row.session?.workspaceKey, cold.key);
  await surfaces.updateSession(id, row.id, {title: 'Updated'});
  await surfaces.updateSession(id, row.id, {pin: true});
  assert.equal((await manager.info('first'))?.title, 'Updated');
  assert.equal((await original(cold.key))[0]?.pinned, true);
  assert.equal(await app.sessions.info('first'), undefined);
  assert.equal(open.mock.callCount(), 0);
  await surfaces.choose(id, row.id);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(app.projectRoot, dir);
  assert.equal(app.sessionId, 'first');
});

test('workspace actions keep the browser open and explain busy, missing and history-only rows', async t => {
  const f = await fixture(), {app, cwd} = f;
  t.after(f.cleanup);
  const hub = app.workspaceHub!, {surfaces} = app;
  const dir = join(cwd, 'other');
  await mkdir(dir);
  const other = await hub.addWorkspace(dir);
  await hub.createSession(other.key);
  await app.submit('/resume');
  const id = picker(app).id;
  await surfaces.workspaceAction(id, {close: true});
  assert.match(picker(app).error, /is busy: foreground workspace/);
  await surfaces.previewWorkspace(id, other.key, true);
  await surfaces.workspaceAction(id, {rename: '  New name  '});
  assert.equal(picker(app).browser!.workspaces.find(w => w.key === other.key)!.name, 'New name');
  await surfaces.workspaceAction(id, {close: true});
  assert.equal(hub.project(other.key), undefined);
  assert.equal(picker(app).items.filter(row => row.detail).length, 0);
  await rm(dir, {recursive: true});
  await mkdir(join(cwd, '.logox', 'projects', 'orphan'), {recursive: true});
  await hub.refresh();
  await app.submit('/resume');
  const browser = picker(app).browser!, nextId = picker(app).id;
  assert.equal(browser.workspaces.find(w => w.key === other.key)?.disabledReason, 'Missing project directory');
  assert.equal(browser.workspaces.find(w => w.key === 'orphan')?.disabledReason, 'History only (unknown path)');
  await surfaces.previewWorkspace(nextId, 'orphan', true);
  await surfaces.workspaceAction(nextId, {rename: 'Ignored'});
  assert.match(picker(app).error, /Cannot rename history-only workspace/);
  await surfaces.workspaceAction(nextId, {hide: true});
  await surfaces.previewWorkspace(nextId, other.key, true);
  await surfaces.workspaceAction(nextId, {hide: true});
  assert.ok(!picker(app).browser!.workspaces.some(w => w.key === 'orphan' || w.key === other.key));
  assert.equal(picker(app).browser!.selected, browser.current);
});

test('workspace preview cancels superseded reads, keeps cold hosts cold and activates on open only', async t => {
  const f = await fixture(), {app, cwd} = f;
  t.after(f.cleanup);
  const hub = app.workspaceHub!, create = t.mock.method(ProjectHost, 'open');
  const dirs = ['two', 'three', 'four'].map(name => join(cwd, name));
  for (const dir of dirs) await mkdir(dir);
  const a = await hub.addWorkspace(dirs[0]!), b = await hub.addWorkspace(dirs[1]!);
  await app.submit('/resume');
  const {surfaces} = app, id = picker(app).id;
  const browse = t.mock.method(hub, 'sessions');
  const previous = picker(app).items;
  const first = surfaces.previewWorkspace(id, a.key);
  assert.deepEqual(picker(app).items, previous);
  assert.equal(picker(app).browser?.loading, true);
  await surfaces.choose(id, previous[0]!.id);
  assert.equal(picker(app).id, id);
  await Promise.all([first, surfaces.previewWorkspace(id, b.key)]);
  assert.equal(browse.mock.callCount(), 1);
  assert.equal(browse.mock.calls[0]!.arguments[0], b.key);
  assert.equal(picker(app).browser?.selected, b.key);
  await surfaces.workspaceAction(id, {pin: true});
  assert.equal(picker(app).browser?.workspaces[0]?.name, 'All workspaces');
  assert.equal(picker(app).browser?.workspaces[1]?.key, b.key);
  await surfaces.workspaceAction(id, {path: dirs[2]!});
  const row = picker(app).items.find(i => i.session?.state === 'new')!;
  assert.equal(row.label, '+ New session in four');
  assert.equal(create.mock.callCount(), 0);
  const opening = surfaces.choose(id, row.id);
  assert.equal(picker(app).opening, true);
  await opening;
  assert.equal(create.mock.callCount(), 1);
  assert.equal(app.projectRoot, dirs[2]);
});

test('add path input accepts shortcut letters and the narrow back header drills up', async () => {
  const ui = await renderSessions(70, 20);
  try {
    await ui.mouse('press', '+ Add workspace');
    await ui.key('test');
    await ui.key('\r');
    assert.deepEqual(ui.events, ['add test']);
    await ui.key('\r');
    await ui.mouse('press', '‹ Logox');
    assert.match(ui.frame(), /WORKSPACES/);
  } finally {await ui.dispose();}
});

test('timeline reset keeps only drafts for the selected workspace and session', async t => {
  const {app, cleanup} = await fixture();
  t.after(cleanup);
  const views = new SessionViews();
  app.bindViews(views.hasDraft, views.forget, views.reset);
  const {workspaceKey, sessionId} = app.getSessionSnapshot();
  const view = views.get(workspaceKey, sessionId);
  view.anchors = {logox: null};
  view.baselines = {logox: 27};
  view.folds = {};
  view.drafts = {logox: {...emptyDraft, text: 'hold'}};
  const other = views.get('other', sessionId);
  await app.submit('/clear');
  assert.deepEqual(views.get(workspaceKey, sessionId), {drafts: view.drafts});
  assert.equal(views.get('other', sessionId), other);
});

test('focus transfers stream cadence and all writers in one project share its git source', async t => {
  const {app, cleanup} = await fixture();
  t.after(cleanup);
  const hub = app.workspaceHub!, {workspaceKey: key} = app.getSessionSnapshot();
  const source = hub.project(key)!.gitStatus;
  const subscribe = t.mock.method(source, 'subscribe');
  const first = t.mock.method(app.store, 'setStreamCadence');
  const next = await hub.createSession(key);
  assert.equal(subscribe.mock.callCount(), 1);
  const second = t.mock.method(hub.application(key, next.id)!.store, 'setStreamCadence');
  await app.switchWorkspace(key, next.id);
  assert.deepEqual(first.mock.calls.at(-1)?.arguments, [250]);
  assert.deepEqual(second.mock.calls.at(-1)?.arguments, [50]);
});

test('switching an open writer publishes focus synchronously and coalesces deferred recency writes', async t => {
  const {app, cleanup} = await fixture();
  t.after(cleanup);
  const hub = app.workspaceHub!, {workspaceKey: key, sessionId: first} = app.getSessionSnapshot();
  const second = await hub.createSession(key);
  await hub.persistSession(key, first);
  await hub.persistSession(key, second.id);
  const touch = t.mock.method(hub.registry, 'touch'), remember = t.mock.method(app.sessions, 'remember');
  const opening = app.switchWorkspace(key, second.id);
  assert.equal(app.getSessionSnapshot().sessionId, second.id);
  assert.equal(touch.mock.callCount() + remember.mock.callCount(), 0);
  await opening;
  await app.switchWorkspace(key, first);
  await waitFor(() => remember.mock.callCount(), count => count === 1);
  assert.equal(touch.mock.callCount(), 1);
  assert.deepEqual(remember.mock.calls[0]?.arguments, [first]);
});

test('browser publishes one ready snapshot before the deferred preview', async t => {
  const {app, cleanup} = await fixture();
  t.after(cleanup);
  const reads = t.mock.method(app.workspaceHub!, 'sessions');
  const changed = t.mock.fn();
  const stop = app.surfaces.subscribe(changed);
  const open = app.openWorkspaceBrowser();
  assert.equal(picker(app).status, 'ready');
  assert.equal(changed.mock.callCount(), 1);
  assert.equal(reads.mock.callCount(), 0);
  await open;
  assert.equal(picker(app).browser?.loading, false);
  stop();
});
