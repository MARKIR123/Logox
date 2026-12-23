import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {stripVTControlCharacters} from 'node:util';
import chalk from 'chalk';
import {createElement} from 'react';
import {Box, renderToString} from 'ink';
import {pageGlass} from '../src/tui/appearance/page-ground.js';
import {slabInk} from '../src/tui/retro/slab.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {retroComposer as composer} from '../src/tui/retro/composer.js';
import {ruleInset} from '../src/tui/input/composer-fade.js';
import {placeComposer, type ComposerModel} from '../src/tui/input/dock.js';
import {inputViewport} from '../src/tui/input/editor.js';
import {displayWidth, segmenter} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily(), level: chalk.level};
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme(); chalk.level = before.level;});

const WIDTHS = [1, 2, 6, 12, 24, 40, 80, 132], ROWS = [1, 2, 3, 6, 30];
const DRAFTS = {
  empty: '', short: 'hi', long: 'follow the terminal light or dark and keep a hand picked theme '.repeat(8), lines: 'one\ntwo\nthree\nfour\nfive\nsix\nseven',
  cjk: '让主题跟随终端的明暗，手动选过的主题不要被替换掉。'.repeat(4),
};

/** Terminal columns [from, to) of a plain line. */
function slice(line: string, from: number, to: number): string {
  let x = 0, out = '';
  for (const {segment} of segmenter.segment(line)) {if (x >= from && x < to) out += segment; x += displayWidth(segment);}
  return out;
}
const words = (pill: {segments: readonly {text: string}[]}) => pill.segments.map(part => part.text).join('');

interface Options {text?: string; history?: {current: number; total: number}; editingCustom?: boolean; unseen?: number; hovered?: boolean; theme?: string; active?: boolean}
function paint(width: number, rows: number, options: Options = {}) {
  chalk.level = 3; applyThemePreset(options.theme ?? 'moonlight', 'retro-modern');
  const {text = '', history, editingCustom = false, unseen, hovered = false, active = true} = options, accent = palette.accent;
  const model: ComposerModel = {draft: {text, cursor: [...segmenter.segment(text)].length}, editable: true, editingCustom, canExpand: true, history};
  const layout = composer.layout(model, width, rows), view = inputViewport(layout.inputLayout, layout.inputHeight), jump = ruleInset();
  if (unseen !== undefined) jump.sync(count => composer.jump(width, undefined, count, accent), {unseen} as never);
  const echoes = composer.echoes(width, accent, 'echoes', hovered);
  const out = renderToString(createElement(Box, {flexDirection: 'column', width}, createElement(composer.View, {model, layout, view, choiceSummary: '', accent, active, motion: false,
    imageHover: undefined, expandHovered: false, paintedColor: {current: ''}, perchX: undefined, jump, jumpHovered: false, echoes, echoesHovered: hovered})), {columns: width});
  return {layout, view, echoes, pill: jump.read(), out, lines: stripVTControlCharacters(out).split('\n')};
}
function* cases(): Generator<{name: string; width: number; rows: number; text: string}> {
  for (const width of WIDTHS) for (const rows of ROWS) for (const [name, text] of Object.entries(DRAFTS)) yield {name: `${name} ${width}x${rows}`, width, rows, text};
}

test('the composer draws exactly the rows its layout promises, none wider than the window', () => {
  const wrong: string[] = [];
  for (const {name, width, rows, text} of cases()) {
    const {layout, lines} = paint(width, rows, {text, unseen: 3, history: {current: 3, total: 12}});
    const height = layout.before + layout.inputHeight + layout.after;
    if (height > Math.max(rows, 1)) wrong.push(`${name}: ${height} rows offered ${rows}`);
    if (lines.length !== height) wrong.push(`${name}: drew ${lines.length}, layout ${height}`);
    for (const line of lines) if (displayWidth(line) > width) wrong.push(`${name}: ${displayWidth(line)} columns "${line}"`);
  }
  assert.deepEqual(wrong, []);
});

test('typed on it is solid like the status line; elsewhere it is the glass a page stands on, with the same words in the same cells', () => {
  for (const theme of ['moonlight', 'morning']) {
    const on = (hex: string) => `\x1b[48;2;${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(';')}m`, options = {text: 'half a thought', unseen: 3, theme};
    const typing = paint(80, 6, options), resting = paint(80, 6, {...options, active: false}), solid = on(slabInk(palette.accent).fill), clear = on(pageGlass());
    assert.ok(typing.out.includes(solid) && !typing.out.includes(clear), theme); assert.ok(resting.out.includes(clear) && !resting.out.includes(solid), theme);
    assert.deepEqual(resting.lines, typing.lines);
    assert.deepEqual(resting.out.match(/\x1b\[48;2;[\d;]+m/g)!.filter(ground => ground !== clear), [], 'nothing on it keeps a ground of its own');
  }
});

test('the caret stays in the window and stands right after the words drawn before it', () => {
  for (const {name, width, rows, text} of cases()) {
    const {layout, view, lines} = paint(width, rows, {text});
    const placed = placeComposer(layout, 0, view.start).caret;
    assert.ok(placed.x >= 0 && placed.x < width && placed.y >= layout.before && placed.y < layout.before + layout.inputHeight, name);
    // Below six columns the prompt alone fills the window and only the host's clamp can hold the caret.
    if (width < 6) continue;
    const x = layout.promptWidth + layout.inputLayout.cursorColumn;
    assert.ok(x < width, `${name}: caret column ${x}`);
    if (text) assert.equal(slice(lines[placed.y]!, layout.promptWidth, x), layout.inputLayout.lines[layout.inputLayout.cursorRow]!.text, name);
  }
});

test('the expand button is drawn where its hit area is', () => {
  for (const {name, width, rows, text} of cases()) {
    const {layout, lines} = paint(width, rows, {text});
    if (!layout.expand) {assert.ok(width < 12 && !lines.join('').includes('⛶'), name); continue;}
    const {x, width: size, row} = layout.expand;
    assert.ok(x >= 0 && x + size <= width, name);
    assert.ok(slice(lines[row]!, x, x + size).includes('⛶'), `${name}: "${lines[row]}"`);
  }
});

test('the way back to the latest message floats in the middle of the screen, drawn exactly over its hit area, clear of the critters', () => {
  for (const theme of ['moonlight', 'morning']) for (const width of WIDTHS) for (const unseen of [0, 7, 250]) for (const hovered of [false, true]) {
    const {layout, lines} = paint(width, 6, {unseen, theme, hovered, history: {current: 3, total: 12}});
    assert.equal(layout.jumpRow, undefined, 'the composer itself has no place for it'); assert.ok(!lines.join('').includes('↓'));
    assert.equal(lines[layout.perchRow!], '▄'.repeat(width), 'nothing interrupts the upper edge');
    for (const limit of [undefined, Math.floor(width * 0.6)]) {
      const pill = composer.jump(width, limit === undefined ? undefined : {x: limit}, unseen, palette.accent), name = `${width}/${unseen}/${limit}`;
      if (!pill) continue;
      assert.ok(pill.x > 0 && pill.x + pill.width < (limit ?? width), name);
      const middle = Math.floor((width - pill.width) / 2);
      if (middle + pill.width < (limit ?? width)) assert.equal(pill.x, middle, name);
      const pane = composer.floatJump!(pill, 9, palette.accent, hovered), [line, ...more] = pane.paint(() => undefined);
      assert.deepEqual([pane.x, pane.y, pane.width, pane.height, more.length], [pill.x, 9, pill.width, 1, 0], name);
      // The glass draws its shades on empty cells; every letter stands where the pointer expects it.
      assert.equal(line!.map(part => part.text).join('').replaceAll('▄', ' '), words(pill), name);
    }
  }
});

test('the Echoes control is drawn exactly over its hit area, hovered or not', () => {
  for (const hovered of [false, true]) for (const width of WIDTHS) {
    const {layout, echoes, lines} = paint(width, 6, {hovered, history: {current: 3, total: 12}});
    if (!echoes) continue;
    assert.ok(echoes.x >= 0 && echoes.x + echoes.width <= width, `${width}`);
    assert.equal(slice(lines[layout.echoesRow!]!, echoes.x, echoes.x + echoes.width), words(echoes), `${width} ${hovered}`);
  }
});

test('the history position stands under the first letter and gives way to Echoes instead of overlapping it', () => {
  for (const history of [{current: 3, total: 12}, {current: 998, total: 1000}]) for (let width = 1; width <= 60; width++) {
    const {layout, echoes, lines} = paint(width, 6, {text: 'hi', history}), row = lines[layout.echoesRow!]!;
    const text = `${history.current} of ${history.total}`, end = layout.promptWidth + text.length;
    const fits = end + 1 < width && (!echoes || end + 2 <= echoes.x);
    if (fits) assert.equal(slice(row, layout.promptWidth, end), text, `${width}`);
    else assert.ok(!/\d| of/.test(row), `${width}: "${row}"`);
    if (echoes) assert.equal(slice(row, echoes.x, echoes.x + echoes.width), words(echoes), `${width}`);
  }
});

test('a narrow window gets whole controls or none', () => {
  applyThemePreset('moonlight', 'retro-modern');
  for (let width = 1; width <= 60; width++) {
    for (const [mode, name] of [['echoes', 'Echoes'], ['quote', 'Quote'], ['resume', 'Resume']] as const) {
      const pill = composer.echoes(width, palette.accent, mode);
      if (!pill) continue;
      assert.ok(pill.x >= 0 && pill.x + pill.width <= width, `${mode} ${width}`);
      assert.ok(words(pill).includes(name)); assert.equal(pill.width, displayWidth(words(pill)));
    }
    for (const unseen of [0, 5, 500]) {
      const pill = composer.jump(width, undefined, unseen, palette.accent);
      if (!pill) continue;
      assert.ok(pill.x >= 0 && pill.x + pill.width <= width, `${width} ${unseen}`);
      assert.match(words(pill), /↓ (Latest|5|99\+|$| )/); assert.equal(pill.width, displayWidth(words(pill)));
    }
  }
});

test('the placeholder shows only while nothing is typed and no extra preference is being edited', () => {
  for (const width of WIDTHS) for (const rows of ROWS) {
    const empty = paint(width, rows).lines.join('\n');
    if (width >= 40) assert.ok(empty.includes('Write a message'), `${width}x${rows}`);
    for (const options of [{text: 'hi'}, {text: ' '}, {text: '\n'}, {editingCustom: true}])
      assert.ok(!paint(width, rows, options).lines.join('\n').includes('Wri'), `${width}x${rows} ${JSON.stringify(options)}`);
  }
});
