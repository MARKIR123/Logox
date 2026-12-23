import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {act} from 'react';
import {renderToString} from 'ink';
import {SettingsPractice, SettingsPreview, type PracticeResult} from '../src/tui/gallery/settings-practice.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {CaseInput} from './ui-cases-app.js';
import {TerminalScreen} from './terminal-screen.js';

const environment = Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

async function open(t: test.TestContext, pending = false, width = 80, height = 20) {
  const input = new CaseInput(), output = new TerminalScreen(), results: PracticeResult[] = [];
  output.resize(width, height);
  const listeners = new Set<(event: SgrMouseEvent) => void>();
  let app!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    app = renderTerminal(<MouseHost color="#ff8800" subscribe={listener => {
      listeners.add(listener); return () => {listeners.delete(listener);};
    }}><SettingsPractice width={width} height={height} pending={pending} onFinish={result => results.push(result)}/></MouseHost>,
    {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false});
  });
  t.after(async () => {await act(async () => app.unmount()); await app.waitUntilExit(); input.destroy(); output.destroy();});
  const flush = async () => act(async () => {await app.waitUntilRenderFlush();});
  await flush();
  const screen = () => output.lines.join('\n');
  const key = async (text: string) => {
    await act(async () => {input.write(text); if (text === '\x1b') await delay(40);});
    await flush();
  };
  const mouse = async (label: string, action: 'press' | 'move') => {
    const y = output.lines.findIndex(line => line.includes(label));
    assert.ok(y >= 0, screen());
    const x = output.lines[y]!.indexOf(label);
    await act(async () => {for (const listener of listeners) listener({x, y, button: 0, action});});
    await flush();
  };
  return {screen, results, key, mouse};
}

test('hover leaves Enter on Motion; Escape cancels confirmation without dropping the draft', async t => {
  const ui = await open(t);
  assert.match(ui.screen(), /Practice/);
  await ui.mouse('Speed ', 'move');
  assert.match(ui.screen(), /❯ Motion/);
  await ui.key('\r');
  assert.match(ui.screen(), /Motion +\[✓\]/);
  assert.match(ui.screen(), /1 unsaved/);
  await ui.key('\x1b');
  assert.match(ui.screen(), /Discard 1 unsaved/);
  await ui.key('\x1b');
  assert.doesNotMatch(ui.screen(), /Discard 1/);
  assert.match(ui.screen(), /1 unsaved/);
  assert.deepEqual(ui.results, []);
  await ui.key('\x13');
  assert.deepEqual(ui.results, ['saved']);
});

test('a compact pending practice opens directly at confirmation and accepts a footer click', async t => {
  const ui = await open(t, true, 38, 16);
  assert.match(ui.screen(), /Practice/);
  assert.match(ui.screen(), /Discard 1 unsaved/);
  await ui.mouse('y Discard', 'press');
  assert.deepEqual(ui.results, ['discarded']);
});

test('returning to the original value closes without a discard prompt', async t => {
  const ui = await open(t, true);
  await ui.key('n');
  await ui.key('\r');
  await ui.key('\x1b');
  assert.deepEqual(ui.results, ['closed']);
});

test('below the real page floor the user can still leave and see the required size', async t => {
  const ui = await open(t, false, 37, 16);
  assert.match(ui.screen(), /Practice.*38 cols/);
  await ui.key('\x1b');
  assert.deepEqual(ui.results, ['closed']);
});

test('the directory preview never takes focus or shows an inert close prompt', t => {
  t.mock.property(environment, 'IS_REACT_ACT_ENVIRONMENT', false);
  for (const pending of [true, false]) {
    const frame = renderToString(<SettingsPreview width={54} height={9} pending={pending}/>, {columns: 54});
    assert.match(frame, /Motion/);
    assert.equal(frame.includes('Discard 1 unsaved'), pending);
    const small = renderToString(<SettingsPreview width={33} height={6} pending={pending}/>, {columns: 33});
    assert.doesNotMatch(small, /Esc Close/);
  }
});
