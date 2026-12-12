import assert from 'node:assert/strict';
import test from 'node:test';
import {loadCritterSymbols, type CritterSymbol} from '../src/tui/theater/critter-art.js';
import {stepSymbol, stillSymbol, symbolBitmap, symbolFrames} from '../src/tui/theater/critter-symbols.js';

test('sleep starts a z every twelve ticks, keeps three slots and fades older z pixels', () => {
  const sleep = (age: number) => symbolFrames('z', age, true);
  assert.deepEqual([0, 11, 12, 23, 24, 36, 60].map(t => sleep(t).length), [1, 1, 2, 2, 3, 3, 3]);
  const steady = sleep(35);
  assert.deepEqual(steady.map(frame => frame.slot), [0, 1, 2]);
  assert.ok(steady[0]!.y < steady[1]!.y && steady[1]!.y < steady[2]!.y);
  assert.ok(steady[0]!.opacity < steady[1]!.opacity && steady[1]!.opacity < steady[2]!.opacity);
  assert.equal(sleep(36).at(-1)?.slot, 0, 'reuse the released slot');
  assert.deepEqual(new Set(Array.from({length: 36}, (_, t) => sleep(t)[0]!.opacity)), new Set([1, 0.75, 0.5, 0.25]));
  assert.notEqual(sleep(4)[0]!.x, sleep(8)[0]!.x);
});

test('heart pops on frame zero, rises over two rows with a wobble and disappears', () => {
  const heart = (age: number) => symbolFrames('heart', age, true)[0]!;
  assert.ok(heart(0).y < heart(1).y);
  for (let tick = 2; tick < 10; tick++) assert.ok(heart(tick).y < heart(tick - 1).y);
  const rise = heart(1).y - heart(9).y;
  assert.ok(rise >= 2 && rise <= 3);
  assert.ok(heart(3).x > 0 && heart(5).x < 0);
  assert.ok(heart(9).opacity < heart(0).opacity);
  assert.deepEqual(symbolFrames('heart', 10, true), []);
});

test('notes alternate, sparks blink, sweat slides, and status marks hold then fade', () => {
  const notes = symbolFrames('note', 8, true);
  assert.deepEqual(notes.map(frame => frame.lane), [-1, 1]);
  assert.ok(notes[0]!.y < notes[1]!.y);
  assert.deepEqual(symbolFrames('spark', 2, true), []);
  assert.equal(symbolFrames('spark', 3, true).length, 1);
  assert.ok(symbolFrames('sweat', 9, true)[0]!.y > symbolFrames('sweat', 0, true)[0]!.y);
  assert.ok(symbolFrames('sweat', 9, true)[0]!.beside);
  for (const mark of ['question', 'exclaim'] as const) {
    // Held while the actor waits on the person: full strength, a hop every 12 ticks, never fading.
    assert.ok(symbolFrames(mark, 0, true)[0]!.y < symbolFrames(mark, 3, true)[0]!.y, mark);
    assert.equal(symbolFrames(mark, 600, true)[0]!.opacity, 1, mark);
    assert.equal(symbolFrames(mark, 12, true)[0]!.y, symbolFrames(mark, 0, true)[0]!.y, mark);
    assert.deepEqual(symbolFrames(mark, 30, true, 20), [], 'gone at once when the wait ends');
    assert.equal(stepSymbol({kind: mark, since: 0}, undefined, 40), undefined);
  }
  for (const mark of ['check', 'cross'] as const) {
    assert.ok(symbolFrames(mark, 0, true)[0]!.y < symbolFrames(mark, 3, true)[0]!.y, mark);
    assert.equal(symbolFrames(mark, 5, true)[0]!.opacity, 1, mark);
    assert.ok(symbolFrames(mark, 12, true)[0]!.opacity < 1, mark);
    assert.deepEqual(symbolFrames(mark, 15, true), [], mark);
  }
});

test('motion off holds a single opaque icon and finishing a note preserves only its emitted particles', () => {
  for (const symbol of Object.keys(loadCritterSymbols()) as CritterSymbol[]) {
    assert.deepEqual(symbolFrames(symbol, 0, false), stillSymbol);
    assert.deepEqual(symbolFrames(symbol, 85, false), stillSymbol);
  }
  const song = stepSymbol(undefined, 'note', 20)!;
  const stopped = stepSymbol(song, undefined, 28)!;
  assert.equal(stopped.stopped, 28);
  assert.deepEqual(symbolFrames('note', 14, true, stopped.stopped! - song.since).map(frame => frame.slot), [1]);
  assert.equal(stepSymbol(stepSymbol(undefined, 'z', 1), undefined, 42), undefined, 'waking clears the z stream');
  const pet = stepSymbol(undefined, 'heart', 5, 123)!;
  assert.equal(stepSymbol(pet, 'heart', 7, 123), pet);
  assert.equal(stepSymbol(pet, 'heart', 7, 456)?.since, 7, 'another click starts a new heart');
});

test('fade blends toward the background and reuses its palette frame across positions', () => {
  const art = {glyph: 'z', palette: {h: '#eeeeee'}, rows: ['.h']};
  const full = symbolBitmap(art, '#888888', 1);
  const faint = symbolBitmap(art, '#888888', 0.25);
  assert.deepEqual(full.pixels, [null, '#eeeeee']);
  assert.deepEqual(faint.pixels, [null, '#a2a2a2']);
  assert.equal(symbolBitmap(art, '#888888', 0.25), faint);
  assert.equal(symbolBitmap(art, '#ffffff', 1), full);
});
