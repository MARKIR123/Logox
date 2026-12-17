import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, stat, writeFile, mkdir} from 'node:fs/promises';
import {join, sep} from 'node:path';
import {tmpdir} from 'node:os';
import {canonicalPath, normalizeForHash, projectKey, samePath, workspaceDataDir, workspaceKeyFor} from '../src/config/project-data.js';
import {Journal} from '../src/store/journal.js';
import {SessionManager} from '../src/store/sessions.js';

test('the first path keeps its key and colliding paths get a stable suffix', () => {
  for (const [a, b] of [['G:\\项目\\甲', 'G:\\项目\\乙'], ['G:\\a-b', 'G:\\a\\b']] as const) {
    const base = workspaceKeyFor(a, () => undefined);
    const lookup = (key: string) => key === base ? a : undefined;
    assert.equal(base, projectKey(b));
    assert.equal(workspaceKeyFor(a, lookup), base);
    const second = workspaceKeyFor(b, lookup);
    assert.match(second, new RegExp('^' + base + '~[a-f0-9]{10}$'));
    assert.equal(workspaceKeyFor(b, lookup), second);
    assert.equal(workspaceDataDir(second, tmpdir()), join(tmpdir(), '.logox', 'projects', second));
  }
  assert.throws(() => workspaceDataDir('..', tmpdir()), /Invalid workspace key/);
});

test('canonical paths preserve roots and compare with platform casing', async () => {
  const path = await canonicalPath(tmpdir());
  assert.equal(await canonicalPath(tmpdir() + sep), path);
  assert.ok(samePath(path, path + sep));
  assert.equal(samePath(join(path, 'a'), join(path, 'A')), ['win32', 'darwin'].includes(process.platform));
  if (process.platform === 'win32') {
    assert.equal(normalizeForHash('\\\\?\\UNC\\Srv\\Share\\dir\\'), '\\\\srv\\share\\dir');
    assert.equal(normalizeForHash('g:\\'), 'g:\\');
    assert.ok(samePath('\\\\?\\g:\\Foo\\', 'G:\\foo'));
    assert.equal(await canonicalPath('\\\\?\\' + path.replace(/^[A-Z]/, drive => drive.toLowerCase())), path);
    assert.match(path, /^[A-Z]:|^\\\\/);
  }
});

test('a read-only manager browses a missing project without creating folders or cleaning blank entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-catalog-'));
  try {
    const project = join(root, 'missing'), dataDir = join(root, 'data');
    const reader = SessionManager.forData(dataDir, project);
    assert.deepEqual(await reader.browse(), {sessions: [], issues: []});
    await assert.rejects(reader.acquire('a'), /read-only/);
    await assert.rejects(stat(dataDir), {code: 'ENOENT'});
    await mkdir(project);
    const writer = await SessionManager.open(project, {dataDir});
    await writer.touch('blank');
    await writer.touch('a', 'Saved title');
    const session = join(writer.directory, 'sessions');
    await mkdir(session, {recursive: true});
    await writeFile(new Journal(session).path('a', 'logox'), 'content\n');
    await rm(project, {recursive: true});
    await assert.rejects(canonicalPath(project), {code: 'ENOENT'});
    const catalog = SessionManager.forData(dataDir, writer.project);
    assert.deepEqual((await catalog.browse()).sessions.map(item => item.title), ['Saved title']);
    await catalog.list();
    assert.ok(await catalog.info('blank'));
    await assert.rejects(stat(project), {code: 'ENOENT'});
  } finally {await rm(root, {recursive: true, force: true});}
});
