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
