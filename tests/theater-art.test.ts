import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import pngjs from 'pngjs';
import {loadArt, spriteFrame} from '../src/tui/theater/art.js';

const ids = ['logox', 'techne', 'kalon', 'aletheia', 'automa', 'masked'];

test('each shipped art file has well-formed frames in all three sizes', () => {
  for (const id of ids) {
    const art = loadArt(id);
    assert.equal(art.id, id);
    assert.equal(loadArt(id), art);
    for (const size of Object.values(art.sizes)) {
      if (!size) continue;
      assert.ok(size.poses.idle);
      for (const pose of Object.values(size.poses)) for (const frame of pose.frames) {
        assert.equal(frame.length, size.height);
        for (const row of frame) {
          assert.equal(row.length, size.width);
          for (const character of row) assert.ok(character === '.' || Object.hasOwn(art.palette, character));
        }
      }
    }
  }
});

test('the PNG importer can generate optional area-sampled perch art using only the source palette and binary alpha', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-theater-art-'));
  try {
    const source = join(root, 'actor.png'), output = join(root, 'actor.json');
    const image = new pngjs.PNG({width: 4, height: 4});
    image.data.fill(0);
    for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) image.data.set([255, 0, 0, 255], (y! * 4 + x!) * 4);
    for (const [x, y] of [[1, 1], [2, 0], [0, 2], [1, 2]]) image.data.set([0, 0, 255, 255], (y! * 4 + x!) * 4);
    await writeFile(source, pngjs.PNG.sync.write(image));
    const importer = fileURLToPath(new URL('../../scripts/theater-art-from-png.mjs', import.meta.url));
    execFileSync(process.execPath, [importer, 'test', output, '2x2', '--perch-height=2', source]);
    const {palette, sizes} = JSON.parse(await readFile(output, 'utf8'));
    const {width, height, poses} = sizes.perch;
    assert.deepEqual([width, height], [2, 2]);
    const colorRows = (poses.idle.frames[0] as string[]).map(row => [...row].map(glyph => palette[glyph] ?? null));
    assert.deepEqual(colorRows, [['#ff0000', null], ['#0000ff', null]]);
    assert.deepEqual(spriteFrame(loadArt('techne'), 'perch', 'idle', 0), spriteFrame(loadArt('techne'), 'mini', 'idle', 0));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('missing poses use idle at the requested size', () => {
  const art = loadArt('automa');
  const idle = spriteFrame(art, 'tiny', 'idle', 0);
  assert.deepEqual(spriteFrame(art, 'tiny', 'bow', 0), idle);
  assert.equal(idle.pixels.length, idle.width * idle.height);
  assert.ok(idle.pixels.some(pixel => pixel === null));
  assert.ok(idle.pixels.some(pixel => pixel !== null));
});

test('mask tints are cached separately and replace the robe pixels', () => {
  const first = loadArt('masked', '#123456');
  const second = loadArt('masked', '#abcdef');
  assert.equal(first.palette.c, '#123456');
  assert.equal(second.palette.c, '#abcdef');
  assert.equal(loadArt('masked', '#123456'), first);
  assert.ok(spriteFrame(first, 'mini', 'idle', 0).pixels.includes('#123456'));
  assert.ok(spriteFrame(second, 'tiny', 'idle', 0).pixels.includes('#abcdef'));
});
