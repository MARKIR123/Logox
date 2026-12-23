import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {Picker, type PickerProps} from '../src/tui/panels/picker.js';
import type {MarkChange, PickerItem} from '../src/runtime/command-surface.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}
class TerminalOutput extends TerminalScreen {}
function frame(output: TerminalOutput): string {return output.lines.join('\n');}
async function press(input: TerminalInput, instance: ReturnType<typeof render>, value: string): Promise<void> {
  await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 10);}); await instance.waitUntilRenderFlush();
}

const marks = (tier: 1 | 2 | 3 | 4, vision: boolean) => ({tier, vision, derived: {tier: false, vision: false}});
const items: readonly PickerItem[] = [
  {id: 'inherit', label: 'Inherit current session model', description: 'Default'},
  {id: 'a1', label: 'same', description: '128k', group: 'alpha', effort: 'high', marks: marks(2, true)},
  {id: 'b1', label: 'beta-only', description: '64k', group: 'beta', marks: marks(3, false)},
];

interface Sinks {chosen: string[]; edits: string[]; deleted: string[]; edited: string[]}
async function mount(overrides: Partial<PickerProps>, sinks: Sinks) {
  const input = new TerminalInput(), output = new TerminalOutput();
  output.columns = 100; output.rows = 24;
  const props: PickerProps = {title: 'Select Model for Techne', width: 100, height: 16, items: [],
    onMark: (id, change: MarkChange) => sinks.edits.push(id + ' ' + JSON.stringify(change)),
    onDelete: id => sinks.deleted.push(id), onEdit: id => sinks.edited.push(id),
    onSelect: id => sinks.chosen.push(id), onCancel: () => {}};
  Object.assign(props, overrides);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<Picker {...props}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  await instance.waitUntilRenderFlush();
  return {input, instance, output, screen: () => frame(output),
    key: (value: string) => press(input, instance, value),
    async close() {await act(async () => {instance.unmount();}); input.destroy(); output.destroy();}};
}

async function openPicker(extra: Partial<PickerProps> = {}) {
  const sinks: Sinks = {chosen: [], edits: [], deleted: [], edited: []};
  const ui = await mount({items, current: 'a1', effortLevels: ['low', 'high'], ...extra}, sinks);
  return {...ui, ...sinks};
}

test('picker arrows act on one region at a time: filter strip, provider tabs, then the list', async () => {
  const ui = await openPicker();
  try {
    // At rest the list owns the arrows: no strip cursor, and left/right still adjust the thinking level.
    assert.match(ui.screen(), /alpha/);
    assert.doesNotMatch(ui.screen(), /❯ alpha/, 'an unfocused tab strip keeps no cursor');
    assert.match(ui.screen(), /←→ Thinking/);
    await ui.key('\x1b[D');
    assert.match(ui.screen(), /✦ Thinking:.*low/, 'left/right still change the effort while the list has focus');

    // Up from the first row enters the filter strip (it sits directly above the list, below the tabs).
    await ui.key('\x1b[A');
    await ui.key('\x1b[A');
    assert.match(ui.screen(), /❯ All/, 'the filter strip shows the keyboard cursor');
    assert.match(ui.screen(), /←→ Filter/);
    assert.doesNotMatch(ui.screen(), /❯ alpha/);
    // Left/right now change the mark filter and leave the effort, the selection and the marks alone.
    await ui.key('\x1b[C');
    assert.match(ui.screen(), /❯ T1/);
    assert.doesNotMatch(ui.screen(), /beta-only/);
    assert.match(ui.screen(), /Inherit current session model/, 'rows without marks stay on every filter');
    assert.match(ui.screen(), /✦ Thinking:.*low/, 'the effort is untouched while the filter owns the arrows');
    assert.deepEqual(ui.edits, [], 'arrows never edit a mark');
    await ui.key('\x1b[D');
    assert.match(ui.screen(), /❯ All/);
    assert.match(ui.screen(), /same/);

    // Up from the filter strip moves on to the provider tabs; left/right switch the provider there.
    await ui.key('\x1b[A');
    assert.match(ui.screen(), /❯ alpha/, 'the tab strip takes the cursor');
    assert.match(ui.screen(), /←→ Provider/);
    assert.doesNotMatch(ui.screen(), /❯ All/);
    await ui.key('\x1b[C');
    assert.match(ui.screen(), /❯ beta/);
    assert.match(ui.screen(), /beta-only/);
    assert.doesNotMatch(ui.screen(), /❯ beta-only/, 'switching the provider never selects a row');

    // Enter on a strip returns to the list instead of confirming.
    await ui.key('\r');
    assert.deepEqual(ui.chosen, [], 'Enter on a strip only hands the arrows back to the list');
    assert.doesNotMatch(ui.screen(), /❯ beta/);
    assert.match(ui.screen(), /←→ Thinking/);
    await ui.key('\r');
    assert.deepEqual(ui.chosen, ['inherit'], 'the list answers Enter again');

    // The Tab shortcut still switches providers from the list without focusing the strip.
    await ui.key('\t');
    assert.match(ui.screen(), /same/);
    assert.doesNotMatch(ui.screen(), /beta-only/);
    assert.doesNotMatch(ui.screen(), /❯ alpha/);
  } finally {await ui.close();}
});

const rowItems: readonly PickerItem[] = [
  {id: 'a1', label: 'alpha one', description: '128k', group: 'alpha', marks: marks(2, true), deletable: true, editable: true},
  {id: 'a2', label: 'alpha two', description: '64k', group: 'alpha', marks: marks(1, false)},
  {id: 'b1', label: 'beta one', description: '32k', group: 'beta', marks: marks(3, false)},
];

test('a focused strip never reaches the row: no list move, no mark edit, no row action', async () => {
  const ui = await openPicker({items: rowItems, current: 'a1', deleteLabel: 'Delete', editLabel: 'Edit'});
  try {
    // The selection starts on a1, the first row, which carries marks and both row actions.
    await ui.key('\x1b[A');
    assert.match(ui.screen(), /❯ All/, 'Up from the first row enters the filter strip');
    // Paging belongs to the list, which the strip is not showing; the row shortcuts need the list too.
    await ui.key('\x1b[F'); await ui.key('\x1b[H'); await ui.key('\x1b[6~'); await ui.key('\x1b[5~');
    await ui.key('\x18'); await ui.key('\x05');
    assert.deepEqual(ui.deleted, [], 'Ctrl+X from the strip deletes nothing');
    assert.deepEqual(ui.edited, [], 'Ctrl+E from the strip edits nothing');
    assert.match(ui.screen(), /❯ All/, 'the strip keeps the cursor through those keys');

    // Enter hands the arrows back to the list, which still holds the row it had when the strip took over.
    await ui.key('\r'); await ui.key('\r');
    assert.deepEqual(ui.chosen, ['a1'], 'Enter Enter confirms that row, not the one End would have reached');

    // A plain key on the strip is search input, even with a marked row behind the strip.
    await ui.key('\x1b[A');
    assert.match(ui.screen(), /❯ All/);
    await ui.key('v');
    assert.match(ui.screen(), /Search: v/, 'v searches from the strip');
    assert.doesNotMatch(ui.screen(), /❯ All/, 'typing returns the arrows to the list');
    assert.deepEqual(ui.edits, [], 'v never edits the marked row while the strip has focus');
    await ui.key('\x15');

    // Back on the list the same keys act again.
    await ui.key('\x1b[F');
    await ui.key('1');
    assert.deepEqual(ui.edits, ['a2 {"tier":1}'], 'End and a mark key work on the list again');
    await ui.key('\x1b[H');
    await ui.key('\x18'); await ui.key('\x05');
    assert.deepEqual(ui.deleted, ['a1'], 'Ctrl+X still deletes the selected row from the list');
    assert.deepEqual(ui.edited, ['a1'], 'Ctrl+E still edits the selected row from the list');
  } finally {await ui.close();}
});

test('the reported strip sequences hit neither the marks nor the selection of a1', async () => {
  const ui = await openPicker();
  try {
    // ↑↑End 1 edits no mark.
    await ui.key('\x1b[A'); await ui.key('\x1b[A');
    assert.match(ui.screen(), /❯ All/);
    await ui.key('\x1b[F');
    await ui.key('1');
    assert.deepEqual(ui.edits, [], 'End plus a mark key from the strip edits nothing');
  } finally {await ui.close();}
  // ↑↑End Enter Enter confirms the row the list held before the strip took over, not a1.
  const enter = await openPicker();
  try {
    await enter.key('\x1b[A'); await enter.key('\x1b[A');
    await enter.key('\x1b[F');
    await enter.key('\r'); await enter.key('\r');
    assert.deepEqual(enter.chosen, ['inherit'], 'Enter Enter confirms the row the list held, not a1');
  } finally {await enter.close();}
});

test('typing takes the arrows back from a strip and the mark filter still answers its own keys', async () => {
  const ui = await openPicker();
  try {
    await ui.key('\x1b[A');
    await ui.key('\x1b[A');
    assert.match(ui.screen(), /❯ All/);
    await ui.key('am'); await ui.key('\x1b[H'); await ui.key('\x1b[D'); await ui.key('s');
    assert.match(ui.screen(), /Search: sam/);
    assert.doesNotMatch(ui.screen(), /❯ All/, 'typing returns the arrows to the list');
    assert.match(ui.screen(), /same/);
    assert.doesNotMatch(ui.screen(), /Inherit current session model/);
    await ui.key('\x15');
    // With the search empty the [ ] shortcuts still cycle the filter, and the tabs above it still switch.
    await ui.key('\x1b[A');
    await ui.key('\x1b[A');
    await ui.key(']');
    assert.match(ui.screen(), /❯ T1/);
    await ui.key('\x1b[A');
    await ui.key('\x1b[C');
    assert.match(ui.screen(), /❯ beta/);
  } finally {await ui.close();}
});
