import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {overflows, scrollThumb, thumbSpan, SCROLL_BAR_COLS, THUMB_GLYPH} from '../src/tui/components/scroll-thumb.js';
import {Picker} from '../src/tui/panels/picker.js';
import {CommandResultPanel} from '../src/tui/panels/command-result.js';
import {settingsLayout, type SettingsView} from '../src/tui/panels/settings-layout.js';
import {listOverflows, paintList, type ListModel} from '../src/tui/panels/sidebar-pages.js';
import {palette} from '../src/tui/appearance/theme.js';
import type {SettingsItem} from '../src/runtime/command-surface.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

test('scrollThumb: nothing when the content fits, a proportional thumb that tracks the offset when it does not', () => {
  assert.equal(overflows(10, 10), false);
  assert.equal(overflows(10, 11), true);
  assert.equal(overflows(0, 5), false);
  assert.deepEqual(scrollThumb({rows: 10, offset: 0, total: 10}), []);
  assert.equal(SCROLL_BAR_COLS, 1);
  assert.deepEqual(thumbSpan({rows: 10, offset: 0, total: 40}), {top: 0, size: 3}, 'size is rows * rows / total, at least one row');
  assert.deepEqual(thumbSpan({rows: 10, offset: 30, total: 40}), {top: 7, size: 3}, 'bottom: the thumb ends on the last row');
  assert.deepEqual(thumbSpan({rows: 10, offset: 15, total: 40}), {top: 4, size: 3}, 'the middle');
  assert.deepEqual(thumbSpan({rows: 10, offset: 999, total: 40}), {top: 7, size: 3}, 'an offset past the end clamps');
  assert.equal(thumbSpan({rows: 4, offset: 0, total: 4000})!.size, 1, 'a huge list still gets a one-row thumb');
  const cells = scrollThumb({rows: 6, offset: 0, total: 12});
  assert.equal(cells.length, 6);
  assert.deepEqual(cells.map(cell => cell.thumb), [true, true, true, false, false, false]);
  assert.ok(cells.every(cell => cell.text === (cell.thumb ? THUMB_GLYPH : ' ') && cell.color === palette.muted));
});

const item = (n: number): SettingsItem => ({key: 'k' + n, label: 'Setting ' + n, description: 'd', group: 'group ' + Math.floor(n / 6), kind: 'boolean', options: [], value: false} as SettingsItem);
const view: SettingsView = {drafts: {}, query: '', searching: false, selected: 0, scroll: 0, editing: undefined, confirming: false, saving: false, error: '', notice: ''};

test('settings: an overflowing list shows the thumb in the last cell of the right margin, a fitting one shows none', () => {
  const many = Array.from({length: 30}, (_, n) => item(n));
  const long = settingsLayout({items: many, pages: [], view, width: 80, height: 16, y: 0, pointer: null, hoverColor: '#ffffff'});
  const cell = (row: readonly {text: string}[]) => row.map(seg => seg.text).join('');
  const marks = long.rows.slice(0, long.listRows).map(row => [...cell(row)].pop());
  assert.equal(marks[0], THUMB_GLYPH, 'the thumb starts on the first row at the top');
  assert.ok(marks.filter(mark => mark === THUMB_GLYPH).length < long.listRows);
  assert.ok(long.rows.slice(0, long.listRows).every(row => [...cell(row)].length === 76), 'every list row ends at the centered list margin (x + listWidth + 2 = 4 + 70 + 2)');
  const bottom = settingsLayout({items: many, pages: [], view: {...view, selected: 29, scroll: 999}, width: 80, height: 16, y: 0, pointer: null, hoverColor: '#ffffff'});
  assert.equal([...cell(bottom.rows[bottom.listRows - 1]!)].pop(), THUMB_GLYPH, 'scrolled to the end the thumb is on the last row');
  const short = settingsLayout({items: many.slice(0, 2), pages: [], view, width: 80, height: 30, y: 0, pointer: null, hoverColor: '#ffffff'});
  assert.ok(!short.rows.some(row => cell(row).includes(THUMB_GLYPH)), 'nothing when it fits');
});

async function frameOf(element: ReturnType<typeof Picker>): Promise<string[]> {
  const input = new Input(), output = new TerminalScreen(); output.columns = 60; output.rows = 14;
  let instance!: ReturnType<typeof render>;
  await act(async () => {instance = render(element, {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  try {await instance.waitUntilRenderFlush(); return [...output.lines];}
  finally {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}
}

test('picker: a list longer than its window shows the thumb in the last column, a short one does not', async () => {
  const items = Array.from({length: 30}, (_, n) => ({id: 'i' + n, label: 'Item ' + n, description: 'desc'}));
  const lines = await frameOf(<Picker title="Pick" items={items} current="i0" width={60} height={14} onSelect={() => {}} onCancel={() => {}}/>);
  const rows = lines.filter(line => /Item \d/.test(line));
  assert.ok(rows.length >= 3 && rows.length < 30);
  assert.ok(rows.some(line => line.trimEnd().endsWith(THUMB_GLYPH)), 'a row ends with the thumb: ' + rows.join('|'));
  const shortLines = await frameOf(<Picker title="Pick" items={items.slice(0, 3)} current="i0" width={60} height={14} onSelect={() => {}} onCancel={() => {}}/>);
  assert.ok(!shortLines.some(line => line.includes(THUMB_GLYPH)), 'no thumb when everything fits');
});

test('result page: long Markdown shows the thumb, a short result does not', async () => {
  const long = Array.from({length: 40}, (_, n) => 'line ' + n).join('\n\n');
  const page = (text: string) => <CommandResultPanel title="Result" text={text} markdown width={60} height={14} onClose={() => {}} onCopy={() => {}}/>;
  const withBar = await frameOf(page(long) as never);
  assert.ok(withBar.some(line => line.trimEnd().endsWith(THUMB_GLYPH)), withBar.join('\n'));
  const without = await frameOf(page('short') as never);
  assert.ok(!without.some(line => line.includes(THUMB_GLYPH)));
});

test('sidebar list page: an overflowing list pads its rows and ends them with the thumb', () => {
  const line = (text: string) => [{text, color: palette.fg}];
  const model: ListModel = {head: [line('summary'), line('rule')], items: Array.from({length: 10}, (_, n) => ({id: 'x' + n, lines: [line('item ' + n), line('  detail')] as const})), empty: []};
  assert.equal(listOverflows(model, 10), true);
  assert.equal(listOverflows(model, 30), false);
  const lines = paintList(model, {scroll: 0}, 20, 10, false, '#ffffff', true);
  const body = lines.slice(2).map(row => row.map(part => part.text).join(''));
  assert.ok(body.every(row => [...row].length === 20), 'rows are padded to the full width');
  assert.equal([...body[0]!].pop(), THUMB_GLYPH);
  assert.ok(!paintList(model, {scroll: 0}, 20, 10, false, '#ffffff', false)[2]!.map(part => part.text).join('').includes(THUMB_GLYPH));
});
