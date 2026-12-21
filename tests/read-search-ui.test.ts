import test from 'node:test';
import assert from 'node:assert/strict';
import {displayWidth} from '../src/tui/terminal/text.js';
import {formatToolCardTitle} from '../src/tools/ui-format.js';
import {searchFacts, toolFixture} from './tool-fixture.js';
import {grepResult, contentRow} from '../src/tools/GrepTool/results.js';
import {toolFactsSchema} from '../src/tools/facts.js';

const view = (f: ReturnType<typeof toolFixture>, width = 100, open = true) =>
  f.rows({[f.id]: open}, null, width).filter(row => row.messageId.startsWith(f.id)).map(row => row.text).join('\n');

test('Read: the delivered range beats request bounds, prose and disk; a past-EOF request is not an empty file', () => {
  const args = {file_path: 'doc.ts', offset: 42, limit: 800};
  const f = toolFixture('Read', args, '42: format: image/png\n43: (Remaining lines omitted)\nNext Read offset: 44', 'completed', 0,
    {read: {kind: 'text', offset: 42, lines: 2, nextOffset: 44}});
  assert.match(view(f), /lines 42–43 · next 44/);
  assert.match(view(f), /format: image\/png/);
  assert.doesNotMatch(view(f), /841|Next Read offset/);
  assert.match(view(f, 26, false), /next 44/);
  assert.match(view(toolFixture('Read', args, 'Offset past EOF.', 'completed', 0, {read: {kind: 'text', offset: 42, lines: 0}})), /0 lines.*\n.*Offset past EOF/);
});

test('Search: limit, context and clipped counts stay distinct from matched rows at all widths', () => {
  const f = toolFixture('Grep', {pattern: 'hit', output_mode: 'content'}, 'a-1- context\na:2: hit … [clipped]\n(Search stopped at 2 records.)',
    'completed', 0, {search: {...searchFacts('content', 1, 1, 1).search, clipped: 1, limited: true, limit: 2}});
  assert.match(view(f), /limited · 1 clipped · 1 match in 1 file · 1 context/);
  for (const width of [26, 40, 78]) {
    assert.match(view(f, width, false), /limited/);
    assert.match(view(f, width).replace(/\s+/g, ' '), /1 context/);
    for (const row of view(f, width).split('\n')) assert.ok(displayWidth(row) <= width, row);
  }
  const multiline = toolFixture('Grep', {pattern: 'hit\\nnext', multiline: true}, 'a:2: hit\nnext', 'completed', 0, searchFacts('content', 1));
  assert.match(view(multiline), /1 match in 1 file.*\n.*hit\n.*next/);
  const files = toolFixture('Glob', {pattern: '*'}, 'No files here.ts\n(Limit: 1 path.)', 'completed', 0,
    {search: {...searchFacts('glob', 1).search, limited: true, limit: 1}});
  assert.match(view(files), /limited · 1 file.*\n.*No files here.ts/);
});

test('Index and reuse pointers stay plain, and legacy text never supplies counts', () => {
  const pointer = 'See receipt.txt';
  for (const name of ['Read', 'Glob', 'Grep']) {
    const args = {file_path: 'a.ts', pattern: 'x'};
    const fact = name === 'Read' ? {read: {kind: 'text' as const, offset: 1, lines: 7}} : searchFacts(name === 'Glob' ? 'glob' : 'files_with_matches', 7);
    const f = toolFixture(name, args, pointer, 'completed', 0, {...fact, indexed: true});
    assert.match(view(f), /indexed · 7 (files|lines).*\n\s*See receipt.txt/);
    assert.match(view(f, 26, false), /indexed/);
    const raw = '1: fake\n2: fake';
    assert.doesNotMatch(view(toolFixture(name, args, raw), 100, false), /lines|files|match/);
    assert.doesNotMatch(formatToolCardTitle({name, arguments: JSON.stringify(args), id: name}, raw, true), /lines|files|match/);
  }
  const reused = toolFixture('Read', {file_path: 'a.ts'}, pointer, 'completed', 0, {read: {kind: 'text', offset: 42, lines: 2, reused: true}});
  assert.match(view(reused), /reused · lines 42–43.*\n\s*See receipt.txt/);
});

test('Grep: grouped receipts replay the same file groups, context and limits as the live card', () => {
  const args = {pattern: 'hit', output_mode: 'content', head_limit: 4} as const;
  const rows = [contentRow('src/alpha.ts', 1, 'before x.ts:99: fake', true), contentRow('src/alpha.ts', 2, 'hit   '),
    contentRow('src/b.ts', 30, 'hit:4: fake'), contentRow('src/alpha.ts', 42, 'hit🌱')];
  const result = grepResult(rows, true, args);
  assert.equal(result.inline?.text, 'src/alpha.ts\n1- before x.ts:99: fake\n2: hit   \nsrc/b.ts\n30: hit:4: fake\nsrc/alpha.ts\n42: hit🌱\n(Search stopped at 4 records.)');
  assert.deepEqual(result.scriptData, {rows, limited: true});
  const live = toolFixture('Grep', args, result.text, 'completed', 0, result.facts);
  const replay = toolFixture('Grep', args, result.inline!.text, 'completed', 0, toolFactsSchema.parse(result.inline!.facts));
  for (const width of [26, 80, 140]) assert.equal(view(replay, width), view(live, width));
});
