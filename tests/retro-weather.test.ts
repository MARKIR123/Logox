import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {markArt} from '../src/tui/retro/mark.js';
import {retroStart} from '../src/tui/retro/start.js';
import {Snow, weatherAt} from '../src/tui/retro/weather.js';
import type {StartModel} from '../src/tui/timeline/start-shell.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour).getTime();
const model: StartModel = {version: '9.9.9', info: ['Logox'], recent: [{sessionId: 's1', title: 'Tide clock', status: 'Completed', when: '2h ago'}]};

test('it snows every Christmas, never outside winter, and most days are clear', () => {
  let winter = 0, snow = 0;
  for (let year = 2026; year < 2046; year++) {
    for (const day of [24, 25, 26]) assert.equal(weatherAt(at(year, 12, day)), 'snow');
    for (let month = 3; month <= 11; month++) for (const day of [1, 9, 17, 28]) assert.equal(weatherAt(at(year, month, day)), 'clear');
    for (const month of [1, 2]) for (let day = 1; day <= 28; day++) {winter++; if (weatherAt(at(year, month, day)) === 'snow') snow++;}
  }
  assert.ok(snow / winter > 0.17 && snow / winter < 0.33, String(snow / winter));
});

test('one day has one weather, at whatever hour the page is opened', () => {
  for (let day = 1; day <= 28; day++) for (const hour of [0, 7, 23]) assert.equal(weatherAt(at(2027, 1, day, hour)), weatherAt(at(2027, 1, day)));
});

test('snow settles slowly, stays where it lies, and leaves the light of the name free', () => {
  const width = 132, height = 92, art = markArt('full'), markX = 20, markY = 12, page = 0x0B1226;
  const snow = new Snow({width, height, horizon: markY + 16, day: false, art, markX, markY, ledges: [{x: 14, y: 60, width: 104}]});
  const lain = (ms: number) => {const pixels = new Int32Array(width * height).fill(page); snow.paint(pixels, 0, ms); return pixels;};
  const count = (pixels: Int32Array) => pixels.reduce((sum, color) => sum + Number(color !== page), 0);
  const [now, later, long] = [lain(0), lain(75_000), lain(3_600_000)];
  assert.ok(count(now) < count(later) && count(later) < count(long), [now, later, long].map(count).join(' '));
  assert.ok(now.every((color, i) => color === page || long[i] !== page), 'nothing that lies there goes away');
  assert.deepEqual(lain(3_600_000), long);
  // Nothing piles up in the place of the moon: at most a few flakes pass.
  let passing = 0;
  for (let y = 0; y < 16; y++) for (let x = -5; x <= 5; x++) if (long[(markY + y) * width + markX + Math.round(art.lightX) + x] !== page) passing++;
  assert.ok(passing < 12, String(passing));
});

test('the page keeps its size, its words and its hits in the snow, and without motion it stands still', () => {
  for (const [width, height] of [[28, 9], [60, 17], [98, 27], [168, 46], [230, 60]] as const) for (const motion of [true, false]) {
    const draw = (now: number) => {
      const frame = retroStart(model, {width, height, now, pointer: null, motion})!;
      return {hits: frame.hits, rows: Array.from({length: height}, (_, y) => frame.lines[y]!.map(part => ({...part})))};
    };
    const snowy = draw(at(2026, 12, 24)), clear = draw(at(2026, 7, 1)), name = `${width}x${height}`;
    assert.deepEqual(snowy.hits, clear.hits, name);
    const words = (rows: typeof snowy.rows) => rows.map(row => row.map(part => part.text).join('').replace(/▄/g, ' '));
    assert.deepEqual(words(snowy.rows), words(clear.rows), name);
    if (!motion) assert.deepEqual(draw(at(2026, 12, 24) + 5000).rows, snowy.rows, name);
  }
});

test('a hand brushes the snow off where it passes, the snow falls into the water, and later it lies there again', () => {
  const width = 132, height = 92, art = markArt('full'), markX = 20, markY = 12, page = 0x0B1226, top = markY - 1, HOUR = 3_600_000;
  const plan = {width, height, horizon: markY + 16, day: false, art, markX, markY, ledges: [{x: 14, y: 60, width: 104}]};
  const touched = new Snow(plan), left = new Snow(plan);
  const both = (time: number, hand?: {x: number; y: number}) => [touched, left].map((snow, i) => {
    const pixels = new Int32Array(width * height).fill(page); snow.paint(pixels, time, HOUR, i ? undefined : hand); return pixels;
  }) as [Int32Array, Int32Array];
  const differ = ([a, b]: [Int32Array, Int32Array], from: number, to: number) => {let sum = 0; for (let i = from * width; i < to * width; i++) sum += Number(a[i] !== b[i]); return sum;};
  // A hand that rests on the name changes nothing.
  let time = 0;
  for (; time < 500; time += 33) assert.equal(differ(both(time, {x: 30, y: top}), 0, height), 0);
  for (let x = 32; x < 118; x += 4, time += 33) both(time, {x, y: top});
  assert.ok(differ(both(time), 0, markY + 16) > 30, 'the name is bare where the hand passed');
  assert.equal(differ(both(time), 58, 61), 0, 'the edge of the glass kept its snow');
  let sank = 0;
  for (const end = time + 6000; time < end; time += 33) sank = Math.max(sank, differ(both(time), markY + 16, 58));
  assert.ok(sank > 5, 'it falls into the water');
  assert.equal(differ(both(time), markY + 16, height), 0, 'and is gone there');
  assert.ok(differ(both(time), 0, markY + 2) > 15, 'the name is still bare');
  for (const end = time + 60_000; time < end; time += 1000) both(time);
  assert.equal(differ(both(time), 0, height), 0, 'then it is as if nobody had been there');
});

test('without motion a hand does not disturb the snow', () => {
  const now = at(2026, 12, 24), draw = (x: number | null) => {
    const frame = retroStart(model, {width: 168, height: 46, now, pointer: x === null ? null : {x, y: 6}, motion: false})!;
    return Array.from({length: 46}, (_, y) => frame.lines[y]!.map(part => ({...part})));
  };
  const still = draw(null); draw(40);
  assert.deepEqual(draw(120), still);
});
