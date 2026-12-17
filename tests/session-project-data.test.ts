import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {dirname, join, sep} from 'node:path';
import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config/config.js';
import {projectDataDir, projectKey, workspaceDataDir} from '../src/config/project-data.js';
import {createTestApplication, waitForSnapshot} from './runtime-fixture.js';
import type {Provider} from '../src/runtime/messages.js';

const exists = (path: string) => stat(path).then(() => true, () => false);
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-project-data-')));
  const home = join(root, 'home'), project = join(root, 'project'), legacy = join(project, '.logox');
  await mkdir(home); await mkdir(legacy, {recursive: true});
  const target = projectDataDir(project, home);
  const seed = async () => {
    await mkdir(join(legacy, 'state', 'sessions', 's1'), {recursive: true});
    await writeFile(join(legacy, 'state', 'sessions', 's1', 'director.jsonl'), 'ledger\n');
    await writeFile(join(legacy, 'state', 'last-session'), 's1');
    await mkdir(join(legacy, 'snapshots'), {recursive: true});
    await writeFile(join(legacy, 'snapshots', 'a.json'), '{"a":1}');
    await writeFile(join(legacy, 'permissions.json'), '{"rules":[]}');
  };
  return {root, home, project, legacy, target, seed, cleanup: () => rm(root, {recursive: true, force: true})};
}

test('projectKey replaces every character outside [A-Za-z0-9] with a dash, Windows and POSIX alike', () => {
  assert.equal(projectKey('G:\\hz\\codes\\Logox'), 'G--hz-codes-Logox');
  assert.equal(projectKey('/home/a/b'), '-home-a-b');
  assert.equal(projectKey('/home/a b/c.d_e'), '-home-a-b-c-d-e');
  assert.equal(projectKey('C:\\Users\\Zoë\\proj'), 'C--Users-Zo--proj');
});

test('projectDataDir lives under <home>/.logox/projects and keys the resolved project path', () => {
  const project = join(tmpdir(), 'proj'), home = join(tmpdir(), 'home');
  const dir = projectDataDir(join(tmpdir(), 'other', '..', 'proj'), home);
  assert.equal(dirname(dir), join(home, '.logox', 'projects'));
  assert.equal(dir, join(home, '.logox', 'projects', projectKey(project)));
  assert.equal(projectDataDir(project + sep, home), dir, 'a trailing separator does not change the key');
});

test('startup ignores runtime files inside the project and leaves them untouched', async () => {
  const f = await fixture();
  try {
    await f.seed();
    const app = await createTestApplication({cwd: f.project, resourceOptions: {home: f.home, boundary: f.root}, env: {},
      config: await loadConfig(f.project, {provider: {model: 'test', context_window: 131072}}, {}, f.home, f.root),
      provider: {async respond() {throw new Error('Unexpected request');}}});
    try {assert.deepEqual((await app.sessions.browse()).sessions, []);}
    finally {await app.close();}
    assert.equal(await readFile(join(f.legacy, 'state', 'sessions', 's1', 'director.jsonl'), 'utf8'), 'ledger\n');
    assert.equal(await readFile(join(f.legacy, 'permissions.json'), 'utf8'), '{"rules":[]}');
    assert.equal(await exists(join(f.target, 'snapshots', 'a.json')), false);
  } finally {await f.cleanup();}
});

test('a fresh project gets nothing in its .logox folder but bulletin.md; runtime state goes to the project data folder', async () => {
  const f = await fixture();
  await rm(f.legacy, {recursive: true, force: true});
  const provider: Provider = {async respond(_request, delta) {delta({kind: 'text', text: 'done'}); return {message: {role: 'assistant', text: 'done'}, stop: 'complete'};}};
  try {
    const allocated = workspaceDataDir(projectKey(f.project) + '~0123456789', f.home);
    const app = await createTestApplication({cwd: f.project, dataDir: allocated, resourceOptions: {home: f.home, boundary: f.root}, env: {}, authPath: join(f.root, 'auth.json'), sessionId: 'fresh', provider,
      config: await loadConfig(f.project, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072}}, {}, f.home, f.root)});
    try {
      await app.submit('/permissions add project deny edit *.txt');
      await app.submit('hello');
      await waitForSnapshot(app.store, snapshot => snapshot.activities.some(activity => activity.status === 'completed'));
    } finally {await app.close();}
    assert.deepEqual(await readdir(join(f.project, '.logox')).catch(() => []), ['bulletin.md']);
    assert.equal(await exists(f.target), false);
    assert.equal(await exists(join(allocated, 'state', 'sessions', 'fresh', 'director.jsonl')), true);
    assert.equal(await exists(join(allocated, 'permissions.json')), true, 'project permission rules are runtime state too');
  } finally {await f.cleanup();}
});
