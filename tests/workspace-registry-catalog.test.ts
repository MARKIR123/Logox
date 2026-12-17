import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createSessionApplication} from '../src/application.js';
import {runDoctorChecks} from '../src/doctor.js';
import {workspaceDataDir, projectKey} from '../src/config/project-data.js';
import {ProjectExtensions} from '../src/extensions/runtime.js';
import {WorkspaceCatalog} from '../src/host/workspace-catalog.js';
import {WorkspaceRegistry} from '../src/host/workspace-registry.js';
import {workspaceSessionSummarySchema, workspaceSummarySchema} from '../src/host/contracts.js';
import {ProjectHost} from '../src/project-host.js';
import {Journal} from '../src/store/journal.js';
import {SessionManager} from '../src/store/sessions.js';

async function fixture(t: test.TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'logox-workspaces-')));
  t.after(() => rm(home, {recursive: true, force: true}));
  const registry = new WorkspaceRegistry(home);
  const project = async (...names: string[]) => {
    const path = join(home, ...names);
    await mkdir(path, {recursive: true});
    return path;
  };
  return {home, registry, catalog: new WorkspaceCatalog(registry), project, file: join(home, '.logox', 'workspaces.json')};
}

test('registration requires a fully qualified project path before filesystem lookup', async t => {
  const {home, registry} = await fixture(t);
  for (const input of ['', ' ', '.', 'relative/path', './bar', '../baz', '\\foo', 'C:foo']) {
    await assert.rejects(registry.register(input), /Workspace path must be absolute/);
  }
  assert.deepEqual(await registry.read(), []);
  assert.equal((await registry.register(home)).path, home);
});

test('locked registration deduplicates concurrent writes, reserves hidden keys and preserves invalid files', async t => {
  const {home, registry, catalog, project, file} = await fixture(t);
  const other = new WorkspaceRegistry(home);
  const a = await project('a-b'), b = await project('a', 'b');
  const [one, two] = await Promise.all([registry.register(a, {touch: false}), other.register(join(a, '.'), {touch: false})]);
  assert.equal(one.key, two.key);
  assert.equal(one.lastOpenedAt, 0);
  await registry.hide(one.key);
  await mkdir(workspaceDataDir(one.key, home), {recursive: true});
  const second = await other.register(b);
  assert.match(second.key, new RegExp('^' + one.key + '~[a-f0-9]{10}$'));
  assert.deepEqual((await catalog.list()).map(w => w.key), [second.key]);
  await Promise.all([registry.rename(one.key, 'First'), other.pin(one.key, true), registry.unhide(one.key), other.touch(one.key)]);
  const entries = await registry.read();
  assert.equal(entries.length, 2);
  const first = entries.find(w => w.key === one.key)!;
  assert.equal(first.name, 'First');
  assert.ok(first.lastOpenedAt && first.pinned && !first.hidden);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {version: 1, workspaces: entries});
  await assert.rejects(registry.pin('unknown', true), {code: 'WORKSPACE_NOT_FOUND'});
  await assert.rejects(registry.rename(one.key, ' '));
  assert.deepEqual(await registry.read(), entries);
  await writeFile(file, '{broken');
  await assert.rejects(other.register(b));
  assert.equal(await readFile(file, 'utf8'), '{broken');
});

test('duplicate names use the shortest parent suffix and stat detects missing projects', async t => {
  const {registry, catalog, project} = await fixture(t);
  const a = await registry.register(await project('a', 'Logox'));
  await registry.register(await project('hz', 'codes', 'Logox'));
  assert.deepEqual((await catalog.list()).map(w => w.name), ['Logox · a', 'Logox · codes']);
  await rm(a.path, {recursive: true});
  assert.equal((await catalog.list()).find(w => w.key === a.key)?.state, 'missing');
  await assert.rejects(catalog.list({signal: AbortSignal.abort()}), {name: 'AbortError'});
});

test('history discovery and repeated previews stay cold and read-only, edits honor writer leases even offline', async t => {
  const {home, catalog, file, project} = await fixture(t);
  const open = t.mock.method(ProjectHost, 'open', () => assert.fail('Host started'));
  const initialize = t.mock.method(ProjectExtensions.prototype, 'initialize', () => assert.fail('Extensions initialized'));
  const dataDir = workspaceDataDir('catalog', home);
  const manager = await SessionManager.open(await project('first'), {dataDir});
  await manager.touch('one', 'One');
  const sessions = join(manager.directory, 'sessions');
  await mkdir(sessions, {recursive: true});
  await writeFile(new Journal(sessions).path('one', 'logox'), 'content\n');
  const root = await project('second');
  await project('.logox', 'projects', 'empty');
  const permissions = await project('.logox', 'projects', 'permissions');
  await writeFile(join(permissions, 'permissions.json'), JSON.stringify({root}));
  const entries = await catalog.list();
  assert.equal(entries.length, 3);
  for (const w of entries) assert.equal(workspaceSummarySchema.parse(w).state, 'history-only');
  assert.equal(entries.find(w => w.key === 'permissions')?.path, root);
  const empty = entries.find(w => w.key === 'empty')!;
  assert.equal(empty.path, undefined);
  assert.equal(empty.name, 'History only · empty');
  const entry = entries.find(w => w.key === 'catalog')!;
  assert.equal(entry.path, manager.project);
  const reader = t.mock.method(SessionManager, 'forData');
  assert.equal((await catalog.sessions(entry))[0]?.title, 'One');
  await catalog.sessions(entry);
  assert.equal(reader.mock.callCount(), 1);
  await assert.rejects(catalog.sessions(entry, {signal: AbortSignal.abort()}), {name: 'AbortError'});
  await rm(manager.project, {recursive: true});
  const lease = await manager.acquire('one');
  try {
    await assert.rejects(catalog.renameSession(entry, 'one', 'New'), {code: 'SESSION_IN_USE'});
    await assert.rejects(catalog.deleteSession(entry, 'one'), {code: 'SESSION_IN_USE'});
  } finally {await lease.release();}
  await catalog.renameSession(entry, 'one', 'Changed');
  await catalog.pinSession(entry, 'one', true);
  const summary = workspaceSessionSummarySchema.parse((await catalog.sessions(entry))[0]);
  assert.equal(summary.title, 'Changed');
  assert.ok(summary.pinned);
  await catalog.deleteSession(entry, 'one');
  assert.deepEqual(await catalog.sessions(entry), []);
  await assert.rejects(stat(file), {code: 'ENOENT'});
  assert.equal(open.mock.callCount() + initialize.mock.callCount(), 0);
  const source = await readFile('src/host/workspace-catalog.ts', 'utf8');
  assert.doesNotMatch(source, /project-host|extensions\/|resources\/|\b(Mcp|Hooks|Playwright|Resources)\b/);
});

test('registration reserves foreign history and standalone hosts use the same suffixed store', async t => {
  const {home, registry, project, catalog} = await fixture(t);
  const a = await project('a-b'), b = await project('a', 'b');
  const base = projectKey(a), data = workspaceDataDir(base, home);
  const saved = SessionManager.forData(data, a, {writable: true});
  await saved.touch('history', 'Preserved');
  const second = await registry.register(b, {touch: false});
  assert.match(second.key, new RegExp('^' + base + '~[a-f0-9]{10}$'));
  assert.equal((await catalog.list()).find(w => w.key === base)?.path, a);
  const options = {resourceOptions: {home, boundary: home}, env: {}, interactive: false};
  const firstHost = await ProjectHost.open({...options, cwd: a}, createSessionApplication);
  try {
    await firstHost.permissions.add({scope: 'project', decision: 'deny', tool: 'shell', pattern: 'npm test'});
  } finally {await firstHost.close();}
  const permissions = join(data, 'permissions.json'), before = await readFile(permissions, 'utf8');
  const host = await ProjectHost.open({...options, cwd: b}, createSessionApplication);
  try {
    assert.equal(host.dataDir, workspaceDataDir(second.key, home));
    assert.equal((await SessionManager.open(b, {home})).directory, host.manager.directory);
    assert.equal((await runDoctorChecks(b, home)).checks.find(c => c.name === 'Project Data Folder')?.message, host.dataDir);
    await host.permissions.add({scope: 'project', decision: 'deny', tool: 'shell', pattern: 'npm run build'});
  } finally {await host.close();}
  assert.equal(await readFile(permissions, 'utf8'), before);
  assert.equal((await saved.info('history'))?.title, 'Preserved');
  assert.ok((await registry.read()).every(w => w.lastOpenedAt === 0));
});

test('warm previews return the previous rows immediately, refresh edits once and never revive deleted rows', async t => {
  const {registry, home, catalog, project} = await fixture(t);
  const entry = await registry.register(await project('warm'));
  const writer = await SessionManager.open(entry.path, {home});
  await writer.touch('row', 'Before');
  await new Journal(join(writer.directory, 'sessions')).append({version: 1, sessionId: 'row', ownerId: 'logox', role: 'user', text: 'Hello'});
  const before = await catalog.sessions(entry);
  assert.equal(before[0]?.title, 'Before');
  await writer.rename('row', 'After');
  let resolve!: (title: string) => void;
  const changed = new Promise<string>(done => {resolve = done;});
  const warm = await catalog.sessions(entry, {onChange: rows => resolve(rows[0]!.title)});
  assert.equal(warm, before);
  assert.equal(await changed, 'After');
  const controller = new AbortController();
  const current = await catalog.sessions(entry, {signal: controller.signal, onChange: () => assert.fail('stale diff')});
  controller.abort();
  assert.equal(current[0]?.title, 'After');
  await catalog.deleteSession(entry, 'row');
  assert.deepEqual(await catalog.sessions(entry), []);
});
