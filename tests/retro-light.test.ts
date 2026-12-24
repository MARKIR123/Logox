import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {lightShell} from '../src/tui/input/dock-shell.js';
import {forceOf, TimelineLight} from '../src/tui/retro/light.js';
import {pushGap, pushOwnWords, pushUserWords} from '../src/tui/retro/rows.js';
import type {ActorFact, StageFacts} from '../src/tui/theater/director.js';
import {encodeCells, lightened, litCells, type LightRow, type PlaneLight} from '../src/tui/terminal/plane-light.js';
import {TerminalPlane} from '../src/tui/terminal/terminal-plane.js';
import {createBuilder, patchRow, type SceneRow} from '../src/tui/timeline/scene.js';
import {TerminalScreen} from './terminal-screen.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const W = 90, H = 24;
const talk = (messages: number, time = 0): SceneRow[] => {
  const builder = createBuilder(W, null);
  for (let i = 0; i < messages; i++) {
    const at = builder.rows.length;
    pushUserWords(builder, {id: 'u' + i, text: 'Question ' + i, clock: '10:14'});
    builder.rows[at] = patchRow(builder.rows[at]!, {marginTarget: {kind: 'user', id: 'u' + i, text: '', time: i === messages - 1 ? time : 0, rewindable: false}});
    pushGap(builder);
    pushOwnWords(builder, {id: 'a' + i, owner: 'logox', text: 'An answer in **several** words, 一二三. '.repeat(4), clock: '10:15'});
    pushGap(builder);
  }
  return builder.rows as SceneRow[];
};
const facts = (busy: Record<string, ActorFact> = {}): StageFacts => ({events: [], actors: busy,
  roster: [['logox', '#7DA1DE'], ['techne', '#E5C07B'], ['kalon', '#B3A0D4'], ['aletheia', '#7FAE99']].map(([id, color]) => ({id: id!, name: id!, color: color!, art: id!}))});
const screenOf = () => {const screen = new TerminalScreen(); screen.resize(W + 1, H + 1); return screen;};
const view = (rows: readonly SceneRow[], now: number, more = {}) => ({now, motion: true, rows: rows.slice(-H), height: H, atEnd: true, words: false, ...more});
const sum = (rows: readonly (LightRow | undefined)[], y: number) => {
  const row = rows[y]?.ink, page = Number.parseInt(palette.bg.slice(1), 16);
  return row ? row.reduce((total, color) => total + Math.abs((color >> 16) - (page >> 16)) + Math.abs((color & 255) - (page & 255)), 0) : 0;
};

test('a sent message lifts the light once; afterwards it lies still and asks for no more frames', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const light = new TimelineLight().over({facts: facts(), owner: 'logox', width: W}), rows = talk(3, 10_000);
    const middle = [];
    for (let now = 10_020; now < 13_300; now += 33) {
      const {rows: lit, busy} = light.paint(view(rows, now));
      if (now < 13_000) assert.ok(busy && busy <= 34, theme + ' moves at ' + now);
      middle.push(sum(lit, 12));
    }
    const peak = middle.indexOf(Math.max(...middle));
    assert.ok(peak > 10 && peak < 60, 'it rises, and sinks for longer: ' + peak);
    const still = light.paint(view(rows, 13_400)), later = light.paint(view(rows, 20_000));
    assert.equal(still.busy, undefined); assert.equal(later.busy, undefined);
    for (let y = 0; y < H; y++) assert.equal(later.rows[y], still.rows[y], 'the same light, not an equal one');
    assert.ok(sum(still.rows, 12) < middle[peak]! / 4);
    assert.ok(sum(still.rows, H - 1) > 0, 'a line of light stays under the page');
  }
});

test('an older conversation, a view of the past and Animations off do not lift it', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const light = () => new TimelineLight().over({facts: facts(), owner: 'logox', width: W});
  assert.equal(light().paint(view(talk(3, 10_000), 60_000)).busy, undefined);
  assert.equal(light().paint(view(talk(3, 10_000), 10_020, {atEnd: false})).busy, undefined);
  const still = light().paint(view(talk(3, 10_000), 10_020, {motion: false}));
  assert.equal(still.busy, undefined); assert.ok(sum(still.rows, H - 1) > 0);
});

test('whoever works raises the light at their place and takes it along when they stop', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const lights = new TimelineLight(), rows = talk(3), quiet = lights.over({facts: facts(), owner: 'logox', width: W}).paint(view(rows, 1000)).rows[H - 2]!.ink;
  let light = lights.over({facts: facts({techne: {status: 'running', label: 'Writing index.html'}}), owner: 'logox', width: W}), lit = light.paint(view(rows, 1100));
  for (let now = 1200; now < 6000; now += 100) lit = light.paint(view(rows, now));
  assert.equal(lit.busy, 100);
  const gain = (x: number) => (lit.rows[H - 2]!.ink[x]! >> 8 & 255) - (quiet[x]! >> 8 & 255);
  assert.ok(gain(Math.round(W * .2)) > gain(Math.round(W * .8)) + 3, 'Techne stands on the left');
  light = lights.over({facts: facts(), owner: 'logox', width: W});
  let now = 6000;
  while (light.paint(view(rows, now)).busy) assert.ok((now += 100) < 20_000, 'it comes to rest');
  assert.equal(forceOf({status: 'running', label: 'Writing a.ts', asking: 'approval'}), 0, 'waiting for the person is no work');
  assert.equal(forceOf({status: 'idle'}), 0);
});

test('light takes the place of the page and of the band under a message, never of another ground', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const rows = talk(1), light = new TimelineLight().over({facts: facts(), owner: 'logox', width: W}).paint({...view(rows, 1000), rows}).rows[0]!;
  assert.equal(light.ground, rows[0]!.band!.color);
  const cells = litCells([{text: 'a', bg: palette.bg}, {text: 'b', bg: light.ground!}, {text: '月', bg: '#123456'}, {text: 'c'}], light, 0, 8, palette.bg, palette.fg);
  assert.deepEqual(cells.map(cell => cell.text).slice(0, 5), ['a', 'b', '月', '', 'c']); assert.equal(cells.length, 8);
  const own = '\x1b[48;2;18;52;86m';
  assert.deepEqual(cells.map(cell => cell.style.includes(own)), [false, false, true, true, false, false, false, false]);
  assert.ok(!cells[1]!.style.includes('48;2;' + [1, 3, 5].map(at => Number.parseInt(light.ground!.slice(at, at + 2), 16)).join(';')));
  assert.match(encodeCells(cells), /月/);
});

test('the light comes from behind the composer: it goes on below the conversation without a seam, and clear glass takes it as it is', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const {rows, below} = new TimelineLight().over({facts: facts(), owner: 'logox', width: W - 30, span: W, foot: H + 3}).paint(view(talk(3), 60_000));
    assert.equal(below!.length, 3);
    const step = (a: number, b: number) => Math.max(...[16, 8, 0].map(shift => Math.abs((a >> shift & 255) - (b >> shift & 255))));
    for (let x = 0; x < W - 30; x++) assert.ok(step(rows[H - 1]!.ink[W - 30 + x]!, below![0]![x]!) <= 8, 'no seam at column ' + x);
    for (const row of below!) for (let x = 1; x < W * 2; x++) if (x !== W) assert.ok(step(row[x - 1]!, row[x]!) <= 6, 'it runs out softly beside the conversation');
    const page = Number.parseInt(palette.bg.slice(1), 16);
    assert.equal(lightened(palette.bg, below![2]![20]!, page).toLowerCase(), '#' + below![2]![20]!.toString(16).padStart(6, '0'));
    assert.equal(lightened('#445566', page, page), '#445566');
  }
});

test('only Retro Modern lights the conversation', () => {
  applyThemePreset('moonlight', 'retro-modern'); assert.ok(lightShell());
  setActiveTheme('logox', 'classic'); assert.equal(lightShell(), undefined);
});

test('frame by frame the screen is the same as drawn anew: while members work, words stream, the page scrolls and the dock changes', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const rows = talk(12), width = W + 1, edge = (y: number) => `\x1b[${y + 1};1H\x1b[0m\x1b[48;2;11;18;38m\x1b[38;2;40;60;100m${'▄'.repeat(W)}\x1b[0m`;
  const lights = new TimelineLight(), busy = lights.over({facts: facts({logox: {status: 'running', label: 'Replying'}, kalon: {status: 'running', label: 'Thinking'}}), owner: 'logox', width, foot: H + 3, edge: H});
  let last: ReturnType<PlaneLight['paint']> | undefined;
  const kept: PlaneLight = {width, edge: H, paint: view => last = busy.paint(view)};
  const screen = screenOf(), plane = new TerminalPlane(text => screen.write(text));
  const pet = (x: number, y: number) => ({animate: (_: number, __: boolean, at: (x: number, y: number) => string | undefined) => ({cells: [{x, y, text: '▄', color: '#dd6677', bg: at(x, y)}], sprites: [], busy: false})});
  try {
    screen.write('\x1b[?1049h' + edge(H)); plane.afterInkWrite('\x1b[?1049h' + edge(H));
    let start = rows.length - H;
    const steps: [number, object][] = [[0, {}], [0, {}], [-3, {}], [-3, {}], [2, {}], [0, {perch: pet(9, H - 2)}], [0, {perch: pet(10, H - 2)}], [4, {streaming: true}], [0, {}],
      [0, {scroller: {x: W - 2, width: 2, hovered: false, paint: () => ({lines: Array.from({length: H}, (_, y) => [{text: y % 3 ? '  ' : ' ─', color: '#8899aa'}])})}, width: W - 2}], [-1, {width: W - 2}], [0, {}]];
    for (const [i, [move, more]] of steps.entries()) {
      start = Math.min(rows.length - H, start + move);
      const frame = {rows: rows.slice(start, start + H), start, totalRows: rows.length, width: W, height: H, selection: null, motion: true, ...more};
      plane.present({...frame, light: kept}); plane.flush();
      const full = screenOf(), anew = new TerminalPlane(text => full.write(text)), shown = last!;
      try {
        full.write('\x1b[?1049h' + edge(H)); anew.afterInkWrite('\x1b[?1049h' + edge(H));
        anew.present({...frame, light: {width, edge: H, paint: () => shown}}); anew.flush();
        assert.deepEqual(screen.lines, full.lines, 'step ' + i);
        assert.deepEqual(screen.backgroundColors, full.backgroundColors, 'grounds of step ' + i);
        // A blank keeps whatever ink came before it; only the lower halves of open page have to agree.
        const lower = (from: TerminalScreen) => from.lines.map((line, y) => /^[▄ ]*$/.test(line) ? [...line].map((glyph, x) => glyph === '▄' && from.foregroundColors[y]![x]) : []);
        assert.deepEqual(lower(screen), lower(full), 'lower halves of step ' + i);
      } finally {anew.dispose(); full.destroy();}
    }
    assert.notEqual(screen.backgroundColors[H]![40], palette.bg.toLowerCase(), 'the half cells over the composer go on with the light');
  } finally {plane.dispose(); screen.destroy();}
});
