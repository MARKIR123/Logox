import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import type {AnamnesisData, AnamnesisMemoryItem, AnamnesisSkillItem} from '../src/runtime/anamnesis-view.js';
import {anamnesisLayout, initialAnamnesisState, stepAnamnesis, type AnamnesisViewState} from '../src/tui/panels/anamnesis-layout.js';
import {glaze, gridOf} from '../src/tui/retro/glaze.js';
import {drawPage} from '../src/tui/retro/page.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const memory = (name: string, type: AnamnesisMemoryItem['type'], learnedAt?: string, extra: {[K in keyof AnamnesisMemoryItem]?: AnamnesisMemoryItem[K] | undefined} = {}): AnamnesisMemoryItem =>
  ({id: 'project/' + name, name, scope: 'project', type, description: 'About ' + name, content: `Words of ${name}.\n\n**Why:** 因为 it matters.`, filePath: `/p/${name}.md`, unread: true, ...(learnedAt ? {learnedAt, actor: 'techne'} : {}), ...extra}) as AnamnesisMemoryItem;
const skill = (name: string, actor: string, learnedAt: string, uses = 0): AnamnesisSkillItem =>
  ({id: name, name, scope: 'project', actor, category: 'craft', description: 'Use for ' + name, body: `Steps of ${name}.`, filePath: `/p/${name}/SKILL.md`, learnedAt, uses, unread: uses === 0});
// The store hands them over by name, and gives a file without a date the one it was saved on.
const data: AnamnesisData = {
  memories: [memory('alpha', 'project', '2026-12-24', {actor: undefined}), memory('beta', 'feedback', '2026-12-20'), memory('gamma', 'project', '2026-12-23'), memory('zeta', 'user', '2026-12-01', {scope: 'user', id: 'user/zeta', unread: false})],
  skills: [skill('shared', 'public', '2026-12-21'), ...['a1', 'a2', 'a3', 'a4'].map((name, i) => skill('kalon-' + name, 'kalon', `2026-12-1${i}`, i)), skill('techne-one', 'techne', '2026-12-22', 4)],
  controls: [{id: 'recap', label: 'Recap now', value: 'Write a note'}, {id: 'auto-dream', label: 'Dream when the cache expires', value: 'On'}],
};
const plan = (state: AnamnesisViewState, width = 130, height = 36, pointer: {x: number; y: number} | null = null, from = data) => anamnesisLayout({data: from, state, width, height, y: 0, pointer, hoverColor: '#7DA1DE'});
const at = (tab: 'overview' | 'memory' | 'skills' | 'controls') => initialAnamnesisState({...data, initialTab: tab});
const text = (view: ReturnType<typeof plan>) => view.rows.map(row => row.map(seg => seg.text).join(''));
const place = (rows: string[], word: string) => rows.findIndex(row => row.includes(word));

test('memories are grouped by what they are about, the latest first, one line each and no frame', () => {
  const rows = text(plan(at('memory')));
  const order = ['About you', 'zeta', 'How to work with you', 'beta', 'This work', 'alpha', 'gamma'].map(word => place(rows, word));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.doesNotMatch(rows.join(''), /[╭╮╰╯│]/);
});

test('the words of the chosen memory lie beside the list; pointing at another shows that one and changes nothing else', () => {
  const state = at('memory'), view = plan(state), rows = text(view), y = 4 + place(rows, 'gamma');
  assert.match(rows.join('\n'), /Words of zeta/);
  const pointed = plan(state, 130, 36, {x: 6, y});
  assert.match(text(pointed).join('\n'), /Words of gamma/);
  assert.equal(pointed.state.selected.memory, 0);
  // A pointer left lying on a row does not hold the page while the keyboard moves on.
  const rested = anamnesisLayout({data, state, width: 130, height: 36, y: 0, pointer: {x: 6, y}, hoverColor: '#7DA1DE', resting: true});
  assert.match(text(rested).join('\n'), /Words of zeta/);
  const hit = view.hits.find(item => item.region.y === y && item.region.x0 <= 6 && item.region.x1 > 6)!;
  const opened = stepAnamnesis(state, hit.command, view, data);
  assert.equal(opened.state.open?.id, 'project/gamma');
  assert.deepEqual(opened.effect, {kind: 'markRead', itemKind: 'memory', id: 'project/gamma'});
});

test('what was written by hand is not news; what was learned and not opened is', () => {
  const view = plan(at('overview')), rows = text(view), news = rows.slice(place(rows, 'New to you') + 1, place(rows, 'Learned, day by day')).join('\n');
  for (const name of ['gamma', 'beta', 'shared', 'kalon-a1']) assert.match(news, new RegExp(name));
  for (const name of ['alpha', 'zeta', 'techne-one']) assert.doesNotMatch(news, new RegExp(name));
  const [first] = view.overviewTargets;
  assert.deepEqual(first, {kind: 'memory-item', id: 'project/gamma'});
  const opened = stepAnamnesis(at('overview'), {kind: 'open', index: 0}, view, data);
  assert.equal(opened.state.tab, 'memory');
  assert.equal(opened.state.open?.id, 'project/gamma');
  assert.equal(text(plan(opened.state)).some(row => row.includes('Words of gamma')), true);
});

test('skills are doors by owner and the arrows walk them in both directions', () => {
  let state = at('skills');
  const view = plan(state), columns = view.step!('down') - view.step!('up');
  assert.equal(columns, 3);
  assert.match(text(view).join('\n'), /Techne[\s\S]*Kalon[\s\S]*Everyone/);
  state = stepAnamnesis(state, {kind: 'select', index: view.step!('right')}, view, data).state;
  assert.equal(state.selected.skills, 1);
  assert.equal(plan(state).step!('left'), 0);
  // Every door opens the skill it names.
  const rows = text(view), first = 4, doors = new Map<string, string>();
  for (const {command, region} of view.hits) if (command.kind === 'open') {
    const id = stepAnamnesis(at('skills'), command, view, data).state.open!.id;
    doors.set(id, (doors.get(id) ?? '') + rows[region.y - first]!.slice(region.x0, region.x1));
  }
  assert.equal(doors.size, data.skills.length);
  for (const [id, words] of doors) assert.ok(words.includes(id) && words.split('Use for').length === 2, id + ' ' + words);
});

test('opening a record by name finds it in the order shown', () => {
  const state = initialAnamnesisState({...data, initialTab: 'skills', initialOpen: 'shared'});
  assert.equal(state.open?.id, 'shared');
  assert.equal(state.selected.skills, data.skills.length - 1);
});

test('a long record scrolls to its last line, and a sheet is as tall as its words', () => {
  const long = memory('long', 'project', '2026-12-23', {content: Array.from({length: 90}, (_, i) => `Line ${i}.`).join('\n\n')}), more = {...data, memories: [long]};
  const state = initialAnamnesisState({...more, initialTab: 'memory', initialOpen: 'long'}), top = plan(state, 100, 30, null, more);
  assert.ok(top.detailMaxScroll > 0);
  assert.match(text(plan(stepAnamnesis(top.state, {kind: 'edge', end: true}, top, more).state, 100, 30, null, more)).join('\n'), /Line 89[\s\S]*long\.md/);
  const short = plan(initialAnamnesisState({...data, initialTab: 'memory', initialOpen: 'gamma'}));
  assert.equal(short.detailMaxScroll, 0);
  assert.ok(short.rows.filter(row => row.some(seg => seg.bg)).length < 16);
});

test('at every size nothing leaves the page, one thing at most is chosen, and the words read on their glass', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    for (const [width, height] of [[24, 9], [48, 14], [76, 24], [96, 30], [130, 36], [213, 55]] as const) for (const tab of ['overview', 'memory', 'skills', 'controls'] as const) for (const open of [false, true]) {
      if (open && tab !== 'memory' && tab !== 'skills') continue;
      const state = at(tab), view = plan(open ? stepAnamnesis(state, {kind: 'open', index: 0}, plan(state, width, height), data).state : state, width, height), where = [theme, width, tab, open].join(' ');
      assert.ok(view.rows.every(row => row.reduce((sum, seg) => sum + displayWidth(seg.text), 0) <= width), where);
      assert.ok(text(view).join('').split('❯').length <= 2, where);
      assert.ok(view.hits.every(hit => hit.region.x1 <= width && hit.region.y < height), where);
      const rows = view.rows.map(row => [...row]), drawn = drawPage(gridOf(rows, width), width, height).flat();
      for (const cell of drawn) if (/[a-z]/.test(cell.text) && cell.bg) assert.ok(contrastRatio(cell.color!, cell.bg) >= 3, where + ' ' + cell.text);
    }
  }
});

test('a switch is a switch, and a sheet is the glass of its owner', () => {
  assert.match(text(plan(at('controls'))).join('\n'), /Dream when the cache expires {2,}\[✓\]/);
  const view = plan(initialAnamnesisState({...data, initialTab: 'skills', initialOpen: 'kalon-a1'})), rows = glaze(gridOf(view.rows.map(row => [...row]), 130));
  const body = rows.filter(row => row.inlays.length);
  assert.ok(body.length > 5 && body.every(row => row.inlays.length === 1 && row.inlays[0]!.share < 0.5));
  assert.equal(body.at(-1)!.inlays[0]!.half, 'top');
  assert.notEqual(body[0]!.inlays[0]!.color, palette.bg);
});

test('Classic keeps its cards and the order of the store', () => {
  applyThemePreset('logox', 'classic');
  const view = plan(at('memory')), rows = text(view);
  assert.match(rows.join('\n'), /╭─+ NEW! ─╮/);
  assert.ok(place(rows, 'project/alpha') < place(rows, 'project/beta'));
  assert.equal(view.step, undefined);
});
