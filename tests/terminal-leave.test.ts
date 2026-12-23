import assert from 'node:assert/strict';
import test from 'node:test';
import {LEAVE_TERMINAL, leaveTerminal} from '../src/terminal-launch.js';

test('an exit that cannot wait for the renderer turns every input mode off, shows the cursor and leaves the alternate screen last', () => {
  for (const mode of [9001, 2004, 1004, 1006, 1003, 1002, 1000]) assert.ok(LEAVE_TERMINAL.includes(`\x1b[?${mode}l`), `mode ${mode} is turned off`);
  assert.ok(LEAVE_TERMINAL.startsWith('\x1b[?2026l'), 'an open synchronized frame is closed first');
  assert.ok(LEAVE_TERMINAL.endsWith('\x1b[?25h\x1b[?1049l'));
});

test('the sequence is written once to a terminal and never to a pipe', t => {
  const stdout = process.stdout, own = Object.getOwnPropertyDescriptor(stdout, 'isTTY'), written: string[] = [];
  const write = t.mock.method(stdout, 'write', (text: string) => {written.push(text); return true;});
  try {
    Object.defineProperty(stdout, 'isTTY', {value: false, configurable: true}); leaveTerminal();
    Object.defineProperty(stdout, 'isTTY', {value: true, configurable: true}); leaveTerminal();
  } finally {
    write.mock.restore();
    if (own) Object.defineProperty(stdout, 'isTTY', own); else Reflect.deleteProperty(stdout, 'isTTY');
  }
  assert.deepEqual(written.filter(text => text === LEAVE_TERMINAL), [LEAVE_TERMINAL]);
});
