import assert from 'node:assert/strict';
import test from 'node:test';
import {InkShadow} from '../src/tui/terminal/ink-shadow.js';
import {TerminalScreen} from './terminal-screen.js';

const paint = (shadow: InkShadow, y: number, span: number): string => shadow.paintRow(y, span, '\x1b[0m', '');

test('the Ink shadow follows relative moves, partial line updates and erases like a terminal', () => {
  const shadow = new InkShadow(), screen = new TerminalScreen();
  screen.columns = 30; screen.rows = 6;
  const write = (text: string) => {shadow.write(text); screen.write(text);};
  write('\x1b[?1049h\x1b[1;1H\x1b[Jone\nplain \x1b[48;2;1;2;3mtwo\x1b[0m\n三个字 wide\nlast');
  write('\x1b[3A\x1b[2K\x1b[Gone!\x1b[1B\x1b[6G\x1b[K\x1b[48;2;1;2;3mTWO\x1b[0m\x1b[2E\x1b[4G\x1b[Kmost');
  const replay = new TerminalScreen();
  replay.columns = 30; replay.rows = 6;
  for (let y = 0; y < 4; y++) replay.write(paint(shadow, y, 30));
  assert.deepEqual(replay.lines, screen.lines);
  assert.deepEqual(replay.backgroundColors.map(row => row.filter(Boolean)), screen.backgroundColors.map(row => row.filter(Boolean)));
  assert.equal(shadow.bgAt(6, 1), '#010203');
  assert.equal(shadow.bgAt(0, 1), undefined);
});

test('rows Ink erased paint as blanks once the shadow has seen Ink write', () => {
  const shadow = new InkShadow();
  assert.equal(shadow.has(3), false, 'nothing is known before Ink writes');
  shadow.write('\x1b[4;1Hmenu\x1b[4;1H\x1b[2K');
  assert.equal(shadow.has(3), true);
  assert.equal(paint(shadow, 3, 5), '\x1b[4;1H\x1b[0m     \x1b[0m');
});

test('Ink style replay stays bounded across frames with selective resets and no SGR 0', () => {
  const shadow = new InkShadow();
  const line = '\x1b[7;1H\x1b[1;38;2;2;3;4mA\x1b[22;39m\x1b[48;2;10;20;30mB\x1b[49mC';
  shadow.write(line);
  const first = paint(shadow, 6, 3);
  for (let i = 0; i < 1000; i++) shadow.write(line);
  assert.equal(paint(shadow, 6, 3).length, first.length);
  assert.equal(first, '\x1b[7;1H\x1b[0m\x1b[1m\x1b[38;2;2;3;4mA\x1b[0m\x1b[48;2;10;20;30mB\x1b[0mC\x1b[0m');
  assert.equal(shadow.bgAt(1, 6), '#0a141e');
  assert.equal(shadow.bgAt(2, 6), undefined);
});

test('damage includes relative Ink updates and erases while storage is limited to the dock', () => {
  const shadow = new InkShadow();
  shadow.write('\x1b[6;1Hhistory\nA三个B\ncomposer', 6, 7);
  assert.equal(shadow.textAt(5), '');
  assert.equal(shadow.textAt(7), '');
  assert.equal(shadow.paintRow(6, 20, '', '', 2, 4), '\x1b[7;2H三个', 'both wide glyphs restored whole');
  shadow.endFrame();
  shadow.write('\x1b[A\x1b[3G\x1b[2X\x1b[B\x1b[J', 6, 7);
  assert.equal(shadow.intersects(6, 1, 1), false);
  assert.equal(shadow.intersects(6, 2, 2), true);
  assert.equal(shadow.intersects(6, 4, 1), false);
  assert.equal(shadow.intersects(7, 1, 1), false);
  assert.equal(shadow.intersects(8, 0, 1), true);
  shadow.endFrame();
  assert.equal(shadow.intersects(8, 0, 1), false);
});
