import assert from 'node:assert/strict';
import test from 'node:test';
import {renderToString} from 'ink';
import {act} from 'react';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';

import stringWidth from 'string-width';
import {activeTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {Composition} from '../src/tui/gallery/composition.js';

function draw(width: number, height: number, state = 0) {
  const frame = renderToString(<Composition {...{width, height, state}} x={0} y={0} accent={palette.accent} onPick={() => assert.fail()}/>, {columns: width});
  assert.ok(frame.split('\n').length <= height);
  assert.ok(frame.split('\n').every(line => stringWidth(line) <= width));
  assert.doesNotMatch(frame, /❯ (?:Live palette|logox-dark|antigravity-light)/);
  assert.doesNotMatch(frame, /Enter use|Esc cancel|background: off/);
  return frame;
}

test('only the viewport controls respond to clicks, not the theme preview', async t => {
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
  const listeners = new Set<(event: SgrMouseEvent) => void>(), out = new TerminalScreen(), picks: number[] = [];
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(<MouseHost subscribe={f => {listeners.add(f); return () => listeners.delete(f);}} color={palette.accent}>
      <Composition width={76} height={15} state={0} x={4} y={3} accent={palette.accent} onPick={index => picks.push(index)}/>
    </MouseHost>, {stdout: out, stderr: out, alternateScreen: true, interactive: true, exitOnCtrlC: false, patchConsole: false});
  });
  t.after(async () => {await act(async () => instance.unmount()); out.destroy(); Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');});
  await act(async () => {await instance.waitUntilRenderFlush();});
  const click = async (x: number, y: number) => act(async () => {
    listeners.forEach(f => f({x: x + 4, y: y + 3, button: 0, action: 'press'}));
  });
  await click(5, 3);
  await click(out.lines[1]!.indexOf('Read-only'), 1);
  await click(out.lines[0]!.indexOf('Enter'), 0);
  await click(out.lines[0]!.indexOf('Narrow'), 0);
  await click(out.lines[0]!.indexOf('Tight'), 0);
  assert.deepEqual(picks, [1, 1, 2]);
});

test('the width choices explain themselves before hover and without the Gallery footer', () => {
  for (const width of [37, 38, 54, 80, 185]) {
    const [controls, preview] = draw(width, 15).split('\n');
    assert.match(controls!, /Width +● *Fit.*○ *Narrow.*○ *Tight.*Enter/);
    assert.doesNotMatch(controls!, /Read-only/);
    assert.match(preview!, /─+ Read-only preview ─+/);
  }
});

test('the theme viewport changes with actual rows as well as columns', () => {
  assert.match(draw(94, 15), /94×15 · Side by side/);
  assert.match(draw(93, 15), /93×15 · List only/);
  assert.match(draw(54, 21), /54×21 · Stacked/);
  assert.match(draw(54, 20), /54×20 · List only/);
  assert.match(draw(53, 21), /53×21 · List only/);
  for (const state of [0, 1, 2]) {
    assert.match(draw(38, 12, state), /38×12 · List only/);
    draw(20, 3, state);
    draw(18, 1, state);
  }
});

test('each size shows exactly one read-only page without applying a preset', t => {
  const original = activeTheme(), before = {...palette};
  t.after(() => setActiveTheme(original));
  for (const name of ['logox-dark', 'antigravity-light']) {
    setActiveTheme(name);
    const frame = draw(108, 24, 1);
    assert.match(frame, /54×24 · Stacked/);
    assert.equal(frame.split(name).length, 2);
    assert.doesNotMatch(frame, /53×24/);
    assert.match(draw(160, 24, 2), /53×24 · List only/);
    const wide = draw(213, 51, 1);
    assert.match(wide, /○ Fit 213 +● Narrow 54 +○ Tight 53/);
    assert.equal(wide.split(name).length, 2);
    assert.doesNotMatch(wide, /158×51|Side by side/);
    assert.equal(activeTheme(), name);
    assert.deepEqual(palette, before);
  }
});
