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
import {imageReferences, loadReferencedImages, pastedImageFile} from '../src/context/images.js';
import {imageLinkAt, layoutInput} from '../src/tui/input/editor.js';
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
  assert.equal(t.push('\x1b'), '');
  assert.ok(t.pending);
  assert.equal(t.flushHold(), '\x1b');
  assert.equal(t.flushHold(), '');
  assert.equal(t.pending, false);
  assert.equal(t.push('\x1b'), '');
  assert.equal(t.push(record(66, 98, 1).slice(1)), 'b');
  assert.equal(t.flushHold(), '');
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
  const attachments = [{start: 4, number: 3}];
  assert.deepEqual(await imageReferences(text, dir, attachments), [join(dir, 'image-3.png'), png, join(dir, 'gone.png')]);
  const images = await loadReferencedImages(text, dir, attachments);
  assert.deepEqual(images, [
    {data: Buffer.from('pasted').toString('base64'), mimeType: 'image/png', path: join(dir, 'image-3.png')},
    {data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png', path: png}]);
  assert.equal(await loadReferencedImages('no images here [Image #3]'), undefined);
  assert.deepEqual(inputMessage(text, {ownerId: 'logox', inputKind: 'human'}, images).images, images);
  assert.equal('images' in inputMessage(text, {ownerId: 'techne', source: 'logox', inputKind: 'director'}, images), false);
  assert.deepEqual(storedImages({message: {role: 'user', text, images: images!}}), images);
});

test('a typed tag with a real file is plain text; only the inserted occurrence is linked and sent', async t => {
  const sessionId = 'pasted-' + process.pid + '-' + Date.now();
  const projectRoot = tmpdir(), dir = pastedImageDir(projectRoot, sessionId);
  await mkdir(dir, {recursive: true});
  t.after(() => rm(join(dir, '..'), {recursive: true, force: true}));
  const file = join(dir, 'image-2.png');
  await writeFile(file, pngjs.PNG.sync.write({width: 4, height: 2, data: Buffer.alloc(32, 200)} as never));
  assert.equal(pastedImageFile(dir, 2), file);
  assert.equal(pastedImageFile(dir, 5), undefined);
  const text = '看 [Image #2] 和 [Image #2]';
  const attachments = [{start: text.lastIndexOf('['), number: 2}];
  assert.equal(await loadReferencedImages(text, dir), undefined);
  assert.equal(await loadReferencedImages(text, dir, [{start: 1, number: 2}]), undefined);
  assert.deepEqual(await imageReferences(text, dir, attachments), [file]);
  const input = layoutInput({text, cursor: 0, attachments}, 80);
  assert.equal(imageLinkAt(input, 0, 4), undefined);
  assert.equal(imageLinkAt(input, 0, 18), 2);
  const store = new RuntimeStore();
  store.message(sessionId, 'logox', 'user', text, {inputKind: 'human', source: 'direct', attachments});
  const rows = buildStageRows(store.getSnapshot(), sessionId, 'logox', 100, {}, null, {}, undefined, {projectRoot});
  const actions = rows.flatMap(row => row.hits ?? []).filter(hit => hit.action.kind === 'open_image');
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.action.imageNumber, 2);
  assert.equal(rows.map(row => row.text).join('\n').split('[Image #2]').length, 3);
  assert.doesNotMatch(rows.map(row => row.text).join('\n'), /Click to enlarge/);
});
