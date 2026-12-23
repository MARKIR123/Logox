import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import type {EnsembleData} from '../src/runtime/ensemble-view.js';
import {litRuleSegments, TAB_SPECULAR_SPREAD} from '../src/tui/appearance/lighting.js';
import {tabRow, tabRowLights} from '../src/tui/components/tab-row.js';
import {ensembleLayout, initialState} from '../src/tui/panels/ensemble-layout.js';
import {glaze, gridOf} from '../src/tui/retro/glaze.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const WIDTH = 60, tabs = ['Overview', 'Skills 12', 'Tools'].map(label => ({id: label, label}));
function strip(active: string, focused: boolean, shift = 0) {
  const row = tabRow({tabs, active, focused, windowColor: palette.accent, width: WIDTH});
  const lights = tabRowLights(row).map(light => ({...light, x0: light.x0 + shift, x1: light.x1 + shift}));
  return glaze(gridOf([row.segments, litRuleSegments({width: WIDTH, color: palette.accent, baseColor: palette.line, lights, spread: TAB_SPECULAR_SPREAD})], WIDTH));
}
const words = (row: ReturnType<typeof glaze>[number]) => row.inks.map(ink => ink.text).join('');
/** Columns where the line under the names is as bright as it gets. */
const bright = (row: ReturnType<typeof glaze>[number]) => {const top = Math.max(...row.inks.map(ink => ink.share ?? 0)); return row.inks.filter(ink => (ink.share ?? 0) > top * 0.98).map(ink => ink.x);};

test('the open tab lies on a line of light as wide as its name, the same on both sides, without a cursor mark', () => {
  for (const theme of ['moonlight', 'morning']) for (const [label, from] of [['Skills 12', 14], ['Tools', 27]] as const) for (const focused of [true, false]) {
    applyThemePreset(theme, 'retro-modern');
    const [names, rule] = strip(label, focused), xs = rule!.inks.map(ink => ink.x), end = from + label.length;
    assert.doesNotMatch(words(names!), /❯/);
    assert.deepEqual(names!.chosen, []);
    assert.ok(rule!.inks.every(ink => ink.text === '▔' && ink.share !== undefined));
    assert.equal(from - Math.min(...xs), Math.max(...xs) + 1 - end, 'as far on the left as on the right');
    assert.ok(bright(rule!).every(x => x >= from - 1 && x <= end));
    assert.ok(names!.inks.filter(ink => ink.x >= from && ink.x < end).every(ink => ink.color === palette.strong), 'every letter of the name is lit');
    assert.equal(names!.inlays.length > 0, focused, 'light rises behind the name only with the keyboard');
    assert.ok(names!.inlays.every(inlay => inlay.x >= from - 4 && inlay.x < end + 4));
  }
});

test('the line is fuller with the keyboard than without', () => {
  const peak = (focused: boolean) => Math.max(...strip('Skills 12', focused)[1]!.inks.map(ink => ink.share!));
  assert.ok(peak(true) > peak(false) + 0.2);
});

test('on its way to another tab the light stands between the two names', () => {
  const middle = (shift: number) => {const xs = bright(strip('Skills 12', true, shift)[1]!); return (Math.min(...xs) + Math.max(...xs)) / 2;};
  const rest = middle(0), first = middle(-8), second = middle(-4);
  assert.ok(first < second && second < rest, `${first} < ${second} < ${rest}`);
});

test('an ordinary divider under words is not a strip', () => {
  const rows = glaze(gridOf([[{text: '  Title', color: palette.strong, bold: true}], [{text: '─'.repeat(WIDTH), color: palette.accent}]], WIDTH));
  assert.deepEqual(rows[1]!.inks, []);
  assert.deepEqual(rows[0]!.inlays, []);
});

test('a strip with words right below keeps the light behind its name, and a list still has its mark', () => {
  const [row] = glaze(gridOf([[{text: '❯\u00a0', color: palette.accent, bold: true}, {text: 'Session', color: palette.accent, bold: true}], [{text: 'words', color: palette.fg}]], WIDTH));
  assert.equal(words(row!), 'Session');
  assert.ok(row!.inlays.length);
  const [list] = glaze(gridOf([[{text: '❯ ', color: palette.user}, {text: 'Model', color: palette.user}]], WIDTH));
  assert.deepEqual(list!.chosen, [0]);
});

test('actor names stand still whichever is open and wherever the keyboard is', () => {
  const actor = (id: string, name: string) => ({id, name, glyph: '◈', color: '#7DA1DE', title: '', description: '', model: '', tools: [], skills: [], archivedSkills: [], sections: [], parameters: []});
  const data = {actors: [actor('logox', 'Logox'), actor('kalon', 'Kalon'), actor('techne', 'Techne')], initial: 'logox'} as unknown as EnsembleData;
  const plan = (tab: number, tabsFocused: boolean) => ensembleLayout({data, state: {...initialState(tab, {kind: 'skills'}), tabsFocused}, width: 80, height: 20, y: 0, pointer: null, home: '/', readText: () => undefined});
  const places = [0, 1, 2].flatMap(tab => [true, false].map(focused => {
    const {tabs: segs, hits, tabSpan} = plan(tab, focused), text = segs.map(seg => seg.text).join('');
    assert.ok(hits.filter(hit => hit.command.kind === 'tab').every(hit => hit.region.y === 0), 'the strip stands above the rule that carries its light');
    assert.equal(text.slice(tabSpan.x0, tabSpan.x1), '◈ ' + data.actors[tab]!.name);
    return ['Logox', 'Kalon', 'Techne'].map(name => text.indexOf(name)).join();
  }));
  assert.equal(new Set(places).size, 1);
});
