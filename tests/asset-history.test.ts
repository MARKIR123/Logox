import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import type {ActorContext} from '../src/actors/ensemble.js';
import {loadConfig} from '../src/config/config.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {AssetHistory} from '../src/store/asset-history.js';
import {programDigest} from '../src/store/program-usage.js';
import {Tools} from '../src/tools/index.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {toolRevision} from '../src/tools/tool-editions.js';
import {createTestApplication} from './runtime-fixture.js';

async function project(t: test.TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-editions-')));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const dataDir = join(cwd, 'state-root'), home = join(cwd, 'user');
  return {cwd, dataDir, home};
}

test('history preserves reversions, deduplicates repeated observations across hosts and refuses corrupted text', async t => {
  const {dataDir} = await project(t), a = new AssetHistory(dataDir), b = new AssetHistory(dataDir);
  const name = 'techne/count', id = 'program:' + name;
  await Promise.all([a.program(name, 'one', 'Write'), b.program(name, 'one', 'Write')]);
  await Promise.all([a.program(name, 'two', 'Edit'), a.program(name, 'one', 'Edit')]);
  const versions = await b.list(id);
  assert.deepEqual(versions.map(v => v.revision), ['one', 'two', 'one'].map(programDigest));
  assert.match(await versions[0]!.diff(), /-two[\s\S]*\+one/);
  const blobs = join(dataDir, 'asset-history', 'content');
  assert.equal((await readdir(blobs)).length, 2);
  await writeFile(join(blobs, programDigest('two') + '.gz'), await readFile(join(blobs, programDigest('one') + '.gz')));
  await assert.rejects(versions[0]!.diff(), /damaged/);
});

test('project launch and reopening join observed skills and installed tools without bundling history into the skill', async t => {
  const {cwd, home, dataDir} = await project(t);
  const folder = join(cwd, '.logox', 'skills', 'public', 'ops', 'example');
  await mkdir(folder, {recursive: true});
  await writeFile(join(folder, 'SKILL.md'), '---\nname: example\ndescription: Read the notes.\n---\nSee notes.md.');
  const config = await loadConfig(cwd, {}, {}, cwd, home);
  for (const version of [1, 2]) {
    await writeFile(join(folder, 'notes.md'), 'Version ' + version);
    const app = await createTestApplication({cwd, config, dataDir, env: {}, resourceOptions: {home, boundary: cwd}, authPath: join(home, 'auth.json')});
    try {
      const list = app.surfaces.workbenchHistory!;
      const tool = await list('tool:Read');
      assert.equal(tool.length, 1);
      assert.equal(tool[0]!.revision, toolRevision('Read'));
      assert.ok(tool[0]!.files.includes('interface.json'));
      if (import.meta.url.endsWith('.js')) assert.ok(tool[0]!.files.includes('ReadTool.ts'));
      assert.deepEqual(await list('tool:mcp:example:Read'), []);
      const editions = await list('skill:project:example');
      assert.equal(editions.length, version);
      assert.deepEqual(await list('skill:user:example'), []);
      if (version === 2) assert.match(await editions[0]!.diff(), /notes.md[\s\S]*-Version 1[\s\S]*\+Version 2/);
    } finally {await app.close();}
  }
  assert.deepEqual((await readdir(folder)).sort(), ['SKILL.md', 'notes.md']);
});

test('real writes, a failed edit and Script invocations retain only observed program sources, not invocation data', async t => {
  const {cwd, home, dataDir} = await project(t);
  const engine = new PermissionEngine(cwd, 'creative');
  t.after(() => engine.dispose());
  const tools = new Tools(cwd, undefined, engine, {home, dataDir});
  tools.setRegistry(new ToolRegistry(cwd, home, undefined, true));
  const context: ActorContext = {sessionId: 'test', ownerId: 'techne', activityId: 'work', history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {throw Error('Unexpected question');}, async permission() {return false;}};
  const call = (name: string, args: object) => tools.execute({id: name, name, arguments: JSON.stringify(args)}, context);
  const file = join(cwd, '.logox', 'programs', 'run.js');
  const source = 'return input;\r\n';
  assert.equal((await call('Write', {file_path: file, content: source})).isError, false);
  const run = await call('Script', {description: 'Check independent program usage', code: 'return use("run", "private-input");'});
  assert.equal(run.isError, false, run.text);
  assert.equal(run.toolRevision, toolRevision('Script'));
  const first = (await tools.history.list('program:run'))[0]!;
  assert.equal(first.revision, run.programRuns?.[0]?.revision);
  assert.doesNotMatch(await first.diff(), /private-input/);
  assert.ok((await call('Edit', {file_path: file, old_string: 'missing', new_string: 'foo'})).isError);
  assert.equal((await tools.history.list('program:run')).length, 1);
  assert.equal((await call('Write', {file_path: file, content: 'return 2;'})).isError, false);
  assert.equal((await tools.history.list('program:run')).length, 2);
  const skill = join(cwd, '.logox', 'skills', 'techne', 'ops', 'count', 'SKILL.md');
  assert.equal((await call('Write', {file_path: skill, content: '---\nname: count\ndescription: Count items\n---\nRead guide.md.'})).isError, false);
  assert.equal((await call('Write', {file_path: join(skill, '..', 'guide.md'), content: 'Count with care.'})).isError, false);
  const packages = await tools.history.list('skill:project:count');
  assert.equal(packages.length, 2);
  assert.match(await packages[0]!.diff(), /guide.md[\s\S]*\+Count with care/);
});
