import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import type {CommandSuggestion} from '../src/tui/commands/completion.js';
import type {Backdrop} from '../src/tui/retro/glass.js';
import {retroMenu} from '../src/tui/retro/menu.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const items = (count: number): CommandSuggestion[] => Array.from({length: count}, (_, index) => {
  const label = `/cmd${String(index).padStart(2, '0')}`;
  return {label, description: index % 2 ? '让主题跟随终端的明暗，手动选过的主题不要被替换掉，也不要在夜里突然变亮' : 'Choose the model for this session and every member of the team that works in it',
    replacement: label, start: 0, end: 1, kind: 'command', execute: true} as CommandSuggestion;
});
/** A fixed seed: the same loud conversation behind the glass on every run. */
function backdrop(seed: number): Backdrop {
  const cells = new Map<string, {top: string; bottom: string; ink: string}>();
  let state = seed;
  const colour = () => {state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return '#' + (state >>> 8).toString(16).padStart(6, '0');};
  return (x, row) => {
    const key = x + ',' + row;
    if (!cells.has(key)) cells.set(key, {top: colour(), bottom: colour(), ink: colour()});
    return cells.get(key);
  };
}
const offer = (width: number, height: number) => {applyThemePreset('moonlight', 'retro-modern'); return {width, height, accent: palette.accent};};
const WIDTHS = [24, 40, 80, 132], HEIGHTS = [3, 5, 10, 18];

test('an offer too small for the sheet gives no layer', () => {
  for (const [width, height] of [[23, 18], [1, 1], [80, 2], [80, 0]] as const) assert.equal(retroMenu({items: items(5), selected: 0, query: '/'}, offer(width, height)), undefined, `${width}x${height}`);
  assert.equal(retroMenu({items: [], selected: 0, query: '/'}, offer(80, 18)), undefined);
});

test('the sheet lies inside the offer and rests on its bottom', () => {
  for (const width of WIDTHS) for (const height of HEIGHTS) for (const count of [1, 7, 20]) {
    const layer = retroMenu({items: items(count), selected: 0, query: '/'}, offer(width, height))!;
    assert.equal(layer.x, 0); assert.equal(layer.width, width);
    assert.ok(layer.y >= 0 && layer.height >= 2); assert.equal(layer.y + layer.height, height);
  }
});

test('a click on a drawn row picks the item written on it', () => {
  for (const width of WIDTHS) for (const height of HEIGHTS) for (const count of [1, 8, 9, 23]) for (const selected of [0, 1, Math.floor(count / 2), count - 2, count - 1]) {
    if (selected < 0 || selected >= count) continue;
    const list = items(count), layer = retroMenu({items: list, selected, query: '/'}, offer(width, height))!;
    const rows = layer.paint(backdrop(7), undefined).map(row => row.map(part => part.text).join(''));
    const picked: number[] = [];
    rows.forEach((row, index) => {
      const hit = layer.hit(3, layer.y + index);
      if (index === 0) {assert.equal(hit, undefined); return;}
      assert.ok(row.includes(list[hit!]!.label), `${width}x${height} ${count}/${selected}: row ${index} "${row}"`);
      assert.equal(layer.hit(0, layer.y + index), hit); assert.equal(layer.hit(width - 1, layer.y + index), hit);
      assert.equal(layer.hit(width, layer.y + index), undefined); assert.equal(layer.hit(-1, layer.y + index), undefined);
      picked.push(hit!);
    });
    assert.ok(picked.includes(selected), `${count}/${selected}`);
    assert.equal(layer.hit(3, layer.y - 1), undefined); assert.equal(layer.hit(3, layer.y + layer.height), undefined);
  }
});

test('the painted sheet fills its rectangle and marks only the selected row', () => {
  for (const width of WIDTHS) for (const height of HEIGHTS) for (const selected of [0, 5, 11]) {
    const list = items(12), layer = retroMenu({items: list, selected, query: '/'}, offer(width, height))!;
    const rows = layer.paint(backdrop(11), 2).map(row => row.map(part => part.text).join(''));
    assert.equal(rows.length, layer.height);
    for (const row of rows) assert.equal(displayWidth(row), width, `${width}x${height}: "${row}"`);
    const marked = rows.filter(row => row.includes('❯'));
    assert.equal(marked.length, 1); assert.ok(marked[0]!.includes(list[selected]!.label));
  }
});

test('every letter on the glass reads against its own cell, whatever lies behind', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const wrong: string[] = [];
    for (const seed of [1, 2, 3, 4, 5]) for (const width of [24, 80]) {
      const layer = retroMenu({items: items(12), selected: 4, query: '/'}, {width, height: 18, accent: palette.accent})!;
      for (const row of layer.paint(backdrop(seed), 6)) for (const part of row) {
        // Cells of `▄` are the two halves of the glass itself, not letters.
        if (!part.text.replace(/[▄ ]/g, '')) continue;
        const ratio = contrastRatio(part.color!, part.bg!);
        if (ratio < 4.5) wrong.push(`${theme} seed ${seed} width ${width}: "${part.text}" ${part.color} on ${part.bg} = ${ratio.toFixed(2)}`);
      }
    }
    assert.deepEqual(wrong.slice(0, 8), []);
  }
});
