import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {TerminalScreen} from './terminal-screen.js';
import {act} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {Picker} from '../src/tui/panels/picker.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}
class TerminalOutput extends TerminalScreen {}
function frame(output: TerminalOutput): string {return output.lines.join('\n');}
function rowIndex(output: TerminalOutput, needle: RegExp): number {return output.lines.findIndex(line => needle.test(line));}
async function press(input: TerminalInput, instance: ReturnType<typeof render>, value: string): Promise<void> {
  await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 10);}); await instance.waitUntilRenderFlush();
}
import {modelDetails} from '../src/commands/model-details.js';
import {tabDisplay, TabbedPage} from '../src/tui/panels/tabbed-page.js';
import stringWidth from 'string-width';

const profile = {
  provider: 'gateway', model: 'custom-long-model-name',
  context: {nominal: 1000000, configured: 400000, effective: 400000, source: 'config' as const},
  output: {nominal: 128000, effective: 128000, source: 'catalog' as const}, maxTokens: 4096,
  cache: {ms: 300000, confidence: 'estimated' as const, source: 'estimate' as const},
  prices: {source: 'catalog' as const, currency: 'USD', subscription: true, input: 3, output: 15, cache_read: 0,
    tiers: [{above: 200000, input: 6, output: 30, cache_read: 0.15, cache_write: 5}]},
  apiKey: 'private-key', baseUrl: 'private-host',
};

test('Model details keep exact limits, unknowns, tier boundaries and explicit zero on narrow displays', () => {
  const tab = modelDetails(profile);
  assert.doesNotMatch(JSON.stringify(tab), /private-/);
  for (const width of [22, 36, 76]) {
    const lines = tabDisplay(tab, width).map(row => row.map(cell => cell.text).join(''));
    assert.ok(lines.every(line => stringWidth(line) <= width));
    const text = lines.join('').replace(/\s/g, '');
    for (const content of ['Nominal:1,000,000', 'Effective:400,000(config)', 'Configured:Notset', 'Parameters:Unknown', '5min', 'estimated', 'APIequivalent', 'Cacheread:0Cachewrite:Unknown', 'Above200,000inputtokens', 'Output:30']) assert.ok(text.includes(content), text);
  }
});

test('Tabbed picker exposes Ctrl+E on short rows, by mouse and keyboard', async () => {
  const input = new TerminalInput(), output = new TerminalOutput(), edited: string[] = [];
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<Picker title="Select model" items={['alpha','beta'].map(group => ({id: group, label: group, group, editable: true}))} width={32} height={12}
      editLabel="Details & settings" onEdit={id => edited.push(id)} onSelect={() => {}} onCancel={() => {}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  try {
    await instance.waitUntilRenderFlush();
    const y = rowIndex(output, /Ctrl\+E Details/);
    assert.ok(y > 0, frame(output));
    const x = output.lines[y]!.indexOf('Ctrl');
    await press(input, instance, '\x05');
    await press(input, instance, '\x1b[<0;' + (x + 1) + ';' + (y + 1) + 'M');
    assert.deepEqual(edited, ['alpha', 'alpha']);
  } finally {await act(async () => {instance.unmount();});}
});

test('Details scroll without selecting a model, Esc goes back', async () => {
  const input = new TerminalInput(), output = new TerminalOutput(), tab = modelDetails(profile);
  let instance!: ReturnType<typeof render>, closed = false;
  await act(async () => {
    instance = render(<TabbedPage title="Model details" tabs={[tab]} initialTab={tab.id} width={32} height={14} onClose={() => {closed = true;}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  try {
    await instance.waitUntilRenderFlush();
    assert.match(frame(output), /gateway/);
    await press(input, instance, '\x1b[F');
    assert.match(frame(output), /Cache write: 5/);
    await press(input, instance, '\x1b');
    assert.ok(closed);
  } finally {await act(async () => {instance.unmount();});}
});
