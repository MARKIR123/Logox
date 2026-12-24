import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {palette} from '../src/tui/appearance/theme.js';
import {Sea} from '../src/tui/retro/sea.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const page = () => Number.parseInt(palette.bg.slice(1), 16);
/** How far a colour is from the empty page. */
const light = (color: number) => [16, 8, 0].reduce((sum, shift) => sum + Math.abs((color >> shift & 255) - (page() >> shift & 255)), 0);

test('the air over the horizon is lit by the moon or the sun: brightest near it, night again far from it, in every size', () => {
  for (const theme of ['moonlight', 'morning']) for (const width of [50, 60, 100, 168, 230]) {
    applyThemePreset(theme, 'retro-modern');
    const markX = Math.round(width * 0.78) - 8, markY = 6, sea = new Sea({width, height: 60, mark: 'light', markX, markY}), pixels = sea.paint(5200);
    const above = Array.from({length: width}, (_, x) => light(pixels[(markY + 15) * width + x]!)), left = above.slice(0, markX - 6), name = `${theme} ${width}`;
    assert.ok(left.every((value, x) => !x || value >= left[x - 1]! - 3), `${name}: it only grows toward the light, ${left.join(' ')}`);
    assert.ok(left.at(-1)! > left[0]! * 2.5, `${name}: ${left[0]} far, ${left.at(-1)} near`);
    const high = light(pixels[markY * width]!), low = light(pixels[(markY + 15) * width]!);
    assert.ok(high <= low, `${name}: the air lies on the water`);
  }
});

test('the light in the air stands still: only the water and the breath of the moon move', () => {
  const sea = new Sea({width: 120, height: 60, mark: 'light', markX: 86, markY: 6}), one = sea.paint(0).slice(0, 120 * 22), two = sea.paint(6600).slice(0, 120 * 22);
  for (let y = 0; y < 22; y++) for (let x = 0; x < 30; x++) assert.equal(one[y * 120 + x], two[y * 120 + x], `${x},${y}`);
});
