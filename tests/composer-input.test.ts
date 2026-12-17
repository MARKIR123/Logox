import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {pastedImageDir} from '../src/kernel/scratchpad.js';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Win32InputTranslator, win32InputModeWanted} from '../src/tui/terminal/win32-input.js';
import {clipboardInsertText, pastedImagePath, stagePastedImage} from '../src/tui/terminal/clipboard.js';
import pngjs from 'pngjs';
import {imageReferences, loadReferencedImages, pastedImageFile, pastedImageNumbers} from '../src/context/images.js';
import {imageTagAt} from '../src/tui/input/editor.js';
import {imageSettled} from '../src/tui/terminal/image-source.js';
import {pastedImageLines} from '../src/tui/timeline/image-thumb.js';
import {inputMessage, storedImages} from '../src/runtime/provenance.js';

// Ink keeps its key parser off the package exports; load it by path (tests run from `dist/`, the project root is the cwd).
const {default: parseKeypress} = await import(pathToFileURL(join(process.cwd(), 'node_modules/ink/build/parse-keypress.js')).href) as
  {default: (input: string) => {name: string; shift: boolean}};
const record = (vk: number, uc: number, down: 0 | 1, cs = 0, rc = 1) => `\x1b[${vk};0;${uc};${down};${cs};${rc}_`;

test('win32 input records translate to the VT keys Ink parses, Shift+Enter included', () => {
  const t = new Win32InputTranslator();
  assert.equal(t.push(record(65, 97, 1) + record(65, 97, 0)), 'a');
  assert.equal(t.push(record(13, 13, 1)), '\r');
  const shiftEnter = t.push(record(16, 0, 1, 0x10) + record(13, 13, 1, 0x10));
  assert.equal(shiftEnter, '\x1b[13;2u');
  const key = parseKeypress(shiftEnter);
  assert.equal(key.name, 'return');
  assert.equal(key.shift, true);
  assert.equal(t.push(record(13, 10, 1, 0x08)), '\x1b[13;5u');
  assert.equal(t.push(record(67, 3, 1, 0x08)), '\x03');
  assert.equal(t.push(record(38, 0, 1)), '\x1b[A');
  assert.equal(t.push(record(37, 0, 1, 0x10)), '\x1b[1;2D');
  assert.equal(t.push(record(46, 0, 1)), '\x1b[3~');
  assert.equal(t.push(record(8, 8, 1)), '\x7f');
  assert.equal(t.push(record(9, 9, 1, 0x10)), '\x1b[Z');
  assert.equal(t.push(record(27, 27, 1)), '\x1b');
  assert.equal(t.push(record(0x51, 0x4e2d, 1)), '中');
  // AltGr (RightAlt + synthesized LeftCtrl) produces text, not a binding.
  assert.equal(t.push(record(81, 64, 1, 0x01 | 0x08)), '@');
  assert.equal(t.push(record(65, 97, 1, 0, 3)), 'aaa');
});

test('win32 translation passes VT replies through and reassembles records split across reads', () => {
  const t = new Win32InputTranslator();
  assert.equal(t.push('\x1b[<0;10;5M'), '\x1b[<0;10;5M');
  assert.equal(t.push('\x1b[I'), '\x1b[I');
  const whole = record(66, 98, 1);
  assert.equal(t.push(whole.slice(0, 7)), '');
  assert.equal(t.push(whole.slice(7)), 'b');
  // A surrogate pair arrives as two records.
  assert.equal(t.push(record(0, 0xd83d, 1) + record(0, 0xde00, 1)), '😀');
  // A paste re-encoded as VK_PACKET records keeps its bracketed-paste markers and line breaks.
  const packet = (text: string) => [...text].map(char => record(231, char.charCodeAt(0), 1)).join('');
  assert.equal(t.push(packet('\x1b[200~a\rb\x1b[201~')), '\x1b[200~a\rb\x1b[201~');
});

test('win32 input mode is only wanted on native Windows hosts', () => {
  assert.equal(win32InputModeWanted('linux', {}), false);
  assert.equal(win32InputModeWanted('win32', {}), true);
  assert.equal(win32InputModeWanted('win32', {LOGOX_WIN32_INPUT_MODE: '0'}), false);
  assert.equal(win32InputModeWanted('win32', {TERM_PROGRAM: 'vscode', TERM_PROGRAM_VERSION: '6.0.0'}), false);
  assert.equal(win32InputModeWanted('win32', {TERM_PROGRAM: 'vscode', TERM_PROGRAM_VERSION: '1.96.0'}), true);
});

test('pasted images become numbered [Image #N] tags in the session pasted-image directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-paste-'));
  const pasted = join(dir, 'pasted');
  const png = join(dir, 'shot.png');
  await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const first = await clipboardInsertText({kind: 'image', path: png}, pasted);
  assert.match(first, /^\[Image #\d+\]$/);
  const n = Number(/\d+/.exec(first)![0]);
  assert.equal(await clipboardInsertText({kind: 'text', text: 'a\r\nb'}, pasted), 'a\nb');
  assert.equal(await clipboardInsertText({kind: 'files', paths: [png, join(dir, 'my notes.txt')]}, pasted), `[Image #${n + 1}] "${join(dir, 'my notes.txt')}"`);
  // A clipboard capture written inside the directory is moved, not copied.
  const capture = join(pasted, 'paste-x.png');
  await writeFile(capture, 'bytes');
  assert.equal(await stagePastedImage(capture, pasted), `[Image #${n + 2}]`);
  assert.deepEqual((await readdir(pasted)).sort(), [`image-${n}.png`, `image-${n + 1}.png`, `image-${n + 2}.png`].sort());
  assert.equal(pastedImagePath(` "${png}" `), png);
  assert.equal(pastedImagePath(join(dir, 'missing.png')), null);
  assert.equal(pastedImagePath('look at shot.png'), null);
});

test('human input carries the images it references, Actor data never does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-refs-'));
  const png = join(dir, 'a.png');
  await writeFile(png, Buffer.from('png-bytes'));
  await writeFile(join(dir, 'image-3.png'), Buffer.from('pasted'));
  const text = `see [Image #3] and [image: ${png}] and [image: ${png}] and [Image #9] and [image: ${join(dir, 'gone.png')}] and [image: ${join(dir, 'x.txt')}]`;
  assert.deepEqual(await imageReferences(text, dir), [join(dir, 'image-3.png'), png, join(dir, 'gone.png')]);
  const images = await loadReferencedImages(text, dir);
  assert.deepEqual(images, [
    {data: Buffer.from('pasted').toString('base64'), mimeType: 'image/png', path: join(dir, 'image-3.png')},
    {data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png', path: png}]);
  assert.equal(await loadReferencedImages('no images here [Image #3]'), undefined);
  assert.deepEqual(inputMessage(text, {ownerId: 'logox', inputKind: 'human'}, images).images, images);
  assert.equal('images' in inputMessage(text, {ownerId: 'techne', source: 'logox', inputKind: 'director'}, images), false);
  assert.deepEqual(storedImages({message: {role: 'user', text, images: images!}}), images);
});

test('[Image #N] tags resolve to pasted files, read as chips in the composer and preview in the timeline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-tags-'));
  const file = join(dir, 'image-2.png');
  await writeFile(file, pngjs.PNG.sync.write({width: 4, height: 2, data: Buffer.alloc(32, 200)} as never));
  assert.deepEqual(pastedImageNumbers('a [Image #2] b [Image #2] [Image #5]'), [2, 5]);
  assert.equal(pastedImageFile(dir, 2), file);
  assert.equal(pastedImageFile(dir, 5), undefined);
  assert.equal(pastedImageFile(join(dir, 'none'), 2), undefined);
  // A click lands on a grapheme index; any index inside the tag names it.
  const draft = '看 [Image #2] x';
  assert.equal(imageTagAt(draft, 2), 2);
  assert.equal(imageTagAt(draft, 11), 2);
  assert.equal(imageTagAt(draft, 12), undefined);
  assert.equal(imageTagAt(draft, 0), undefined);
  await imageSettled(file);
  const lines = pastedImageLines('look [Image #2] and [Image #5]', dir, 'm1', 80);
  const targets = lines.flatMap(line => line.target ? [line.target.action] : []);
  assert.ok(targets.length > 0, 'the thumbnail is a click target');
  assert.ok(targets.every(action => action.kind === 'open_image' && action.value === file), 'a click opens the pasted file in the lightbox');
  assert.deepEqual(lines[0]!.segments?.map(segment => segment.text), ['[Image #2]']);
});

test('a human message with [Image #N] shows a clickable thumbnail in the timeline', async () => {
  const sessionId = 'pasted-' + process.pid + '-' + Date.now();
  const projectRoot = tmpdir(), dir = pastedImageDir(projectRoot, sessionId);
  try {
    await mkdir(dir, {recursive: true});
    const file = join(dir, 'image-1.png');
    await writeFile(file, pngjs.PNG.sync.write({width: 4, height: 2, data: Buffer.alloc(32, 120)} as never));
    await imageSettled(file);
    const store = new RuntimeStore();
    store.message(sessionId, 'logox', 'user', 'what is this [Image #1]', {inputKind: 'human', source: 'direct'});
    const rows = buildStageRows(store.getSnapshot(), sessionId, 'logox', 100, {}, null, {}, undefined, {projectRoot});
    assert.ok(rows.some(row => row.text.includes('[Image #1]') && !row.hits?.length), 'the message text keeps the tag');
    assert.ok(rows.some(row => row.hits?.some(hit => hit.action.kind === 'open_image' && hit.action.value === file)), 'the thumbnail opens the lightbox');
  } finally {await rm(join(dir, '..'), {recursive: true, force: true});}
});
