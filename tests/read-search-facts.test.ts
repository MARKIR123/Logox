import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeRead} from '../src/tools/ReadTool/ReadTool.js';
import {executeGlob} from '../src/tools/GlobTool/GlobTool.js';
import {executeGrep, type GrepArgs} from '../src/tools/GrepTool/GrepTool.js';
import {toolFactsSchema} from '../src/tools/facts.js';
import {contentRow, grepResult} from '../src/tools/GrepTool/results.js';

async function setup(t: TestContext, body: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-search-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = join(root, 'item.txt');
  await writeFile(file, body);
  const grep = (args: GrepArgs) => executeGrep(args, root, root, root);
  return {file, root, grep};
}

test('Read records only delivered lines, with a byte-budgeted continuation and no copied evidence', async t => {
  const first = '界'.repeat(87372);
  const {file} = await setup(t, first + '\n' + 'x'.repeat(80));
  const result = await executeRead({file_path: file}, file);
  assert.ok(Buffer.byteLength(result.text) <= 256 * 1024);
  assert.ok(result.text.endsWith('\nNext Read offset: 2'));
  assert.deepEqual(result.scriptData, {lines: [first], nextOffset: 2});
  assert.deepEqual(toolFactsSchema.parse(result.facts), {read: {kind: 'text', offset: 1, lines: 1, nextOffset: 2}});
  const last = await executeRead({file_path: file, offset: 2}, file);
  assert.deepEqual(last.facts?.read, {kind: 'text', offset: 2, lines: 1});
  const past = await executeRead({file_path: file, offset: 3}, file);
  assert.deepEqual(past.facts?.read, {kind: 'text', offset: 3, lines: 0});
  assert.equal(past.text, 'Offset past EOF.');
});

test('Read distinguishes an empty file from an actual blank line and captures image dimensions', async t => {
  const {file} = await setup(t, '');
  const empty = await executeRead({file_path: file}, file);
  assert.equal(empty.text, 'Empty file.');
  assert.deepEqual(empty.facts?.read, {kind: 'text', offset: 1, lines: 0});
  await writeFile(file, '\n');
  assert.equal((await executeRead({file_path: file, limit: 1}, file)).text, '1: \nNext Read offset: 2');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  await writeFile(file + '.gif', gif);
  const image = await executeRead({file_path: file + '.gif'}, file + '.gif');
  assert.deepEqual(toolFactsSchema.parse(image.facts).read, {kind: 'image', bytes: gif.length, mimeType: 'image/gif', width: 1, height: 1});
});

test('empty searches retain the requested mode and never invent hits', async t => {
  const {root, grep} = await setup(t, 'plain');
  for (const mode of ['glob', 'files_with_matches', 'count', 'content'] as const) {
    const result = mode === 'glob' ? await executeGlob({pattern: '*.ts'}, root, root) : await grep({pattern: 'absent', output_mode: mode});
    assert.equal(result.text, 'No matches found.');
    assert.deepEqual(toolFactsSchema.parse(result.facts).search, {mode, files: 0, matches: 0, context: 0, clipped: 0, limited: false, limit: mode === 'glob' ? 200 : 250});
  }
});

test('Grep counts multiline records once, excludes context and flags clipped rows without breaking Unicode', async t => {
  const {grep} = await setup(t, 'before\nneedle\nnext\n' + 'x'.repeat(1999) + '🌱suffix\n');
  const result = await grep({pattern: 'needle.*next', output_mode: 'content', multiline: true, '-C': 1});
  assert.match(result.text, /item.txt:2: needle\nnext/);
  assert.match(result.text, / … \[clipped\]$/);
  assert.ok(!/[\uD800-\uDFFF]/u.test(result.text));
  assert.deepEqual(toolFactsSchema.parse(result.facts).search, {mode: 'content', files: 1, matches: 1, context: 2, clipped: 1, limited: false, limit: 250});
});

test('Grep preserves trailing whitespace when that whitespace is the match', async t => {
  const {grep} = await setup(t, 'needle   \n');
  const result = await grep({pattern: ' +$', output_mode: 'content'});
  assert.equal(result.text, 'item.txt:1: needle   ');
  assert.deepEqual(result.scriptData, {limited: false, rows: [{path: 'item.txt', line: 1, text: 'needle   '}]});
});

test('Script data limits do not shorten the model evidence or change search facts', async t => {
  const {grep} = await setup(t, ('needle' + 'x'.repeat(2010) + '\n').repeat(140));
  const result = await grep({pattern: 'needle', output_mode: 'content'});
  assert.equal(result.text.split('\n').length, 140);
  assert.match(result.text, /item.txt:140: needle/);
  assert.deepEqual(result.facts?.search, {mode: 'content', files: 1, matches: 140, context: 0, clipped: 140, limited: false, limit: 250});
  const data = result.scriptData as {rows: {clipped: boolean; text: string}[]; limited: boolean};
  assert.equal(data.limited, true);
  assert.ok(data.rows.length > 0 && data.rows.length < 140);
  assert.ok(data.rows.every(row => row.clipped && row.text.length === 2000));
});

test('head_limit can stop on a context row; this is not an empty search', async t => {
  const {grep} = await setup(t, 'intro\nneedle\n');
  const result = await grep({pattern: 'needle', output_mode: 'content', '-B': 1, head_limit: 1});
  assert.equal(result.text, 'item.txt-1- intro\n(Search stopped at 1 record.)');
  assert.deepEqual(result.facts?.search, {mode: 'content', files: 1, matches: 0, context: 1, clipped: 0, limited: true, limit: 1});
});

test('Grep: repeat paths disappear only for unambiguous numbered inline content', async t => {
  const {grep} = await setup(t, 'hit\n\nhit   \n');
  const args = {pattern: 'hit', output_mode: 'content'} as const;
  const result = await grep({...args, '-C': 1});
  assert.equal(result.inline?.text, 'item.txt\n1: hit\n2- \n3: hit   ');
  assert.equal(result.text, 'item.txt:1: hit\nitem.txt-2- \nitem.txt:3: hit   ');
  for (const extra of [{'-n': false}, {multiline: true}, {head_limit: 1}]) {
    assert.equal((await grep({...args, ...extra})).inline?.text, undefined);
  }
  const hits = [contentRow('a', 1, 'hit'), contentRow('b', 2, 'hit')];
  assert.equal(grepResult(hits, false, args).inline?.text, undefined);
  for (const path of ['5: filename', '2- name', 'a\nb']) {
    assert.equal(grepResult([contentRow(path, 1, 'hit'), contentRow(path, 2, 'hit')], false, args).inline?.text, undefined);
  }
  const clipped = contentRow('a', 3, 'hit'.repeat(900));
  assert.equal(grepResult([...hits, clipped, clipped], false, args).inline?.text?.endsWith(' … [clipped]'), true);
});
