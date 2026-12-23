import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import chalk from 'chalk';
import {createElement} from 'react';
import {Box, Text} from 'ink';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {pageGlass} from '../src/tui/appearance/page-ground.js';
import {hexLuminance} from '../src/tui/appearance/lighting.js';
import {glassPane, glassTone} from '../src/tui/retro/glass.js';
import {PageGlass} from '../src/tui/retro/page.js';
import {glassLook} from '../src/tui/retro/sheet.js';
import {pagePane, stirPage, WATER_MS} from '../src/tui/retro/water.js';
import {setTerminalFocus} from '../src/tui/terminal/focus.js';
import {InkShadow} from '../src/tui/terminal/ink-shadow.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setTerminalFocus(undefined); setActiveTheme(before.name, before.family); applyTheme();});

const WIDTH = 60, HEIGHT = 20;
const code = (kind: 38 | 48, hex: string) => `\x1b[${kind};2;${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(';')}m`;
const ink = () => Array.from({length: HEIGHT}, (_, y) => `\x1b[${y + 1};1H${code(48, pageGlass())}${code(38, palette.fg)}${(y % 3 ? '  ❯ 中文标题 and words' : '').padEnd(y % 3 ? WIDTH - 4 : WIDTH)}\x1b[0m`).join('');
const screenOf = (...texts: string[]) => {const shadow = new InkShadow(); for (const text of texts) shadow.write(text); return Array.from({length: HEIGHT}, (_, y) => Array.from({length: WIDTH}, (_, x) => shadow.cellAt(x, y)));};

test('water that runs on paints few cells, and the screen is the one a whole new frame would give', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const page = new PageGlass(), out = [ink(), page.after(ink(), WIDTH, HEIGHT)], first = out[1]!.length;
    for (let i = 0; i < 25; i++) out.push(page.stir(WIDTH, HEIGHT, WATER_MS));
    assert.ok(out.slice(2).join('').length > 0, 'it moves');
    assert.ok(out.slice(2).every(text => text.length < first && !/\x1b\[[02]?[JK]/.test(text)), 'never a whole screen, never an erase');
    assert.deepEqual(screenOf(...out), screenOf(ink(), new PageGlass().after(ink(), WIDTH, HEIGHT)));
    // A pointer that moves over the page finds the water where it is.
    assert.equal(page.moved(WIDTH, HEIGHT), '');
  }
});

test('a moving page survives a selection change, wide styled text, and leaving the alternate screen', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const page = new PageGlass(), screen = new InkShadow();
    for (const selected of [2, 10, 17]) {
      const frame = '\x1b[1;1H\x1b[J' + Array.from({length: HEIGHT}, (_, y) =>
        `\x1b[${y + 1};1H${code(48, pageGlass())}${code(38, palette.fg)}  ${y === selected ? '❯' : ' '} \x1b[1;3;4m中文\x1b[22;23;24m text${' '.repeat(WIDTH - 13)}\x1b[0m`).join('') + '\x1b[3;8H\x1b[1m';
      screen.write(page.instead(frame, WIDTH, HEIGHT)!);
      for (let i = 0; i < 6; i++) screen.write(page.stir(WIDTH, HEIGHT, WATER_MS));
      const expected = new InkShadow(); expected.write(new PageGlass().instead(frame, WIDTH, HEIGHT)!);
      for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) assert.deepEqual(screen.cellAt(x, y), expected.cellAt(x, y), `${theme} ${x},${y}`);
      assert.deepEqual(screen.cursor, expected.cursor); assert.equal(screen.rendition, expected.rendition);
      assert.equal(page.moved(WIDTH, HEIGHT), '');
    }
    assert.equal(page.after('\x1b[?1049l', WIDTH, HEIGHT), '');
    assert.equal(page.stir(WIDTH, HEIGHT, WATER_MS), '');
  }
});

test('rows the terminal plane paints and pages over a conversation stay out of it', () => {
  const page = new PageGlass(), start = [ink(), page.after(ink(), WIDTH, HEIGHT, y => y > 9)];
  const later = [...start, ...Array.from({length: 20}, () => page.stir(WIDTH, HEIGHT, WATER_MS, y => y > 9))];
  assert.deepEqual(screenOf(...later).slice(10), screenOf(...start).slice(10));
  assert.notDeepEqual(screenOf(...later).slice(0, 10), screenOf(...start).slice(0, 10));
  const pane = new PageGlass(); pane.after(ink(), WIDTH, HEIGHT, undefined, () => () => undefined);
  assert.equal(pane.afloat, false);
  assert.equal(pane.stir(WIDTH, HEIGHT, 5000), '');
});

test('the quick glass of moving water is the glass a page opens with', () => {
  const channels = (color: string) => [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16));
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    const look = {...glassLook(), picture: true, rim: 0};
    for (const color of ['#203050', '#8090B0', '#F0F0F0', '#101010']) {
      const flat = glassPane(() => ({top: color, bottom: color}), {x: 0, y: 0, width: 4, height: 2}, look)[0]![0]!, quick = glassTone(look)(...channels(color) as [number, number, number]);
      assert.ok(channels(flat).every((value, i) => Math.abs(value - channels(quick)[i]!) <= 2), `${color} ${flat} ${quick}`);
    }
    // Brighter light behind the glass never comes out darker.
    const steps = Array.from({length: 40}, (_, i) => hexLuminance(glassTone(look)(i * 6, i * 6, i * 6)));
    assert.ok(steps.every((value, i) => !i || value >= steps[i - 1]! - 0.004));
  }
  const still = pagePane(WIDTH, HEIGHT); stirPage(WIDTH, HEIGHT, 0);
  assert.ok(pagePane(WIDTH, HEIGHT).every((row, y) => row === still[y]), 'no time, no change');
});

test('the water rests without motion and while the terminal is not in front', async () => {
  const level = chalk.level; chalk.level = 3;
  const run = async (motion: boolean, focus: boolean) => {
    setTerminalFocus(focus);
    const stdout = Object.assign(new PassThrough(), {columns: WIDTH, rows: HEIGHT, isTTY: true}), stdin = Object.assign(new PassThrough(), {isTTY: true, setRawMode: () => stdin, ref() {}, unref() {}});
    let bytes = 0; stdout.on('data', chunk => {bytes += chunk.length;});
    const app = renderTerminal(createElement(Box, {width: WIDTH, height: HEIGHT, backgroundColor: pageGlass()}, createElement(Text, null, 'Settings')),
      {stdout: stdout as never, stdin: stdin as never, alternateScreen: true, interactive: true, patchConsole: false, motion: () => motion});
    try {
      await app.waitUntilRenderFlush();
      const rest = bytes; assert.ok(rest > 0);
      await new Promise(resolve => setTimeout(resolve, WATER_MS * 5));
      return bytes - rest;
    } finally {app.unmount();}
  };
  try {
    assert.ok(await run(true, true) > 0);
    assert.equal(await run(false, true), 0);
    assert.equal(await run(true, false), 0);
  } finally {chalk.level = level;}
});
