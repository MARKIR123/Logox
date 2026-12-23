import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {pushOwnWords} from '../src/tui/retro/rows.js';
import {presentedSegments} from '../src/tui/timeline/row-presentation.js';
import {createBuilder, type SceneRow} from '../src/tui/timeline/scene.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const say = (text: string, width = 80): SceneRow[] => {
  const builder = createBuilder(width, null); pushOwnWords(builder, {id: 'o', owner: 'logox', text, clock: '10:14'}); return builder.rows;
};
const shown = (row: SceneRow) => presentedSegments(row, 0, null).map(piece => piece.text).join('').trimEnd();
/** The light line under a table's head stays; frames and column bars do not. */
const LINES = /[│┌┐└┘├┤┬┴┼]/;

test('code and tables lie on one ground with no line drawing, legible in both palettes', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    for (const text of ['```ts\nconst a = 1; // note\n```', '| Name | State |\n|---|---|\n| moon | up |']) {
      const rows = say(text).filter(row => row.band);
      assert.ok(rows.length >= 3, text);
      assert.equal(new Set(rows.map(row => row.band!.color)).size, 1);
      assert.equal(new Set(rows.map(row => row.band!.to)).size, 1, 'the ground has straight sides');
      for (const row of rows) {
        assert.doesNotMatch(shown(row), LINES);
        for (const piece of row.segments ?? []) if (/[\p{L}\p{N}]/u.test(piece.text) && piece.color) assert.ok(contrastRatio(piece.color, row.band!.color) >= 3, piece.text);
      }
    }
  }
});

test('the words of code and tables are all still there', () => {
  const code = say('```ts\nconst a = 1;\n```').map(shown).join('\n'); assert.match(code, /ts[\s\S]*const a = 1;/);
  const table = say('| Name | State |\n|---|---|\n| moon | up |').map(shown).join('\n'); assert.match(table, /Name\s+State[\s\S]*moon\s+up/);
});

test('a wrapped comment keeps one colour on every row', () => {
  const rows = say('```ts\n// ' + 'moon '.repeat(24).trim() + '\n```', 50).filter(row => /moon/.test(shown(row)));
  assert.ok(rows.length > 1);
  assert.equal(new Set(rows.flatMap(row => (row.segments ?? []).filter(piece => piece.color && piece.text.trim()).map(piece => piece.color))).size, 1);
});

test('lines a person typed as words are kept', () => {
  const rows = say('a ── b and │ c │');
  assert.equal(rows.length, 1); assert.equal(rows[0]!.band, undefined); assert.match(shown(rows[0]!), /^a ── b and │ c │/);
});
