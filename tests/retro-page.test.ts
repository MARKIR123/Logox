import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {drawsGlass, glassAt, pageGlass, veiledGlass} from '../src/tui/appearance/page-ground.js';
import {PageGlass} from '../src/tui/retro/page.js';
import {glassLook, planRow} from '../src/tui/retro/sheet.js';
import {mixHex} from '../src/tui/appearance/colors.js';
import {TerminalPlane} from '../src/tui/terminal/terminal-plane.js';
import {InkShadow} from '../src/tui/terminal/ink-shadow.js';
import {hexLuminance} from '../src/tui/appearance/lighting.js';
import type {Backdrop} from '../src/tui/retro/glass.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const WIDTH = 50, HEIGHT = 12;
const code = (kind: 38 | 48, hex: string) => `\x1b[${kind};2;${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(';')}m`;
const WORDS = ['Settings ❯ Theme', '中文标题 and 🚀 rocket', '[ ] a box someone typed │ here', '  indented words', '', '╭ not a box'];
/** One row as Ink writes it: moved to, filled on `bg`, then closed. */
const row = (y: number, text: string, bg: string, fg = palette.fg) => `\x1b[${y + 1};1H\x1b[2K${code(48, bg)}${code(38, fg)}${text}${' '.repeat(Math.max(0, WIDTH - cells(text)))}\x1b[39m\x1b[49m`;
const cells = (text: string) => {const shadow = new InkShadow(); shadow.write(text); return shadow.cursor.x;};
const tail = '\x1b[1m' + '\x1b[10;7H';
const frame = (bg: (y: number) => string) => Array.from({length: HEIGHT}, (_, y) => row(y, WORDS[y % WORDS.length]!, bg(y))).join('') + tail;
const shadowOf = (...texts: string[]) => {const shadow = new InkShadow(); for (const text of texts) shadow.write(text); return shadow;};
const moved = (out: string) => [...out.matchAll(/\x1b\[(\d+);1H/g)].map(match => Number(match[1]) - 1);
const look = (shadow: InkShadow, x: number, y: number) => {const cell = shadow.cellAt(x, y); return cell && [cell.text, ...(cell.style.match(/\x1b\[[\d;]*m/g) ?? []).sort()];};
const bare = (bg: string) => () => bg;

test('a separated band keeps its own rows during page paint and restoration', () => {
  const page = new PageGlass(), plane = new TerminalPlane(() => {});
  const owned = (y: number) => plane.owns(y);
  try {
    const band = {y: 4, width: WIDTH, height: 5, animate: () => ({lines: [], sprites: [], busy: false})};
    plane.present({width: WIDTH, height: 2, rows: [], selection: null, start: 0, band});
    assert.deepEqual(moved(page.after(frame(bare(pageGlass())), WIDTH, HEIGHT, owned)), [2, 3, 9, 10, 11]);
    plane.present({width: WIDTH, height: 3, rows: [], selection: null, start: 0, band});
    assert.deepEqual(moved(page.after(frame(bare(palette.bg)), WIDTH, HEIGHT, owned)), [3, 9, 10, 11]);
    assert.equal(page.active, false);
  } finally {plane.dispose();}
});

test('a frame without the glass colour adds nothing', () => {
  const page = new PageGlass();
  assert.equal(page.after(frame(bare(palette.bg)), WIDTH, HEIGHT), '');
  assert.equal(page.active, false);
});

test('the glass keeps every letter in its cell, and the cursor and rendition Ink left', () => {
  const ink = frame(bare(pageGlass())), out = new PageGlass().after(ink, WIDTH, HEIGHT);
  assert.notEqual(out, '');
  const wrote = shadowOf(ink), screen = shadowOf(ink, out);
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
    const was = wrote.cellAt(x, y)?.text ?? ' ', is = screen.cellAt(x, y)?.text ?? ' ';
    if (was === ' ') assert.ok(is === ' ' || is === '▄', `${x},${y}: "${is}"`); else assert.equal(is, was, `${x},${y}`);
  }
  assert.deepEqual(screen.cursor, wrote.cursor);
  assert.equal(screen.rendition, wrote.rendition);
});

test('a panel on the lower rows leaves the rows above alone', () => {
  const ink = frame(y => y >= 7 ? pageGlass() : palette.bg), out = new PageGlass().after(ink, WIDTH, HEIGHT);
  const screen = shadowOf(ink);
  screen.endFrame(); screen.write(out);
  for (let y = 0; y < HEIGHT; y++) assert.equal(screen.intersects(y, 0, WIDTH), y >= 7, `row ${y}`);
});

test('a pane reaches both sides of the screen, and its prompt casts no light', () => {
  const at = (y: number) => y === 8 || y === 9, words = (mark: string) => Array.from({length: HEIGHT}, (_, y) => row(y, y === 8 ? mark + ' words' : '', at(y) ? pageGlass() : palette.bg)).join('') + tail;
  const paint = (mark: string) => {const ink = words(mark); return shadowOf(ink, new PageGlass().after(ink, WIDTH, HEIGHT));}, prompt = paint('❯'), plain = paint('x');
  for (const y of [8, 9]) {
    assert.notEqual(prompt.bgAt(WIDTH - 1, y), palette.bg.toLowerCase());
    // The cell right after the prompt is plain, as after every symbol.
    for (let x = 2; x < WIDTH; x++) assert.deepEqual(look(prompt, x, y), look(plain, x, y));
  }
});

test('the cell after a symbol has one ground, still or on moving water: a half block would cut off a glyph wider than its column', () => {
  for (const symbol of ['⛶', '⬡', '◨', '⧉']) for (const [text, next] of [[symbol, ' '], ['a', '▄'], ['中', '▄'], ['│', '▄']] as const) {
    const plan = planRow(8, {inks: [{x: 2, text, color: palette.muted}]}, glassLook()), after = text === '中' ? 4 : 3;
    for (const [top, bottom] of [['#102030', '#203040'], ['#182838', '#102838']] as const) {
      const cell = plan.cell(after, top, bottom)!;
      assert.equal(cell.text, next, text);
      if (next === ' ') assert.equal(cell.bg, mixHex(top, bottom, 0.5));
      assert.equal(plan.cell(after + 1, top, bottom)!.text, '▄');
    }
  }
});

test('a closed page gives its rows back exactly as Ink means them', () => {
  const page = new PageGlass(), open = frame(bare(pageGlass())), first = page.after(open, WIDTH, HEIGHT);
  const closed = frame(bare(palette.bg)), second = page.after(closed, WIDTH, HEIGHT);
  assert.equal(page.active, false);
  const meant = shadowOf(open, closed), screen = shadowOf(open, first, closed, second);
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) assert.deepEqual(look(screen, x, y), look(meant, x, y), `${x},${y}`);
  assert.deepEqual(screen.cursor, meant.cursor);
  assert.equal(screen.rendition, meant.rendition);
});

test('rows the terminal plane paints itself are never written', () => {
  const page = new PageGlass(), ink = frame(bare(pageGlass())), first = page.after(ink, WIDTH, HEIGHT, y => y === 1);
  assert.ok(!first.includes('\x1b[2;1H') && first.includes('\x1b[1;1H'));
  assert.ok(!page.after(frame(bare(palette.bg)), WIDTH, HEIGHT, y => y === 1).includes('\x1b[2;1H'));
});

test('only what changed is written again', () => {
  const page = new PageGlass();
  page.after(frame(bare(pageGlass())), WIDTH, HEIGHT);
  assert.equal(page.after('', WIDTH, HEIGHT), '');
  const out = page.after(row(3, 'a new line 中文', pageGlass()) + tail, WIDTH, HEIGHT);
  assert.deepEqual(moved(out), [3]);
});

test('leaving the alternate screen writes nothing', () => {
  const page = new PageGlass();
  page.after(frame(bare(pageGlass())), WIDTH, HEIGHT);
  assert.equal(page.after(frame(bare(pageGlass())) + '\x1b[?1049l', WIDTH, HEIGHT), '');
  assert.equal(page.active, false);
});

const pane = (bg: string) => Array.from({length: HEIGHT}, (_, y) => row(y, y === 8 ? '  words' : '', y === 8 || y === 9 ? bg : palette.bg)).join('') + tail;
const channel = (hex: string, at: number) => Number.parseInt(hex.slice(1 + at * 2, 3 + at * 2), 16);

test('the conversation shines through a pane that lies over it, in its own colours and where it is', () => {
  const ink = pane(pageGlass()), warm: Backdrop = (x, y) => y === 9 && x < 20 ? {top: '#a04020', bottom: '#a04020'} : {top: palette.bg, bottom: palette.bg};
  const calm = shadowOf(ink, new PageGlass().after(ink, WIDTH, HEIGHT)), lit = shadowOf(ink, new PageGlass().after(ink, WIDTH, HEIGHT, undefined, () => warm));
  const gain = (x: number, at: number) => channel(lit.bgAt(x, 9)!, at) - channel(calm.bgAt(x, 9)!, at);
  assert.ok(gain(5, 0) > 60, 'red comes through'); assert.ok(gain(5, 0) > gain(5, 2) + 40, 'and stays red');
  assert.ok(Math.abs(gain(40, 0)) <= 3, 'nothing where nothing lies');
  for (let x = 0; x < WIDTH; x++) assert.equal(lit.cellAt(x, 8)?.text.replace('▄', ' '), calm.cellAt(x, 8)?.text.replace('▄', ' '));
});

test('what moves behind the glass is painted without a frame of Ink, and only then', () => {
  const page = new PageGlass(), ink = pane(pageGlass()); let from = 0;
  const behind = (): Backdrop => (x, y) => y === 9 && x >= from && x < from + 10 ? {top: '#a04020', bottom: '#a04020'} : {top: palette.bg, bottom: palette.bg};
  assert.equal(page.moved(WIDTH, HEIGHT, undefined, behind), '', 'no pane yet');
  const first = page.after(ink, WIDTH, HEIGHT, undefined, behind);
  assert.equal(page.moved(WIDTH, HEIGHT, undefined, behind), '');
  from = 25; const next = page.moved(WIDTH, HEIGHT, undefined, behind), screen = shadowOf(ink, first, next);
  assert.ok(channel(screen.bgAt(30, 9)!, 0) > channel(screen.bgAt(5, 9)!, 0) + 60);
  assert.deepEqual(screen.cursor, shadowOf(ink).cursor);
  assert.equal(page.moved(WIDTH, HEIGHT, y => y === 8 || y === 9, behind), '', 'rows of the plane stay its own');
});

test('quiet words on the pane stay readable over any message of the conversation', () => {
  const contrast = (a: string, b: string) => {const [x, y] = [hexLuminance(a), hexLuminance(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);};
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const ink = pane(pageGlass());
    for (const color of [palette.fg, palette.accent, palette.warning, palette.question, palette.line]) {
      const words: Backdrop = x => ({top: palette.bg, bottom: palette.bg, ...(x % 6 < 5 ? {ink: color} : {})});
      const screen = shadowOf(ink, new PageGlass().after(ink, WIDTH, HEIGHT, undefined, () => words));
      const worst = Math.min(...Array.from({length: WIDTH - 1}, (_, x) => contrast(screen.bgAt(x, 8)!, palette.fg)));
      assert.ok(worst >= 4.5, `${theme} ${color} ${worst.toFixed(2)}`);
    }
  }
});

test('a colour rising over the glass covers it by its share, and its mark does not outlive the pane', () => {
  const solid = '#335577', veiled = (share: number, mark: string) => {const ink = pane(veiledGlass(mark, {color: solid, share})); assert.ok(drawsGlass(ink)); return shadowOf(ink, new PageGlass().after(ink, WIDTH, HEIGHT)).bgAt(20, 9)!;};
  const far = (color: string) => [0, 1, 2].reduce((sum, at) => sum + Math.abs(channel(color, at) - channel(solid, at)), 0);
  const quarter = far(veiled(0.25, '#101112')), half = far(veiled(0.5, '#101113')), most = far(veiled(0.95, '#101114'));
  assert.ok(quarter > half && half > most && most < 20, [quarter, half, most].join(' '));
  for (let n = 0; n < 6; n++) veiledGlass('#20202' + n, {color: solid, share: 0.5});
  assert.equal(glassAt('#101112'), undefined);
});

const whole = (rows: readonly string[], bg: (y: number) => string) => '\x1b[22m\x1b[1;1H\x1b[J' + rows.map((text, y) => row(y, text, bg(y))).join('') + tail;
const same = (is: InkShadow, meant: InkShadow, name: string) => {
  for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
    const [a, b] = [is.cellAt(x, y), meant.cellAt(x, y)];
    assert.deepEqual([a?.text ?? ' ', a?.bg], [b?.text ?? ' ', b?.bg], `${name} ${x},${y}`);
  }
  assert.deepEqual(is.cursor, meant.cursor, name); assert.equal(is.rendition, meant.rendition, name);
};

test('one frame in final colours leaves the same screen as the glass painted over Ink, and never clears it', () => {
  const lines = Array.from({length: HEIGHT}, (_, y) => WORDS[y % WORDS.length]!), edit = (y: number, text: string) => lines.map((line, at) => at === y ? text : line);
  const page = bare(pageGlass()), part = (y: number) => y >= 7 ? pageGlass() : palette.bg;
  const frames: [string, string][] = [['opens', whole(lines, page)], ['nothing new', whole(lines, page)], ['wide letters move', whole(edit(1, '文标题 and 🚀 rocket'), page)],
    ['one row, no clear', '\x1b[22m' + row(3, 'changed', pageGlass()) + tail], ['shrinks to a panel', whole(lines, part)], ['words above the panel', whole(edit(2, 'new words'), part)],
    ['the panel grows', whole(lines, page)], ['closes', whole(lines, bare(palette.bg))]];
  const now = new PageGlass(), old = new PageGlass(), is = new InkShadow(), meant = new InkShadow();
  for (const [name, ink] of frames) {
    const text = now.instead(ink, WIDTH, HEIGHT); assert.ok(text !== undefined, name);
    assert.ok(!/\x1b\[\d*[JK]/.test(text), name);
    is.write(text); meant.write(ink); meant.write(old.after(ink, WIDTH, HEIGHT)); same(is, meant, name);
    assert.equal(now.active, old.active, name);
    if (name === 'nothing new') assert.ok(text.length < 60, 'a pointer that changes nothing sends nothing');
    if (name === 'one row, no clear') assert.ok(text.length < 600, String(text.length));
  }
});

test('modes and cursor visibility pass through, and what cannot be followed is left to the old way', () => {
  const page = new PageGlass(), ink = '\x1b[?25l' + whole(WORDS, bare(pageGlass())) + '\x1b[6 q\x1b]0;title\x07\x1b[?25h';
  assert.ok(page.instead(ink, WIDTH, HEIGHT)!.endsWith('\x1b[?25l\x1b[6 q\x1b]0;title\x07\x1b[?25h'));
  assert.equal(page.instead('\x1b[2S', WIDTH, HEIGHT), undefined); assert.equal(page.instead('\x1b[?1049l', WIDTH, HEIGHT), undefined);
  assert.equal(new PageGlass().instead(row(3, 'half a memory', pageGlass()), WIDTH, HEIGHT), undefined, 'the rest of the screen was never seen');
  const mixed = new PageGlass(), full = whole([...WORDS, ...WORDS], bare(pageGlass())); mixed.after(full, WIDTH, HEIGHT);
  assert.ok(moved(mixed.instead(full, WIDTH, HEIGHT)!).length === 0, 'rows the old way painted are known');
});

test('rows the plane takes over are blanked once and then left alone', () => {
  const page = new PageGlass(); page.instead(whole(WORDS, bare(pageGlass())), WIDTH, HEIGHT);
  const closed = whole([], bare(palette.bg)), owned = (y: number) => y < 6;
  assert.ok(moved(page.instead(closed, WIDTH, HEIGHT, owned)!).includes(2));
  assert.deepEqual(moved(page.instead(closed, WIDTH, HEIGHT, owned)!), []);
});
