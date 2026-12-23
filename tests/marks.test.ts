import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import test, {afterEach} from 'node:test';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {palette} from '../src/config/theme-palette.js';
import type {Step} from '../src/runtime/contracts.js';
import {activityDot, TIDE_COLS, TIDE_FRAME_MS, tideFrame} from '../src/tui/appearance/animation.js';
import {markGroups} from '../src/tui/appearance/marks.js';
import {GLEAM_CELL_MS, GLEAM_REACH, GLEAM_REST_MS, BREATH_CYCLE_MS, workingLight} from '../src/tui/appearance/working-light.js';
import {workingRows} from '../src/tui/gallery/working-rows.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import {createBuilder, type SceneRow} from '../src/tui/timeline/scene.js';
import {displayWidth} from '../src/tui/terminal/text.js';

afterEach(() => applyThemePreset('logox'));
/** Strokes, shades, arrows and typography: they draw, and mean nothing on their own. */
const DRAWN = new Set([...'·…–—‹›←→↑↓−×•∙≥≈⋯▌▎▏▀▁▂▃▄▅▆▇█▔░▒▓◀▶▲▼❚⇢']);
const drawn = (char: string) => DRAWN.has(char) || /[─-╿⠀-⣿]/u.test(char);
/** Signs of one place only, said in words beside it. */
const LOCAL: Readonly<Record<string, string>> = {
  '⏎': 'a line break in a one-line answer', '↵': 'a line break in a one-line preview', '↙': 'the narrow Collapse button', '☆': 'pin this session', '☐': 'question tab without an answer', '☒': 'question tab with an answer', '✔': 'the Submit tab',
  '≡': 'the Plan tab of the narrow sidebar', '◊': 'the Team tab of the narrow sidebar', '‖': 'pause',
};
const files = (dir: string): string[] => readdirSync(dir, {withFileTypes: true}).flatMap(item => item.isDirectory() ? /^(theater|gallery)$/.test(item.name) ? [] : files(join(dir, item.name))
  : /\.tsx?$/.test(item.name) && !/^(latex|animation|actor-style|marks|theme-sample.*|sample)\./.test(item.name) ? [join(dir, item.name)] : []);

test('every sign in the interface is in the catalogue, and every entry is where it says', () => {
  const known = new Set(markGroups.flatMap(group => group.marks.flatMap(entry => [...entry.glyph(0)]))), missing = new Map<string, string>();
  known.add('▪').add('▫').add('▮');
  for (const file of files('src/tui')) {
    const source = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
    for (const [char] of source.matchAll(/[‐-⿿⌀-➿⟀-⯿]/gu)) if (!known.has(char) && !drawn(char) && !(char in LOCAL) && !/[‐-‧‰-⁯]/u.test(char)) missing.set(char, file);
  }
  assert.deepEqual([...missing], []);
  for (const {marks} of markGroups) for (const {name, glyph, source, moves} of marks) {
    if (moves !== 'frames' && !source.endsWith('call-mark.ts')) assert.ok(readFileSync('src/' + source, 'utf8').includes(glyph(0)), name + ' is not in ' + source);
  }
});

test('one sign has one meaning inside a group, and the tool square tells its five states apart', () => {
  applyThemePreset('moonlight', 'retro-modern');
  for (const {name, marks} of markGroups) {
    const looks = marks.map(entry => entry.glyph(0) + entry.color(palette.accent) + (entry.name === 'Chosen' ? 'in brackets' : ''));
    assert.equal(new Set(looks).size, looks.length, name);
    for (const entry of marks) assert.ok(entry.means.length <= 90 && displayWidth(entry.glyph(0)) <= 4, entry.name);
  }
  assert.deepEqual(markGroups[0]!.marks.map(entry => entry.glyph(0)), ['▫', '▪', '▪', '▪', '▫']);
  assert.equal(markGroups[0]!.marks[3]!.color(palette.accent), palette.error);
});

const pieces = (row: SceneRow) => row.segments ?? [];
const colorOf = (row: SceneRow, key: string) => pieces(row).filter(piece => piece.selectionKey?.endsWith(key)).map(piece => piece.color);

test('a running call is lit and breathes, the others stand still', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const rows = workingRows(0, 80, 0), icon = (row: SceneRow) => pieces(row).find(piece => piece.selectionKey?.endsWith(':icon'))!;
  assert.deepEqual(rows.map(row => icon(decorateRow(row, 0)).text.trim()), ['▪', '▪', '▪', '▫', '▫']);
  assert.deepEqual(rows.map(row => icon(decorateRow(row, 0)).color !== icon(decorateRow(row, BREATH_CYCLE_MS / 2)).color), [false, false, true, false, false]);
  assert.equal(icon(rows[1]!).color, palette.error);
  assert.equal(icon(rows[3]!).color, palette.highlight);
  assert.equal(icon(rows[4]!).color, palette.muted);
  // With motion off a running call keeps the full colour, so it never looks finished.
  assert.notEqual(icon(decorateRow(rows[2]!, 0, false)).color, palette.muted);
  assert.equal(icon(decorateRow(rows[2]!, 0, false)).color, icon(decorateRow(rows[2]!, 9999, false)).color);
});

test('the gleam is soft, crosses once and rests; it changes no letter', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const light = workingLight(), cells = 8, crossing = (cells + GLEAM_REACH * 2) * GLEAM_CELL_MS;
  for (let now = crossing; now < crossing + GLEAM_REST_MS; now += 100) for (let cell = 0; cell < cells; cell++) assert.equal(light.gleam(cell, cells, now), 0);
  for (let now = 0; now < crossing; now += 100) for (let cell = 0; cell < cells; cell++) {
    assert.ok(Math.abs(light.gleam(cell, cells, now + 100) - light.gleam(cell, cells, now)) < 0.35, 'no cell flashes');
  }
  for (const state of [1, 2]) {
    const rows = workingRows(state, 80, 0), at = (now: number) => rows.map(row => decorateRow(row, now)), text = (now: number) => at(now).map(row => pieces(row).map(piece => piece.text).join('').replace(/^./u, ''));
    assert.deepEqual(text(300), text(900));
    const key = state === 1 ? ':title' : ':live', seen = new Set<string>();
    for (let now = 0; now < 4000; now += 100) seen.add(JSON.stringify(at(now).flatMap(row => colorOf(row, key))));
    assert.ok(seen.size > 6, 'the light moves');
  }
});

test('the tide moves in front of Waiting on, and stands still without motion', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const row = workingRows(3, 80, 0).at(-1)!, text = (now: number, motion = true) => pieces(decorateRow(row, now, motion)).map(piece => piece.text).join('');
  assert.ok(text(0).startsWith(tideFrame(0) + '  Waiting on Techne'));
  assert.notEqual(text(0), text(TIDE_FRAME_MS)); assert.equal(text(0, false), text(TIDE_FRAME_MS, false));
  assert.equal([...tideFrame(500)].length, TIDE_COLS);
});

test('a finished thought keeps its own sign and Classic keeps its block and its quick beam', () => {
  const draw = (state: Step['state']) => {
    const builder = createBuilder(60, null);
    builder.pushOrdinaryCard({id: 'x', ownerId: 'techne', kind: 'Thinking', title: 'Thinking', step: {title: 'Thinking', state, elapsedMs: 2000}, bodyLines: [], open: false, railColor: palette.accent});
    return builder.rows[0]!;
  };
  applyThemePreset('moonlight', 'retro-modern'); assert.ok(draw('completed').text.startsWith('∴'));
  assert.ok(pieces(decorateRow(draw('running'), 0)).map(piece => piece.text).join('').startsWith(activityDot(0)));
  applyThemePreset('logox'); assert.ok(draw('completed').text.startsWith('▮'));
  assert.deepEqual(workingRows(0, 80, 0).map(row => row.text[0]), ['▮', '▮', '▮', '▮', '▮']);
  assert.equal(workingLight().bold, true);
});
