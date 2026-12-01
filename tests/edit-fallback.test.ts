import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeEdit} from '../src/tools/EditTool/EditTool.js';
import {executeRead} from '../src/tools/ReadTool/ReadTool.js';
import {Snapshots} from '../src/tools/snapshots.js';
import {stripLineNumbers} from '../src/tools/EditTool/matchers.js';

async function fixture(t: TestContext, content: string | Buffer) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'logox-edit-fallback-')));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = join(directory, 'target.txt');
  await writeFile(file, content);
  const snapshots = new Snapshots(join(directory, 'snapshots'));
  const edit = (old_string: string, new_string: string, replace_all = false, owner?: string) =>
    executeEdit({file_path: file, old_string, new_string, replace_all}, file, snapshots, 'round', new AbortController().signal, owner);
  return {file, snapshots, edit, text: () => readFile(file, 'utf8')};
}

test('quote fallback matches straight quotes against curly quotes and keeps the file quote style in new_string', async t => {
  const f = await fixture(t, 'He said “hello” to O’Brien.\nnext\n');
  const result = await f.edit('He said "hello" to O\'Brien.', 'He said "bye" to O\'Brien.');
  assert.match(result.text, /\(matched after normalising quotes and typographic characters\)/);
  assert.equal(await f.text(), 'He said “bye” to O’Brien.\nnext\n');
});

test('quote fallback also reads typographic dashes and non-breaking spaces; new_string is not rewritten for them', async t => {
  const f = await fixture(t, 'range 1–5 and a b\n');
  await f.edit('range 1-5 and a b', 'range 1-9 and a b');
  assert.equal(await f.text(), 'range 1-9 and a b\n');
});

test('quote fallback refuses two matches and says why', async t => {
  const before = '“x”\nmid\n“x”\n';
  const f = await fixture(t, before);
  await assert.rejects(f.edit('"x"', '"y"'), /No match found for old_string exactly; 2 places match after normalising quotes/);
  assert.equal(await f.text(), before);
});

test('an exact match is never replaced by a fallback match elsewhere', async t => {
  const f = await fixture(t, '“a” and "a"\n');
  const result = await f.edit('"a"', '"b"');
  assert.doesNotMatch(result.text, /matched after/);
  assert.equal(await f.text(), '“a” and "b"\n');
});

test('line-number prefixes copied from Read output are stripped from old_string and new_string', async t => {
  const f = await fixture(t, 'alpha\n  beta()\n  gamma()\nomega\n');
  const read = await executeRead({file_path: f.file}, f.file);
  const shown = read.text.split('\n').slice(1, 3).join('\n');
  assert.equal(shown, '2:   beta()\n3:   gamma()');
  const result = await f.edit(shown, '2:   beta(1)\n3:   gamma(1)');
  assert.match(result.text, /\(matched after removing Read line-number prefixes\)/);
  assert.equal(await f.text(), 'alpha\n  beta(1)\n  gamma(1)\nomega\n');
});

test('line-number prefix forms: arrow, tab, bare colon, and a trailing newline', async () => {
  assert.equal(stripLineNumbers('7→foo\n8→bar'), 'foo\nbar');
  assert.equal(stripLineNumbers('7\tfoo\n8\t\n9\tbar\n'), 'foo\n\nbar\n');
  assert.equal(stripLineNumbers('7: foo\n8:'), 'foo\n');
});

test('line-number prefixes are not stripped unless every line has one and the numbers count up', async t => {
  assert.equal(stripLineNumbers('1: a\n3: b'), undefined);
  assert.equal(stripLineNumbers('1: a\nb'), undefined);
  assert.equal(stripLineNumbers('1:a'), undefined);
  const f = await fixture(t, 'foo\nbar\n');
  await assert.rejects(f.edit('1: foo\n3: bar', 'x'), /No match found/);
});

test('trailing-whitespace fallback matches whole lines and writes the new text', async t => {
  const f = await fixture(t, 'keep\na = 1  \nb = 2\t\nkeep\n');
  const result = await f.edit('a = 1\nb = 2', 'a = 10\nb = 20');
  assert.match(result.text, /\(matched after ignoring trailing whitespace\)/);
  assert.equal(await f.text(), 'keep\na = 10\nb = 20\nkeep\n');
});

test('trailing-whitespace fallback works the other way and keeps CRLF', async t => {
  const f = await fixture(t, 'keep\r\na = 1\r\nb = 2\r\nkeep\r\n');
  await f.edit('a = 1  \nb = 2   \n', 'a = 3\nb = 4\n');
  assert.equal(await f.text(), 'keep\r\na = 3\r\nb = 4\r\nkeep\r\n');
});

test('trailing-whitespace fallback refuses ambiguity', async t => {
  const before = 'x = 1  \ny\nx = 1\t\ny\n';
  const f = await fixture(t, before);
  await assert.rejects(f.edit('x = 1\ny', 'z'), /2 places match after ignoring trailing whitespace/);
  assert.equal(await f.text(), before);
});

test('indentation fallback re-indents new_string by the same delta (spaces)', async t => {
  const f = await fixture(t, 'class A {\n    run() {\n        if (ok) {\n            go();\n        }\n    }\n}\n');
  const result = await f.edit('if (ok) {\n    go();\n}', 'if (ok) {\n    go();\n    stop();\n}');
  assert.match(result.text, /\(matched after adjusting indentation\)/);
  assert.equal(await f.text(), 'class A {\n    run() {\n        if (ok) {\n            go();\n            stop();\n        }\n    }\n}\n');
});

test('indentation fallback re-indents with tabs, keeps blank lines and CRLF', async t => {
  const f = await fixture(t, 'a\r\n    foo() {\r\n\r\n        bar();\r\n    }\r\nz\r\n');
  await f.edit('foo() {\n\n    bar();\n}', 'foo() {\n\n    baz();\n}');
  assert.equal(await f.text(), 'a\r\n    foo() {\r\n\r\n        baz();\r\n    }\r\nz\r\n');
  const g = await fixture(t, '\t\tfoo();\n\t\tbar();\n');
  await g.edit('foo();\nbar();', 'foo();\nbaz();\nqux();');
  assert.equal(await g.text(), '\t\tfoo();\n\t\tbaz();\n\t\tqux();\n');
});

test('indentation fallback needs identical relative indentation and refuses a new_string it cannot shift', async t => {
  const before = '    if (a) {\n      b();\n    }\n';
  const f = await fixture(t, before);
  await assert.rejects(f.edit('if (a) {\n    b();\n}', 'x'), /No match found/);
  await assert.rejects(f.edit('  if (a) {\n    b();\n  }', 'y\n}'), /No match found/);
  assert.equal(await f.text(), before);
});

test('indentation fallback refuses two matching blocks', async t => {
  const before = '  if (a) {\n    b();\n  }\nmid\n\tif (a) {\n\t  b();\n\t}\n';
  const f = await fixture(t, before);
  await assert.rejects(f.edit('if (a) {\n  b();\n}', 'z'), /2 places match after adjusting indentation/);
  assert.equal(await f.text(), before);
});

test('escape fallback turns literal \\n and \\t in old_string and new_string into real characters', async t => {
  const f = await fixture(t, 'start\nfoo\n\tbar\nend\n');
  const result = await f.edit('foo\\n\\tbar', 'foo\\n\\tbaz\\n\\tqux');
  assert.match(result.text, /\(matched after unescaping literal \\n and \\t\)/);
  assert.equal(await f.text(), 'start\nfoo\n\tbaz\n\tqux\nend\n');
});

test('escape fallback keeps a replacement that already has real newlines, and never touches an escaped backslash', async t => {
  const f = await fixture(t, 'one\ntwo\n');
  await f.edit('one\\ntwo', 'say("a\\n")\nnext');
  assert.equal(await f.text(), 'say("a\\n")\nnext\n');
  const g = await fixture(t, 'a\\\\nb\n');
  await assert.rejects(g.edit('a\\\\n\\nb', 'x'), /No match found/);
});

test('replace_all uses only fallbacks that cannot widen the match set', async t => {
  const quoted = await fixture(t, 'say “hi”\nand “hi”\n');
  await quoted.edit('"hi"', '"yo"', true);
  assert.equal(await quoted.text(), 'say “yo”\nand “yo”\n');
  const escaped = await fixture(t, 'a\nb\nx\na\nb\n');
  await escaped.edit('a\\nb', 'c', true);
  assert.equal(await escaped.text(), 'c\nx\nc\n');
  const trimmed = await fixture(t, 'a  \nb\nx\na  \nb\n');
  await assert.rejects(trimmed.edit('a\nb', 'c', true), /No match found/);
  const indented = await fixture(t, '  if (a) {\n    b();\n  }\n');
  await assert.rejects(indented.edit('if (a) {\n  b();\n}', 'c', true), /No match found/);
});

test('replace_all with a fallback refuses matches that differ in the file', async t => {
  const before = '“x”\n„x“\n';
  const f = await fixture(t, before);
  await assert.rejects(f.edit('"x"', '"y"', true), /No match found/);
  const g = await fixture(t, '“x” “x”\n‹x›\n');
  await g.edit('"x"', '"y"', true);
  assert.equal(await g.text(), '“y” “y”\n‹x›\n');
});

test('no fallback matches: the original actionable error remains', async t => {
  const f = await fixture(t, 'one\n');
  await assert.rejects(f.edit('two', 'x'), error => error instanceof Error && error.message === 'No match found for old_string; please re-read file');
});

test('a peer-modified file still reports the peer, even when a fallback would have matched', async t => {
  const f = await fixture(t, 'a “q” b\nline\n');
  f.snapshots.observe(f.file, await readFile(f.file), 'techne');
  const before = await readFile(f.file);
  await f.snapshots.apply(f.file, before, Buffer.from('a “q” b\nline changed\n'), 'peer-round', new AbortController().signal, 'kalon');
  await assert.rejects(f.edit('a "q" b', 'z', false, 'techne'), /file was updated by kalon since your last read/);
});

test('the unseen-lines guard applies to a fallback match', async t => {
  const f = await fixture(t, 'one\na “q” b\nthree\n');
  f.snapshots.observe(f.file, await readFile(f.file), 'techne');
  await writeFile(f.file, 'one\na “q” b!\nthree\n');
  await assert.rejects(f.edit('a "q" b!', 'z', false, 'techne'), /Not edited: lines 2 of .* changed since you last saw them/);
  assert.equal(await f.text(), 'one\na “q” b!\nthree\n');
});
