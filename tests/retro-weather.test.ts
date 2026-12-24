import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyUiSettings, uiSettings, weatherChoices} from '../src/config/ui-settings.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {Aurora} from '../src/tui/retro/aurora.js';
import {markArt} from '../src/tui/retro/mark.js';
import {retroStart} from '../src/tui/retro/start.js';
import {Rain} from '../src/tui/retro/rain.js';
import {Snow} from '../src/tui/retro/snow.js';
import {weatherAt} from '../src/tui/retro/weather.js';
import type {StartModel} from '../src/tui/timeline/start-shell.js';

const before = {name: activeTheme(), family: activeThemeFamily(), ui: uiSettings()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {applyUiSettings(before.ui); setActiveTheme(before.name, before.family); applyTheme();});

const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour).getTime();
const model: StartModel = {version: '9.9.9', info: ['Logox'], recent: [{sessionId: 's1', title: 'Tide clock', status: 'Completed', when: '2h ago'}]};

test('weather follows the season: snow at Christmas and in winter, rain outside it, northern lights rarely and in the dark months, and most days are clear', () => {
  const seen = {clear: 0, rain: 0, snow: 0, aurora: 0}, winter = {all: 0, snow: 0}, warm = {all: 0, rain: 0};
  for (let year = 2026; year < 2066; year++) {
    for (const day of [24, 25, 26]) assert.equal(weatherAt(at(year, 12, day)), 'snow');
    for (let month = 1; month <= 12; month++) for (let day = 1; day <= 28; day++) {
      const weather = weatherAt(at(year, month, day)); seen[weather]++;
      if (month <= 2) {winter.all++; winter.snow += Number(weather === 'snow'); assert.notEqual(weather, 'rain');}
      if (month >= 3 && month <= 11) {warm.all++; warm.rain += Number(weather === 'rain'); assert.notEqual(weather, 'snow');}
      if (month >= 4 && month <= 9) assert.notEqual(weather, 'aurora');
    }
  }
  const all = seen.clear + seen.rain + seen.snow + seen.aurora, within = (share: number, low: number, high: number) => assert.ok(share > low && share < high, `${share} ${JSON.stringify(seen)}`);
  within(seen.clear / all, 0.68, 0.78); within(winter.snow / winter.all, 0.2, 0.3); within(warm.rain / warm.all, 0.2, 0.3); within(seen.aurora / all, 0.01, 0.04);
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

test('the page keeps its size, its words and its hits in any weather, and without motion it stands still', () => {
  const now = at(2026, 7, 1);
  for (const [width, height] of [[28, 9], [60, 17], [98, 27], [168, 46], [230, 60]] as const) for (const motion of [true, false]) {
    const draw = (weather: typeof weatherChoices[number], time = now) => {
      applyUiSettings({...before.ui, weather});
      const frame = retroStart(model, {width, height, now: time, pointer: null, motion})!;
      return {hits: frame.hits, rows: Array.from({length: height}, (_, y) => frame.lines[y]!.map(part => ({...part})))};
    };
    const words = (rows: ReturnType<typeof draw>['rows']) => rows.map(row => row.map(part => part.text).join('').replace(/▄/g, ' ')), clear = draw('clear');
    for (const weather of ['rain', 'snow', 'aurora'] as const) {
      const other = draw(weather), name = `${weather} ${width}x${height}`;
      assert.deepEqual(other.hits, clear.hits, name);
      assert.deepEqual(words(other.rows), words(clear.rows), name);
      assert.notDeepEqual(other.rows, clear.rows, name);
      if (!motion) assert.deepEqual(draw(weather, now + 5000).rows, other.rows, name);
    }
  }
});

test('a chosen weather wins over the day, and northern lights stay away from the morning', () => {
  const pixels = (weather: typeof weatherChoices[number], now: number) => {applyUiSettings({...before.ui, weather}); return Array.from(retroStart(model, {width: 168, height: 46, now, pointer: null, motion: false})!.lines, row => row.map(part => ({...part})));};
  const christmas = at(2026, 12, 25);
  assert.deepEqual(pixels('auto', christmas), pixels('snow', christmas));
  assert.notDeepEqual(pixels('clear', christmas), pixels('snow', christmas));
  applyThemePreset('morning', 'retro-modern');
  assert.deepEqual(pixels('aurora', christmas), pixels('clear', christmas));
});

test('it stays dry under a hand, and a hand on the water leaves rings', () => {
  const width = 132, height = 92, art = markArt('full'), plan = {width, height, horizon: 60, day: false, art, markX: 20, markY: 44, ledges: []}, page = 0x0B1226;
  const open = new Rain(plan), kept = new Rain(plan), x = 30, y = 20;
  const paint = (rain: Rain, time: number, hand?: {x: number; y: number}) => {const pixels = new Int32Array(width * height).fill(page); rain.paint(pixels, time, time, hand); return pixels;};
  const box = (a: Int32Array, b: Int32Array, y0: number, y1: number, x0 = x - 4, x1 = x + 4) => {let sum = 0; for (let j = y0; j < y1; j++) for (let i = x0; i <= x1; i++) sum += Number(Math.abs((a[j * width + i]! & 255) - (b[j * width + i]! & 255)) > 14); return sum;};
  const wet = [0, 0], last: (Int32Array | undefined)[] = [undefined, undefined];
  for (let time = 0; time < 12_000; time += 33) [open, kept].forEach((rain, i) => {
    const pixels = paint(rain, time, i ? {x, y} : undefined);
    if (last[i] && time > 1500) wet[i]! += box(pixels, last[i]!, y + 1, y + 10);
    last[i] = pixels;
  });
  assert.ok(wet[0]! > 40 && wet[1]! < wet[0]! * 0.5, wet.join(' '));
  let rings = 0;
  for (let time = 12_000, i = 0; i < 30; i++, time += 33) rings += box(paint(open, time), paint(kept, time, {x: 40 + i, y: 80}), 74, 87, 38, 74);
  assert.ok(rings > 60, String(rings));
});

test('northern lights leave the moon as it is and give the water only a breath of their colour', () => {
  const width = 132, height = 92, art = markArt('full'), markX = 20, markY = 24, horizon = markY + 16, page = 0x0B1226, pixels = new Int32Array(width * height).fill(page);
  new Aurora({width, height, horizon, day: false, art, markX, markY, ledges: []}).paint(pixels, 20_000, 0);
  const green = (at: number) => (pixels[at]! >> 8 & 255) - (page >> 8 & 255), most = (from: number, to: number) => {let top = 0; for (let at = from * width; at < to * width; at++) top = Math.max(top, green(at)); return top;};
  assert.ok(green((markY + 7) * width + markX + Math.round(art.lightX)) < 16);
  assert.ok(most(0, horizon) > 40 && most(0, horizon) < 150, String(most(0, horizon)));
  assert.ok(most(horizon, height) < most(0, horizon) / 2, String(most(horizon, height)));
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
