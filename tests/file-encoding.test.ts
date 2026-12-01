import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {chmod, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeEdit} from '../src/tools/EditTool/EditTool.js';
import {executeRead} from '../src/tools/ReadTool/ReadTool.js';
import {executeWrite} from '../src/tools/WriteTool/WriteTool.js';
import {Snapshots} from '../src/tools/snapshots.js';
import {atomicWrite} from '../src/tools/atomic-write.js';
import {decodeText, encodeText} from '../src/tools/file-encoding.js';

async function fixture(t: TestContext, content?: Buffer | string, name = 'target.txt') {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'logox-encoding-')));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = join(directory, name);
  if (content !== undefined) await writeFile(file, content);
  const snapshots = new Snapshots(join(directory, 'snapshots'));
  const signal = new AbortController().signal;
  return {
    directory, file, snapshots,
    edit: (old_string: string, new_string: string, replace_all = false) => executeEdit({file_path: file, old_string, new_string, replace_all}, file, snapshots, 'round', signal),
    write: (content: string) => executeWrite({file_path: file, content}, file, snapshots, 'round', signal),
    read: () => executeRead({file_path: file}, file),
    bytes: () => readFile(file),
    files: async () => (await readdir(directory)).filter(name => name !== 'snapshots').sort(),
  };
}

const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
const utf16be = (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);

test('UTF-16LE with BOM is read, edited and written back as UTF-16LE with its BOM and CRLF', async t => {
  const f = await fixture(t, utf16le('héllo 世界\r\nline2\r\nend\r\n'));
  assert.equal((await f.read()).text, '1: héllo 世界\n2: line2\n3: end\n4: ');
  const result = await f.edit('line2\nend', 'ligne2\nfin\n😀');
  assert.match(result.text, /UTF-16LE encoding kept/);
  assert.deepEqual(await f.bytes(), utf16le('héllo 世界\r\nligne2\r\nfin\r\n😀\r\n'));
  await f.snapshots.undo(['round']);
  assert.deepEqual(await f.bytes(), utf16le('héllo 世界\r\nline2\r\nend\r\n'));
});

test('UTF-16BE with BOM round-trips', async t => {
  const f = await fixture(t, utf16be('alpha\nbeta 雪\n'));
  assert.equal((await f.read()).text, '1: alpha\n2: beta 雪\n3: ');
  await f.edit('beta 雪', 'gamma 月');
  assert.deepEqual(await f.bytes(), utf16be('alpha\ngamma 月\n'));
});

test('UTF-16 fallback matchers work on the decoded text', async t => {
  const f = await fixture(t, utf16le('say “hi”\n'));
  await f.edit('say "hi"', 'say "yo"');
  assert.deepEqual(await f.bytes(), utf16le('say “yo”\n'));
});

// 你好 = C4E3 BAC3, 世界 = CAC0 BDE7, 地球 = B5D8 C7F2
const gbk = (...codes: number[]) => Buffer.from(codes);

test('a GBK file is read as text, edited and written back in GBK', async t => {
  const f = await fixture(t, Buffer.concat([gbk(0xc4, 0xe3, 0xba, 0xc3), Buffer.from('\r\n'), gbk(0xca, 0xc0, 0xbd, 0xe7), Buffer.from(' ok\r\n')]));
  assert.equal((await f.read()).text, '1: 你好\n2: 世界 ok\n3: ');
  const result = await f.edit('世界', '地球');
  assert.match(result.text, /GB18030 encoding kept/);
  assert.deepEqual(await f.bytes(), Buffer.concat([gbk(0xc4, 0xe3, 0xba, 0xc3), Buffer.from('\r\n'), gbk(0xb5, 0xd8, 0xc7, 0xf2), Buffer.from(' ok\r\n')]));
});

test('GB18030 four-byte characters and supplementary characters encode and decode', () => {
  assert.deepEqual(encodeText('😀', 'gb18030', false), gbk(0x94, 0x39, 0xfc, 0x36));
  for (const text of ['你好，世界！', '€ café ǖ 㐀 ¥', 'mixed ASCII 😀 and 汉字\r\n', '𠀀𪚥']) {
    const bytes = encodeText(text, 'gb18030', false);
    assert.equal(decodeText(bytes).text, text, text);
  }
  assert.throws(() => encodeText('\ud800', 'gb18030', false), /unpaired surrogate/);
});

test('GBK edits insert new characters, including four-byte ones', async t => {
  const f = await fixture(t, Buffer.concat([gbk(0xc4, 0xe3, 0xba, 0xc3), Buffer.from(' x\n')]));
  await f.edit('x', 'y 😀 ǖ');
  assert.equal(decodeText(await f.bytes()).text, '你好 y 😀 ǖ\n');
});

test('Write keeps the encoding and BOM of an existing file, and writes new files as UTF-8', async t => {
  const f = await fixture(t, utf16le('old\n'));
  await f.write('new 世界\r\n');
  assert.deepEqual(await f.bytes(), utf16le('new 世界\r\n'));
  const g = await fixture(t, Buffer.concat([gbk(0xc4, 0xe3), Buffer.from('\n')]));
  await g.write('世界\n');
  assert.deepEqual(await g.bytes(), Buffer.concat([gbk(0xca, 0xc0, 0xbd, 0xe7), Buffer.from('\n')]));
  const h = await fixture(t, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('old\n')]));
  await h.write('new 世界\n');
  assert.deepEqual(await h.bytes(), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('new 世界\n')]));
  const fresh = await fixture(t);
  await fresh.write('新 file\n');
  assert.deepEqual(await fresh.bytes(), Buffer.from('新 file\n'));
});

test('a UTF-8 BOM and CRLF survive an Edit', async t => {
  const f = await fixture(t, '﻿a\r\nb\r\n');
  await f.edit('b', 'c\nd');
  assert.deepEqual(await f.bytes(), Buffer.from('﻿a\r\nc\r\nd\r\n'));
});

test('binary files and bytes that are neither UTF-8 nor GB18030 are refused untouched', async t => {
  const binary = await fixture(t, Buffer.from([0x50, 0x4b, 0x00, 0x03, 0x04]));
  await assert.rejects(binary.edit('PK', 'x'), /Binary files are not supported/);
  await assert.rejects(binary.read(), /Binary files are not supported/);
  assert.deepEqual(await binary.bytes(), Buffer.from([0x50, 0x4b, 0x00, 0x03, 0x04]));
  const bad = await fixture(t, Buffer.from([0x61, 0x81, 0x20, 0x62]));
  await assert.rejects(bad.edit('a', 'x'), /not valid UTF-8 or GB18030/);
  const nul16 = await fixture(t, Buffer.from('a\0b\0', 'latin1'));
  await assert.rejects(nul16.edit('a', 'x'), /Binary files/);
  const odd = await fixture(t, Buffer.from([0xff, 0xfe, 0x61]));
  await assert.rejects(odd.edit('a', 'x'), /not valid UTF-16/);
});

test('an Edit leaves no temporary file behind, in the directory or next to the target', async t => {
  const f = await fixture(t, 'one\n');
  await f.edit('one', 'two');
  assert.deepEqual(await f.files(), ['target.txt']);
  assert.equal(await readFile(f.file, 'utf8'), 'two\n');
});

test('atomic write keeps the permission bits of the file it replaces', {skip: process.platform === 'win32'}, async t => {
  const f = await fixture(t, '#!/bin/sh\necho a\n');
  await chmod(f.file, 0o750);
  await f.edit('echo a', 'echo b');
  assert.equal((await stat(f.file)).mode & 0o777, 0o750);
  assert.equal(await readFile(f.file, 'utf8'), '#!/bin/sh\necho b\n');
});

test('atomic write refuses a symbolic link target and leaves both the link and its target alone', async t => {
  const f = await fixture(t, 'real\n', 'real.txt');
  const link = join(f.directory, 'link.txt');
  try {await symlink(f.file, link);} catch {t.skip('symbolic links are not permitted here'); return;}
  await assert.rejects(atomicWrite(link, Buffer.from('x'), {durable: true}), /Refusing to write through a symbolic link/);
  await assert.rejects(executeEdit({file_path: link, old_string: 'real', new_string: 'fake'}, link, f.snapshots, 'round'), /symbolic link/);
  assert.equal(await readFile(f.file, 'utf8'), 'real\n');
  assert.equal(await readFile(link, 'utf8'), 'real\n');
  assert.deepEqual(await f.snapshots.undo(['round']), []);
});

test('when the replace keeps failing on a locked target the bytes are written in place and the temporary file is removed', async t => {
  const f = await fixture(t, 'before\n');
  let temporary = '';
  const locked = async (from: string) => {temporary = from; throw Object.assign(new Error('locked'), {code: 'EBUSY'});};
  await atomicWrite(f.file, Buffer.from('after\n'), {durable: true, replace: locked});
  assert.match(temporary, /target\.txt\.tmp\.\d+\.[0-9a-f]+$/);
  assert.equal(await readFile(f.file, 'utf8'), 'after\n');
  assert.deepEqual(await f.files(), ['target.txt']);
});

test('a replace failure that in-place writing cannot cure is reported and cleans up', async t => {
  const f = await fixture(t, 'before\n');
  const broken = async () => {throw Object.assign(new Error('disk gone'), {code: 'EIO'});};
  await assert.rejects(atomicWrite(f.file, Buffer.from('after\n'), {durable: true, replace: broken}), /disk gone/);
  assert.equal(await readFile(f.file, 'utf8'), 'before\n');
  assert.deepEqual(await f.files(), ['target.txt']);
});

test('atomic write creates a new file and missing parent directories', async t => {
  const f = await fixture(t);
  const nested = join(f.directory, 'a', 'b', 'new.txt');
  await atomicWrite(nested, Buffer.from('hi'), {durable: true});
  assert.equal(await readFile(nested, 'utf8'), 'hi');
  assert.deepEqual(await readdir(join(f.directory, 'a', 'b')), ['new.txt']);
});

test('existing guards still fire: missing file, multiple matches, no match', async t => {
  const f = await fixture(t, 'a\na\n');
  await assert.rejects(f.edit('a', 'b'), /Multiple matches found/);
  await assert.rejects(f.edit('zzz', 'b'), /No match found for old_string; please re-read file/);
  await rm(f.file);
  await assert.rejects(f.edit('a', 'b'), /File not found/);
});
