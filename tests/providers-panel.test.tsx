import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {TerminalScreen} from './terminal-screen.js';
import type {ProviderRow} from '../src/runtime/command-surface.js';
import {SELECT_LEAD} from '../src/tui/appearance/selection.js';
import {ProvidersPanel} from '../src/tui/panels/providers-page.js';
import {providerDetails} from '../src/tui/panels/providers-layout.js';
import {displayWidth} from '../src/tui/terminal/text.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode() {return this;} ref() {} unref() {}}
const rows: ProviderRow[] = ['alpha', 'bravo'].map((name, i) => ({kind: 'provider', name, current: i === 0,
  auth: 'API key', state: 'idle', ...(i === 0 ? {currentModel: 'alpha-model-0'} : {}), baseUrl: 'https://' + name + '.example/v1', status: 'Not tested', models: Array.from({length: 12}, (_, n) => ({
    current: i === 0 && n === 0, id: name + ':raw:' + n, name: name + '-model-' + n, window: '128k', marks: 'T2', thinking: 'low / medium / high', offline: n === 1,
  }))}));
async function mount(width: number, confirm?: {tabId: string; prompt: string; action: string}, data = rows, height = 18) {
  const input = new Input(), screen = new TerminalScreen(), actions: string[] = [];
  screen.columns = width; screen.rows = height;
  const listeners = new Set<(event: SgrMouseEvent) => void>();
  let ui!: ReturnType<typeof renderTerminal>;
  const flush = async () => act(async () => {await ui.waitUntilRenderFlush();});
  await act(async () => {
    ui = renderTerminal(<MouseHost color="#ff8800" subscribe={fn => {listeners.add(fn); return () => {listeners.delete(fn);};}}>
      <ProvidersPanel tab={{id: 'providers', title: 'Providers', lines: [], rows: data}} width={width} height={height} confirm={confirm}
        onAction={(_, name) => actions.push(name)} onClose={() => actions.push('close')}/>
    </MouseHost>, {stdin: input, stdout: screen, stderr: screen, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
  });
  await flush();
  const text = () => screen.lines.join('\n');
  return {text, actions, screen, async key(value: string) {await act(async () => {input.write(value);}); await flush();},
    async mouse(label: string, action: SgrMouseEvent['action'] = 'press') {
      const y = screen.lines.findIndex(line => line.includes(label));
      assert.ok(y >= 0, label + '\n' + text());
      const x = screen.lines[y]!.indexOf(label);
      await act(async () => {for (const fn of listeners) fn({x, y, button: 0, action});}); await flush();
    },
    async close() {await act(async () => ui.unmount()); await ui.waitUntilExit(); input.destroy(); screen.destroy();}};
}

test('tab changes, paging, wheel and model clicks only browse; Enter uses the raw id', async t => {
  const ui = await mount(112); t.after(ui.close);
  assert.match(ui.text(), /○ alpha +○ bravo +\+ Connect/);
  await ui.key('d'); assert.match(ui.text(), /bravo\.example/);
  await ui.key('s'); await ui.key('d'); assert.match(ui.text(), /Enter Refresh models/);
  await ui.key('s'); await ui.key('\x1b[6~'); assert.match(ui.text(), /bravo-model-11/);
  await ui.key('\x1b[5~'); await ui.mouse('bravo-model-0', 'wheel_down');
  await ui.mouse('bravo-model-1'); await ui.mouse('bravo-model-1');
  assert.deepEqual(ui.actions, []);
  await ui.key('\r'); assert.deepEqual(ui.actions, ['use:bravo:bravo:raw:1']);
  await ui.key('['); await ui.key('\t'); assert.match(ui.text(), /bravo\.example/);
  await ui.mouse('In use'); assert.match(ui.text(), /alpha\.example/);
  await ui.mouse('○ alpha', 'wheel_down'); assert.match(ui.text(), /bravo\.example/);
  await ui.mouse('r Refresh'); await ui.mouse('t Test'); await ui.mouse('x Log out');
  assert.deepEqual(ui.actions.slice(1), ['refresh:bravo', 'test:bravo', 'logout:bravo']);
});

test('Connect, key and account management are explicit, distinct actions', async t => {
  const ui = await mount(112, undefined, [rows[0]!, {...rows[1]!, account: true}]); t.after(ui.close);
  await ui.mouse('+ Connect'); assert.match(ui.text(), /Open \/login/); assert.deepEqual(ui.actions, []);
  await ui.key('d'); await ui.key('\r'); assert.deepEqual(ui.actions, []); assert.match(ui.text(), /▸ c Connect/);
  await ui.key('\r'); await ui.key('2'); await ui.key('k'); assert.doesNotMatch(ui.text(), /Replace key/);
  await ui.mouse('l Accounts'); await ui.key('1'); await ui.key('k'); await ui.key('l'); await ui.key('c');
  assert.deepEqual(ui.actions, ['connect', 'login:bravo', 'key:alpha', 'login:alpha', 'connect']);
});

test('wrapped actions stop at row edges; vertical moves do not dispatch or wrap tabs', async t => {
  const ui = await mount(38); t.after(ui.close);
  await ui.key('a'); assert.match(ui.text(), /alpha ↓ 1/);
  await ui.key('s'); await ui.key('d'); await ui.key('d'); assert.match(ui.text(), /▸ r Refresh/);
  await ui.key('s'); assert.match(ui.text(), /▸ l Manage/);
  await ui.key('w'); await ui.key('w'); assert.match(ui.text(), /alpha ↓ 1/);
  assert.deepEqual(ui.actions, []);
});

test('compact label steps in both directions; moving focus and returning never dispatch', async t => {
  const ui = await mount(38); t.after(ui.close);
  await ui.mouse('›'); assert.match(ui.text(), /bravo ↓ 2\/3/);
  await ui.mouse('‹'); assert.match(ui.text(), /alpha ↓ 1\/3/);
  await ui.key('2'); await ui.key('m'); await ui.key('s');
  assert.ok(ui.text().includes(SELECT_LEAD + 'bravo-model-1 [offline]'));
  await ui.key('\x1b[27u'); assert.match(ui.text(), /bravo\.example/);
  assert.deepEqual(ui.actions, []);
});

test('logout isolates navigation and shortcuts while awaiting confirmation', async t => {
  const ui = await mount(38, {tabId: 'providers', prompt: 'Log out of bravo?', action: 'confirm_logout:bravo'}); t.after(ui.close);
  for (const key of ['w', 'd', 'x', 't', 'r', '\x19', '\x1b[13;1:2u', '\x1b[13;1:3u']) await ui.key(key);
  assert.deepEqual(ui.actions, []);
  await ui.mouse('Esc Cancel'); await ui.key('\r');
  assert.deepEqual(ui.actions, ['cancel_confirm', 'confirm_logout:bravo']);
});

test('compact headers never show partial ids; failure details and action focus remain explicit', async t => {
  const ui = await mount(38, undefined, [rows[0]!, {...rows[1]!, state: 'error', lastError: 'HTTP 401: unauthorized'}], 24);
  t.after(ui.close);
  assert.match(ui.screen.lines[0]!, /alpha-model-0 +×/);
  await ui.key('2'); await ui.key('s');
  assert.match(ui.text(), /Last error\s+HTTP 401: unauthorized/);
  assert.match(ui.text(), /▸ k Replace key/);
  assert.match(ui.screen.lines.at(-1)!, /Esc Tabs$/);
  const long = await mount(38, undefined, [{...rows[0]!, currentModel: 'very-long-model-id'.repeat(4)}]);
  t.after(long.close);
  assert.match(long.screen.lines[0]!, /^ +Providers +×$/);
});

test('ultrawide model columns stay adjacent and align with the heading', async t => {
  const ui = await mount(213, undefined, rows, 55); t.after(ui.close);
  const lines = ui.text().split('\n');
  const model = lines.find(line => line.includes('alpha-model-0') && line.includes('128k'))!;
  assert.match(model, /high  T2/);
  assert.equal(model.indexOf('T2'), lines.find(line => line.includes('Thinking'))!.indexOf('Marks'));
  assert.doesNotMatch(ui.text(), /┃/);
});

test('compact connections and model details show a thumb only where overflowing', async t => {
  const many = Array.from({length: 24}, (_, i) => ({...rows[0]!, name: 'alpha-' + i, current: i === 0}));
  const ui = await mount(38, undefined, many, 14); t.after(ui.close);
  assert.match(ui.text(), /alpha-0 ↓ 1\/25/);
  assert.match(ui.text(), /Not tested.*┃/);
  await ui.key('\x1b[6~');
  assert.doesNotMatch(ui.text(), /Endpoint/);
  assert.match(ui.text(), /┃/);
});

test('empty providers offer only Connect and model columns fit narrow and wide cells', async t => {
  const ui = await mount(38, undefined, []); t.after(ui.close);
  assert.match(ui.text(), /\/login/); await ui.key('x'); await ui.key('\r'); assert.deepEqual(ui.actions, ['connect']);
  const model = {...rows[0]!.models[0]!, name: '中文模型'.repeat(12)};
  for (const width of [24, 34, 52, 88]) {
    const lines = providerDetails({...rows[0]!, models: [model]}, width, 'blue');
    assert.ok(lines.every(line => displayWidth(line.text) <= width));
    assert.equal(lines.map(line => line.text).join('').replace(/[^中文模型]/gu, ''), model.name);
  }
});
