import test from 'node:test';
import assert from 'node:assert/strict';
import {loadArt, spriteFrame} from '../src/tui/theater/art.js';

const ids = ['logox', 'techne', 'kalon', 'aletheia', 'automa', 'masked'];

test('each shipped art file has well-formed frames in all three sizes', () => {
  for (const id of ids) {
    const art = loadArt(id);
    assert.equal(art.id, id);
    assert.equal(loadArt(id), art);
    for (const size of Object.values(art.sizes)) {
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
