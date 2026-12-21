import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, open, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeRead} from '../src/tools/ReadTool/ReadTool.js';
import {Snapshots} from '../src/tools/snapshots.js';
import {Tools} from '../src/tools/tools.js';
import type {ActorContext} from '../src/actors/ensemble.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {snapshotFiles, restoreCandidates} from '../src/context/file-restore.js';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-read-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = join(root, 'log.jsonl');
  const snapshots = new Snapshots(join(root, 'snapshots'));
  const tools = new Tools(root, undefined, new PermissionEngine(root, 'creative'), {home: root, snapshots});
  const actor: ActorContext = {sessionId: 's', ownerId: 'techne', activityId: 'a', signal: new AbortController().signal, history: [],
    say() {}, report() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {return false;}};
  const call = (name: string, args: unknown) => ({id: name, name, arguments: JSON.stringify({file_path: file, ...args as object})});
  return {file, snapshots, tools, actor, call};
}

test('real Read reaches a large JSONL tail without observing the file, restoring it or permitting writes', async t => {
  const {file, snapshots, tools, actor, call} = await fixture(t);
  const chunk = Buffer.from(('"' + 'x'.repeat(1021) + '"\n').repeat(1024));
  const handle = await open(file, 'w');
  try {
    for (let i = 0; i < 32; i++) await handle.writeFile(chunk);
    await handle.writeFile('{"note":"现场🌱"}\r\n{"end":true}\n');
  } finally {await handle.close();}
  const read = call('Read', {offset: 32769, limit: 1});
  const result = await tools.execute(read, actor);
  assert.equal(result.text, '32769: {"note":"现场🌱"}\nNext Read offset: 32770');
  assert.deepEqual(result.scriptData, {lines: ['{"note":"现场🌱"}'], nextOffset: 32770});
  assert.deepEqual(result.facts?.read, {kind: 'text', offset: 32769, lines: 1, nextOffset: 32770});
  assert.equal((await snapshots.views.watchShell('techne', 's', 'a')).size, 0);
  const candidates = restoreCandidates([{role: 'assistant', text: '', toolCalls: [read]},
    {role: 'tool', callId: read.id, name: 'Read', text: result.text, isError: false, read: result.facts!.read!}], '', () => true, () => false);
  assert.deepEqual(await snapshotFiles(candidates, 3000), {files: [], reads: []});
  assert.match((await tools.execute(call('Edit', {old_string: 'true', new_string: 'false'}), actor)).text, /32 MiB/);
  assert.match((await tools.execute(call('Write', {content: 'short', overwrite: true}), actor)).text, /32 MiB/);
  assert.deepEqual((await executeRead({file_path: file, offset: 32770}, file)).scriptData, {lines: ['{"end":true}', '']});
  assert.equal((await executeRead({file_path: file, offset: 32772}, file)).text, 'Offset past EOF.');
});

test('large pages keep whole lines and skip an arbitrarily long preceding line', async t => {
  const {file} = await fixture(t);
  const handle = await open(file, 'w');
  try {
    await handle.writeFile('\uFEFF' + 'x'.repeat(65532) + '🌱\r\n');
    const chunk = Buffer.alloc(1024 * 1024, 120);
    for (let i = 0; i < 32; i++) await handle.writeFile(chunk);
    await handle.writeFile('\n结尾');
  } finally {await handle.close();}
  const page = await executeRead({file_path: file}, file);
  assert.deepEqual(page.scriptData, {lines: ['x'.repeat(65532) + '🌱'], nextOffset: 2});
  await assert.rejects(executeRead({file_path: file, offset: 2}, file), /exceeds 256 KiB at line 2/);
  assert.equal((await executeRead({file_path: file, offset: 3}, file)).text, '3: 结尾');
});

test('old views do not reread growing files; streaming respects encodings, page limits and cancellation', async t => {
  const {file, snapshots} = await fixture(t);
  await writeFile(file, 'small');
  await executeRead({file_path: file}, file, snapshots, 'techne', 's', 'a');
  const handle = await open(file, 'r+');
  try {
    await handle.truncate(33 * 1024 * 1024);
    for (const head of [Buffer.from('\uFEFF首行\r\n', 'utf16le'), Buffer.from('\uFEFF首行\r\n', 'utf16le').swap16(), Buffer.from('cad7d0d00d0a', 'hex')]) {
      const chunk = Buffer.alloc(65536, 120);
      head.copy(chunk);
      await handle.write(chunk, 0, chunk.length, 0);
      assert.equal((await executeRead({file_path: file, limit: 1}, file)).text, '1: 首行\nNext Read offset: 2');
    }
  } finally {await handle.close();}
  await assert.rejects(executeRead({file_path: file}, file, undefined, undefined, undefined, undefined, undefined, AbortSignal.abort()), {name: 'AbortError'});
  assert.ok(await snapshots.views.collect('techne', 's', undefined, 'a'));
  assert.equal(await snapshots.views.collect('techne', 's', undefined, 'a'), null);
});

test('large binary and oversized image are not returned as text', async t => {
  const {file} = await fixture(t);
  for (const path of [file, file + '.png']) {
    await writeFile(path, 'first\n');
    const handle = await open(path, 'r+');
    try {await handle.truncate(33 * 1024 * 1024);} finally {await handle.close();}
    await assert.rejects(executeRead({file_path: path, limit: 1}, path), path === file ? /Binary/ : /Image exceeds 10 MiB/);
  }
});
