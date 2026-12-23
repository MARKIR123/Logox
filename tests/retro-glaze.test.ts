import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {toggleColor} from '../src/tui/components/toggle-marker.js';
import {glaze, gridOf, type GlazedRow} from '../src/tui/retro/glaze.js';
import {displayWidth, segmenter} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const WIDTH = 30;
const glazed = (lines: readonly string[], color: string) => glaze(gridOf(lines.map(text => [{text, color}]), WIDTH));
/** The letters of a glazed row, back on their columns. */
function textOf(row: GlazedRow): string {
  const cells = new Array<string>(WIDTH).fill(' ');
  for (const ink of row.inks) {
    let x = ink.x;
    for (const {segment} of segmenter.segment(ink.text)) {cells[x] = segment; for (let i = 1; i < displayWidth(segment); i++) cells[x + i] = ''; x += displayWidth(segment);}
  }
  return cells.join('').trimEnd();
}
const PAGE = ['[ ] todo  [✓] done  [■] on', '──────────────────────────', '╭──────╮', ...Array<string>(6).fill('│ cell │'), '╰──────╯', 'a ──────── b'];

test('what a person wrote in the colours of words stays as written', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    for (const color of [palette.fg, palette.muted, palette.strong]) {
      const rows = glazed(PAGE, color);
      assert.deepEqual(rows.map(textOf), PAGE);
      assert.deepEqual(rows.flatMap(row => row.inlays), []);
    }
  }
});

test('frames and dividers in trim colours become glass', () => {
  for (const color of [palette.line, palette.accent]) {
    const rows = glazed(['──────────────────────────', '╭──────╮', ...Array<string>(6).fill('│ cell │'), '╰──────╯'], color);
    assert.equal(textOf(rows[0]!), '');
    assert.equal(textOf(rows[1]!), '');
    for (const row of rows.slice(2, 8)) assert.equal(textOf(row), '  cell');
    assert.equal(textOf(rows[8]!), '');
    for (const row of rows.slice(1)) assert.ok(row.inlays.some(inlay => inlay.x === 0 && inlay.width === 8));
    const panes = glazed(Array<string>(6).fill('left │ right'), color);
    assert.deepEqual(panes.map(textOf), Array(6).fill('left   right'));
  }
});

test('a switch drawn with its own ink becomes glass; the same three characters in other colours do not', () => {
  const on = toggleColor(true, false), off = toggleColor(false, false);
  const rows = glaze(gridOf([[{text: '[✓]', color: on}, {text: ' a ', color: palette.fg}, {text: '[ ]', color: off}]], WIDTH));
  assert.equal(textOf(rows[0]!), ' ✓  a');
  assert.deepEqual(rows[0]!.inlays.map(inlay => [inlay.x, inlay.width]), [[0, 3], [6, 3]]);
  assert.equal(textOf(glazed(['[✓] a [ ]'], palette.line)[0]!), '[✓] a [ ]');
});

test('the chosen columns hold the ❯, and wide glyphs keep their columns', () => {
  const line = '中文 ❯ 选择 🚀 go ❯ x', [row] = glazed([line], palette.fg);
  assert.equal(textOf(row!), line);
  assert.equal(row!.chosen.length, 2);
  assert.deepEqual(row!.chosen, [displayWidth('中文 '), displayWidth(line.slice(0, line.lastIndexOf('❯')))]);
});

test('the scroll thumb is a sliver of glass; the same mark in the colour of words stays', () => {
  const [thumb] = glazed(['a ┃'], palette.line), [typed] = glazed(['a ┃'], palette.fg);
  assert.equal(textOf(thumb!), 'a'); assert.deepEqual(thumb!.inlays.map(({x, width}) => ({x, width})), [{x: 2, width: 1}]);
  assert.equal(textOf(typed!), 'a ┃'); assert.deepEqual(typed!.inlays, []);
});
