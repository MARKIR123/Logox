import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import type {TeamWorkbenchSnapshot} from '../src/commands/workbench-model.js';
import {libraryScope, planLibrary} from '../src/tui/panels/workbench-library.js';
import {workbenchGrid} from '../src/tui/panels/workbench-grid.js';
import {tileColor} from '../src/tui/retro/cabinet.js';
import {drawPage} from '../src/tui/retro/page.js';
import {glaze, gridOf} from '../src/tui/retro/glaze.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const owners = ['logox', 'logox', 'kalon', 'kalon', 'kalon', 'techne', null, null] as const;
const items = owners.map((owner, i) => ({title: `Item ${i}`, description: 'Inspect an image and report what is visible, 核对 every cell of it.', owner}));
const base = {items, width: 120, height: 18, selected: 2, kind: 'skills' as const, windowColor: '#7DA1DE'};
type Plan = ReturnType<typeof workbenchGrid>;
const text = (grid: Plan) => grid.lines.map(row => row.map(cell => cell.text).join(''));
const ground = (grid: Plan, x: number, y: number) => {let at = 0; for (const cell of grid.lines[y]!) {at += displayWidth(cell.text); if (x < at) return cell.bg;} return undefined;};

test('only a crack is open between the doors: one column across, half a row down; one owner is one colour', () => {
  const grid = workbenchGrid({...base, dimmed: true});
  assert.equal(grid.columns, 3);
  assert.doesNotMatch(text(grid).join(''), /[╭╮╰╯│─❯]/);
  for (let y = 0; y < grid.lines.length; y++) for (let x = 0; x < base.width; x++) {
    const index = grid.hit(x, y), bg = ground(grid, x, y);
    if (index === undefined) assert.equal(bg, undefined);
    else assert.equal(bg, tileColor(owners[index], base.windowColor, 0, y % 5 === 4));
  }
  const open = [...Array(base.width).keys()].filter(x => grid.hit(x, 1) === undefined);
  assert.equal(open.length, grid.columns - 1);
  const rows = glaze(gridOf(grid.lines, base.width));
  assert.ok(rows[4]!.inlays.length && rows[4]!.inlays.every(inlay => inlay.half === 'top'));
  assert.ok(rows[3]!.inlays.every(inlay => !inlay.half));
  assert.equal(new Set(owners.map(owner => tileColor(owner, base.windowColor, 0))).size, 4);
});

test('the choice only changes the light of its own tile', () => {
  const rest = workbenchGrid({...base, dimmed: true}), chosen = workbenchGrid(base);
  for (let y = 0; y < rest.lines.length; y++) for (let x = 0; x < base.width; x += 3)
    assert.equal(ground(chosen, x, y) !== ground(rest, x, y), chosen.hit(x, y) === 2);
  assert.deepEqual(text(chosen).map(row => row.replace('❯', ' ')), text(rest));
  assert.equal(text(chosen).join('').split('❯').length, 2);
  // The tile is the light: no second light runs along the row.
  assert.ok(glaze(gridOf(chosen.lines, base.width)).every(row => !row.chosen.length));
});

test('a name stands on the first tile of its piece, and nowhere when one member owns them all', () => {
  const all = text(workbenchGrid(base)).join('\n');
  for (const name of ['Logox', 'Kalon', 'Techne', 'Everyone']) assert.equal(all.split(name).length, 2, name);
  assert.doesNotMatch(text(workbenchGrid({...base, items: items.map(item => ({...item, owner: 'kalon'}))})).join(''), /Kalon/);
});

test('a tile cut off below still opens, and moving to it brings it into view', () => {
  const grid = workbenchGrid({...base, height: 13});
  assert.equal(grid.lines.length, 13);
  assert.equal(grid.visibleRows, 2);
  assert.equal(grid.hit(1, 11), 6);
  assert.deepEqual(workbenchGrid({...base, height: 13, selected: 5}).move('down'), {selected: 7, offset: 1});
  const low = workbenchGrid({...base, height: 9});
  assert.equal(low.visibleRows, 2);
  for (const height of [0, 1, 2, 3, 4, 5, 7, 11]) for (const width of [8, 24, 60, 121]) {
    const plan = workbenchGrid({...base, width, height});
    assert.ok(plan.lines.length <= Math.max(0, height));
    assert.ok(plan.lines.every(row => row.reduce((sum, cell) => sum + displayWidth(cell.text), 0) <= width));
  }
});

test('words stay readable on every tile, at rest and chosen', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    for (const owner of ['logox', 'kalon', 'techne', 'aletheia', null]) for (const dimmed of [true, false]) {
      const grid = workbenchGrid({...base, items: [{...items[0]!, owner}], selected: 0, dimmed});
      for (const row of drawPage(gridOf(grid.lines, base.width), base.width, 40, 12)) for (const cell of row)
        if (/[a-z]/i.test(cell.text)) assert.ok(contrastRatio(cell.color!, cell.bg!) >= 4.5, `${theme} ${owner} ${cell.text} ${contrastRatio(cell.color!, cell.bg!)}`);
    }
  }
  assert.notEqual(tileColor('kalon', palette.accent, 0), tileColor('kalon', palette.accent, 1));
});

test('the team page holds everyone\'s skills, and the strip names the owner the cursor is with', () => {
  const skill = (name: string, owner?: string) => ({assetId: 'skill:built-in:' + name, name, scope: 'built-in', current: true, category: 'craft', description: name, visibleActors: ['logox', ...(owner ? [owner] : ['kalon'])],
    ...(owner ? {owner} : {public: true})});
  const snapshot = {actors: [{actorId: 'logox', name: 'Logox', role: 'Director'}, {actorId: 'kalon', name: 'Kalon', role: 'Aesthete'}], tools: [],
    skills: [skill('shared'), skill('palette', 'kalon'), skill('motion', 'kalon'), skill('dispatch', 'logox')]} as unknown as TeamWorkbenchSnapshot;
  const scope = libraryScope(snapshot, null, 'skills');
  assert.deepEqual(scope.categories.map(item => item.label), ['Logox 1', 'Kalon 2', 'Everyone 1']);
  assert.deepEqual(scope.whole?.map(card => card.title), ['dispatch', 'motion', 'palette', 'shared']);
  assert.equal(scope.activity.total, 4);
  const plan = (pos: object) => planLibrary(scope, pos, 120, 40, palette.accent, null)!;
  assert.deepEqual([plan({}).bookmark.category, plan({}).grid.selected], ['logox', 0]);
  assert.equal(plan({category: 'Shared'}).bookmark.cursor, 'skill:built-in:shared');
  assert.equal(plan({cursor: 'skill:built-in:palette'}).context, 'Kalon 2/2 · palette');
  assert.equal(plan({cursor: 'skill:built-in:palette'}).cards.length, 4);
  // A member's own page keeps its topics, in the member's colour.
  const mine = planLibrary(libraryScope(snapshot, 'kalon', 'skills'), {}, 120, 40, palette.accent, null)!;
  assert.ok(mine.lines.flat().some(cell => cell.bg === tileColor('kalon', palette.accent, 1)));
  setActiveTheme('moonlight', 'classic'); applyTheme();
  assert.deepEqual(libraryScope(snapshot, null, 'skills').categories.map(item => item.label), ['Craft 1']);
});

test('the doors are clear glass: the water shows through, and least through the chosen one', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const grid = workbenchGrid({...base, items: items.map(item => ({...item, owner: 'kalon'})), selected: 1}), row = glaze(gridOf(grid.lines, base.width))[4]!;
    const [rest, chosen] = row.inlays;
    assert.ok(rest!.share < 0.4 && chosen!.share > rest!.share && chosen!.share < 0.75, theme);
    const colours = new Set(drawPage(gridOf(grid.lines, base.width), base.width, 40, 12)[4]!.map(cell => cell.color! + cell.bg!));
    assert.ok(colours.size > 6, 'not one flat fill');
  }
});
