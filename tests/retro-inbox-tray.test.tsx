import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {applyUiSettings} from '../src/config/ui-settings.js';
import {RuntimeStore} from '../src/runtime/store.js';
import type {MailboxItem, MailboxSource} from '../src/runtime/mailbox.js';
import {palette} from '../src/tui/appearance/theme.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
// The critters move behind the glass; these tests compare whole screens.
applyUiSettings({theater: 'off'});

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

test('Retro Modern opens a report over the conversation: nothing behind it moves, clicks stay on the glass, and closing gives every row back', {timeout: 15000}, async () => {
  const before = {name: activeTheme(), family: activeThemeFamily()}, input = new Input(), output = new TerminalScreen(), store = new RuntimeStore();
  applyThemePreset('moonlight', 'retro-modern'); setActiveTheme('moonlight', 'retro-modern');
  output.columns = 100; output.rows = 34;
  store.activities.create({sessionId: 's', activityId: 'run', ownerId: 'logox', kind: 'director', title: 'run', status: 'running', stage: 'Working', detail: ''});
  store.message('s', 'logox', 'user', 'run goal', {activityId: 'run', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', Array.from({length: 40}, (_, index) => `- talk ${index + 1}`).join('\n'), {activityId: 'run'});
  const item = {id: 'r1', ownerId: 'logox', from: 'techne', kind: 'report', title: 'Fix the parser', time: Date.now(), entries: [{id: 'r1', time: Date.now(), body: 'It parses.\n\n- one\n- two'}]} as unknown as MailboxItem;
  const mailbox: MailboxSource = {items: owner => owner === 'logox' ? [item] : [], revision: () => 1, subscribe: () => () => {}, send: async () => {}};
  let instance!: ReturnType<typeof renderTerminal>;
  const flush = () => act(async () => {await instance.waitUntilRenderFlush(); await new Promise(resolve => setTimeout(resolve, 60));});
  const key = async (text: string) => {await act(async () => {input.write(text);}); await flush();};
  const click = async (x: number, y: number) => {for (const end of ['M', 'm']) await key(`\x1b[<0;${x + 1};${y + 1}${end}`);};
  // Open page is drawn in half cells where light lies on it.
  const words = (lines: readonly string[]) => lines.map(line => line.replaceAll('▄', ' ').trimEnd());
  const row = (words: string) => output.lines.findIndex(line => line.includes(words)), away = '\x1b[<35;60;3M';
  try {
    await act(async () => {instance = renderTerminal(<App projectRoot={process.cwd()} store={store} sessionId="s" stage mailbox={mailbox} getStatus={() => ({ownerId: 'logox', name: 'Logox', state: 'running'})}
      onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>, {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    await flush(); await key(away);
    const calm = [...output.lines], colours = JSON.stringify(output.backgroundColors), head = row('Fix the parser');
    assert.ok(head > 0 && calm[head]!.includes('Send now'));
    assert.match(calm[head - 1]!, /Inbox/); assert.equal(calm[head - 2]!.replaceAll('▄', '').trim(), '', 'a free row of glass above the title');
    await click(20, head);
    const open = [...output.lines], body = row('It parses.'), top = row('  Inbox') - 1;
    assert.ok(body > 0 && top < head - 2, 'it grew upwards');
    assert.deepEqual(words(open.slice(0, top)), words(calm.slice(0, top)), 'the conversation stands still');
    await click(20, body);
    assert.equal(row('It parses.'), -1, 'a click on the words closes them again');
    await key(away);
    assert.deepEqual(words(output.lines), words(calm));
    // Logox is at work, so the light under the conversation has moved a little meanwhile. Glass left behind would be far off.
    const same = (a: string | undefined, b: string | undefined) => [1, 3, 5].every(at => Math.abs(Number.parseInt((a ?? palette.bg).slice(at, at + 2), 16) - Number.parseInt((b ?? palette.bg).slice(at, at + 2), 16)) <= 6);
    const was = JSON.parse(colours) as string[][], left = output.backgroundColors.flatMap((line, y) => Array.from(line, (color, x) => same(color, was[y]![x]) ? '' : `${x},${y}: ${was[y]![x]} is ${color}`)).filter(Boolean);
    assert.deepEqual(left, []);
  } finally {
    await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();
    setActiveTheme(before.name, before.family); applyTheme();
  }
});
