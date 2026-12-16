import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeEdit} from '../src/tools/EditTool/EditTool.js';
import {executeWrite} from '../src/tools/WriteTool/WriteTool.js';
import {Snapshots} from '../src/tools/snapshots.js';
import * as record from '../src/tools/WriteTool/record.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'file-change-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const snapshots = new Snapshots(join(root, 'snapshots'));
  const file = join(root, 'example.txt');
  const write = (path: string, content: string, overwrite = false) => executeWrite({file_path: path, content, overwrite}, path, snapshots);
  const edit = (old_string: string, new_string: string) => executeEdit({file_path: file, old_string, new_string, replace_all: true}, file, snapshots);
  return {file, other: join(root, 'other', 'example.txt'), write, edit};
}

test('identical Write arguments under different parents retain separate facts, never the previous file', async t => {
  const {file, other, write} = await fixture(t);
  await writeFile(file, 'private\nshared\n');
  const content = 'visible\nshared\n';
  const replaced = await write(file, content);
  const created = await write(other, content);
  await writeFile(file, 'changed again');
  assert.ok(replaced.facts?.file);
  assert.equal(replaced.text, 'Overwritten.');
  assert.equal(created.text, 'Created.');
  const saved = JSON.stringify(replaced.facts.file);
  assert.doesNotMatch(saved, /private|shared/);
  const change = record.fileChangeSchema.parse(JSON.parse(saved));
  assert.equal(change.path, file);
  assert.equal(change.kind, 'overwrite');
  assert.deepEqual(change.stats, {added: 1, removed: 1});
  assert.deepEqual(change.hunks?.[0]?.lines, ['-…', '+visible']);
  assert.deepEqual(created.facts?.file, {kind: 'create', path: other, stats: {added: 2, removed: 0}});
});

test('Edit keeps actual replacement count and pre/post line numbers, not a later matching line', async t => {
  const {file, edit} = await fixture(t);
  const before = 'next\r\nold\r\nprivate\r\nold\r\n';
  await writeFile(file, Buffer.from('\ufeff' + before, 'utf16le'));
  const result = await edit('old', 'next\nsecond');
  assert.ok(result.facts?.file);
  assert.match(result.text, /Applied 2 replacements.*UTF-16LE/);
  assert.equal((await readFile(file)).toString('utf16le'), '\ufeff' + before.replaceAll('old', 'next\r\nsecond'));
  await rm(file);
  const saved = JSON.stringify(result.facts.file);
  assert.doesNotMatch(saved, /private/);
  const change = record.fileChangeSchema.parse(JSON.parse(saved));
  assert.equal(change.replacements, 2);
  assert.equal(change.kind, 'edit');
  assert.deepEqual(change.stats, {added: 4, removed: 2});
  assert.deepEqual(change.hunks?.map(h => [h.oldStart, h.newStart, h.lines]), [[2, 2, ['-old', '+next', '+second']], [4, 5, ['-old', '+next', '+second']]]);
});

test('Edit counts changed lines separately from matches, including a targeted edit deep in a large file', async t => {
  const {file, edit} = await fixture(t);
  await writeFile(file, 'prefix\n'.repeat(100000) + 'old old\n');
  const result = await edit('old', 'new');
  assert.deepEqual(result.facts?.file?.stats, {added: 1, removed: 1});
  assert.equal(result.facts.file.replacements, 2);
  assert.equal(result.facts.file.hunks?.[0]?.newStart, 100001);
});

test('a deletion before a duplicate line stays anchored to the selected span', () => {
  const change = record.recordEdit('a', 'same\nsame\n', [{start: 0, end: 5}], '');
  assert.equal(change.hunks?.[0]?.oldStart, 1);
  assert.deepEqual(change.hunks?.[0]?.lines, ['-same']);
});

test('a line-ending-only overwrite never reports no changes for a different byte stream', async t => {
  const {file, write} = await fixture(t);
  await writeFile(file, 'original\r\n');
  const result = await write(file, 'original\n');
  assert.equal(result.facts?.file?.kind, 'overwrite');
  assert.notDeepEqual(result.facts.file.stats, {added: 0, removed: 0});
});

test('an Edit preview omits sensitive inline context and identifies the actual fallback match', async t => {
  const {file, edit} = await fixture(t);
  await writeFile(file, 'private foo(‘abc’) tail\n');
  const result = await edit("foo('abc')", "foo('xyz')");
  assert.match(result.text, /Applied .*matched after/);
  assert.deepEqual(result.facts?.file?.hunks?.[0]?.lines, ['-…foo(‘abc’)…', '+…foo(‘xyz’)…']);
});

test('unavailable comparisons stay unknown; preview limits do not change successful writes or overwrite guards', async t => {
  const {file, write} = await fixture(t);
  await writeFile(file, Buffer.of(0, 1, 2));
  const binary = await write(file, 'old\n');
  assert.equal(binary.facts?.file?.kind, 'overwrite');
  assert.equal(binary.facts.file.stats, undefined);
  const long = await write(file, 'x'.repeat(30000));
  assert.equal(long.facts?.file?.truncated, true);
  assert.ok(JSON.stringify(long.facts).length < 20000);
  await assert.rejects(write(file, ''), /Not written/);
  assert.equal((await readFile(file)).length, 30000);
  const large = await write(file, 'long\n'.repeat(100000), true);
  assert.equal(large.facts?.file?.kind, 'overwrite');
  assert.equal(large.facts.file.stats, undefined);
  const before = 'x'.repeat(140000) + '\n';
  const counted = record.withScriptStats(large.facts.file, before, before + 'line\n');
  assert.deepEqual(counted.stats, {added: 1, removed: 0});
  assert.equal(counted.hunks, undefined);
  assert.equal(record.withScriptStats(binary.facts.file, undefined, before).stats, undefined);
});
