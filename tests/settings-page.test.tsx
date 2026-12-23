import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import chalk from 'chalk';
import {act, type ReactElement} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {SettingsPage} from '../src/tui/panels/settings-page.js';
import {settingsEntries, settingsLayout, changedDrafts, type DraftValue} from '../src/tui/panels/settings-layout.js';
import {palette} from '../src/tui/appearance/theme.js';
import type {CommandTab, SettingsItem, SettingsPageLink, SettingsSubPage} from '../src/runtime/command-surface.js';
import {settingsFixture} from './settings-fixture.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
chalk.level = 3;
const HOVER = '#ff8800', HOVER_SGR = '38;2;255;136;0';

interface Calls {saved: Record<string, DraftValue>[]; previews: [string, DraftValue][]; discards: number; opened: string[]; closedSub: number}
interface Extra {saving?: boolean; error?: string; sub?: SettingsSubPage}
async function mount(items: SettingsItem[], pages: SettingsPageLink[], columns = 100, rows = 30, extra: Extra = {}) {
  const input = new Input(), output = new TerminalScreen(); output.columns = columns; output.rows = rows;
  const calls: Calls = {saved: [], previews: [], discards: 0, opened: [], closedSub: 0};
  const listeners = new Set<(event: SgrMouseEvent) => void>();
  let instance!: ReturnType<typeof render>;
  const element = (current: Extra): ReactElement => <MouseHost subscribe={handler => {listeners.add(handler); return () => {listeners.delete(handler);};}} color={HOVER}>
    <SettingsPage items={items} pages={pages} width={columns} height={rows} saving={current.saving ?? false} error={current.error ?? ''} sub={current.sub}
      onSave={changes => {calls.saved.push(changes);}} onPreview={(key, value) => {calls.previews.push([key, value]);}} onDiscard={() => {calls.discards++;}}
      onOpenPage={id => {calls.opened.push(id);}} onCloseSub={() => {calls.closedSub++;}}/>
  </MouseHost>;
  await act(async () => {instance = render(element(extra), {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const key = async (value: string) => {await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 5);}); await flush();};
  const send = async (button: number, x: number, y: number, action: SgrMouseEvent['action']) => {
    await act(async () => {for (const listener of listeners) listener({button, x, y, action}); await delay(5);}); await flush();
  };
  await flush();
  return {key, calls, output, screen: () => output.lines.join('\n'), lines: () => output.lines,
    click: async (x: number, y: number) => {await send(0, x, y, 'press'); await send(0, x, y, 'release');},
    move: (x: number, y: number) => send(0, x, y, 'move'),
    wheel: (x: number, y: number, direction: 1 | -1) => send(0, x, y, direction > 0 ? 'wheel_down' : 'wheel_up'),
    rerender: async (next: Extra) => {await act(async () => {instance.rerender(element(next));}); await flush();},
    close: async () => {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}
const rowOf = (lines: readonly string[], text: string) => {const at = lines.findIndex(line => line.includes(text)); assert.ok(at >= 0, 'row with ' + text + '\n' + lines.join('\n')); return at;};
const stripped = (value: string) => value.split('│')[0]!.replace(/ *┃$/, '').trimEnd();
const width = (value: string) => [...value].length;

test('settings: open header, quiet controls and group labels at each width tier', async () => {
  const f = await settingsFixture();
  try {
    for (const [columns, rows] of [[38, 30], [49, 30], [50, 30], [89, 30], [90, 30], [120, 30]] as const) {
      const items = f.items();
      const ui = await mount(items, f.pages, columns, rows);
      try {
        const lines = ui.lines().map(stripped);
        assert.ok(lines.every(line => width(line) <= columns), columns + ': no row is wider than the screen');
        const text = ui.screen();
        assert.match(lines[0]!, /^ +Settings/); assert.doesNotMatch(lines[0]!, /unsaved/);
        if (columns === 38) for (const label of ['Tool card tint', 'Context bar width', 'Critter graphics', 'Critter size', 'Critter shadows']) assert.ok(text.includes(label), label);
        if (columns >= 108) assert.doesNotMatch(text, /Appearance · /);
        else assert.ok(text.indexOf('Appearance · ') < text.indexOf('Theme') && text.indexOf('Theme') < text.indexOf('Splash · '));
        assert.match(lines[rowOf(lines, 'Theme')]!, /❯ Theme +moonlight ›(?! •)/);
        assert.match(lines[rowOf(lines, 'Animations')]!, /\[✓\] On/);
        assert.match(lines[rowOf(lines, 'Theme') + 1]!, /Colour theme/);
        assert.match(lines.at(-1)!, /Enter Open.*Esc Close/);
        assert.match(lines[0]!, /\/ Search +1\/\d+ +×$/);
        assert.match(lines[rowOf(lines, 'Cursor')]!, /‹ *Block █ *›/);
        if (!text.includes('Your name')) {
          const name = settingsEntries(items, f.pages, '').findIndex(entry => entry.label === 'Your name');
          assert.ok(name > 0);
          await ui.key('\x1b[B'.repeat(name));
        }
        const visible = ui.lines().map(stripped);
        assert.match(visible[rowOf(visible, 'Your name')]!, /\(none\)/, 'text rows show their value plainly');
      } finally {await ui.close();}
    }
  } finally {await f.close();}
});

test('wide sections, inert hover, inline choices, mouse and keyboard reset', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages, 213, 55);
  try {
    const click = (text: string) => {const row = rowOf(ui.lines(), text); return ui.click(ui.lines()[row]!.indexOf(text), row);};
    const cursor = rowOf(ui.lines(), 'Cursor'), saved = ui.screen();
    await ui.move(ui.lines()[cursor]!.indexOf('Cursor'), cursor);
    assert.equal(ui.screen(), saved);
    await click('Cursor'); assert.match(ui.screen(), /←→ Change · Enter Next/); await click('Underline _');
    assert.match(ui.screen(), /❯ Cursor +‹ Underline _ › \*/);
    assert.match(ui.screen(), /Default Block █ +Backspace Reset/);
    await click('Backspace Reset');
    await ui.key('d'); await ui.key('\x7f');
    assert.deepEqual(ui.calls.previews, [['cursor', 'Underline _'], ['cursor', 'Block █'], ['cursor', 'Underline _'], ['cursor', 'Block █']]);
    await click('Splash'); assert.match(ui.screen(), /❯ Start page/);
    await ui.key('['); assert.match(ui.screen(), /❯ Theme/);
    await ui.key('\t'); assert.match(ui.screen(), /❯ Start page/);
    await ui.key(' '); await click('Ctrl+S Save all');
    assert.deepEqual(ui.calls.saved, [{startPage: false}]);
  } finally {await ui.close(); await f.close();}
});

test('WASD and spaces type literally; clearing the filter returns to the original row and scroll', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages, 90, 14);
  try {
    await ui.key('\x1b[F'); await ui.key('s');
    const row = rowOf(ui.lines(), '❯ Shortcuts');
    await ui.key('/');
    for (const key of 'wasd work') await ui.key(key);
    assert.match(ui.screen(), /\/wasd work▌/);
    await ui.key('\x15'); await ui.key('your name'); await ui.key('\r');
    await ui.key(' '); assert.doesNotMatch(ui.screen(), /▌/);
    await ui.key('\r');
    for (const key of 'wasd work') await ui.key(key);
    assert.match(ui.screen(), /wasd work▌/);
    await ui.key('\r'); await ui.key('\x1b');
    assert.match(ui.lines()[row]!, /❯ Shortcuts/);
    await ui.key('\x13');
    assert.deepEqual(ui.calls.saved, [{userName: 'wasd work'}]);
  } finally {await ui.close(); await f.close();}
});

test('inline help stays beside the selected row; a long list scrolls with the selection', async () => {
  const f = await settingsFixture();
  const tall = await mount(f.items(), f.pages, 60, 40);
  try {
    assert.match(tall.screen(), /Colour theme; the \/theme page/);
  } finally {await tall.close();}
  const short = await mount(f.items(), f.pages, 80, 12);
  try {
    assert.match(short.screen(), /Colour theme/);
    assert.match(short.screen(), /Esc Close/);
    assert.doesNotMatch(short.screen(), /Pages · \d+/, 'only part of the list fits');
    await short.key('\x1b[F');
    assert.match(short.screen(), /❯ Shortcuts/, 'End selects the last row and scrolls it into view');
    assert.match(short.screen(), /Pages · \d+/);
    await short.key('\x1b[H');
    assert.match(short.screen(), /❯ Theme/);
    assert.match(short.screen(), /Appearance · \d+/, 'the group heading comes back with its first row');
  } finally {await short.close(); await f.close();}
});

test('keyboard: arrows choose and change, Space toggles, the unsaved count follows the drafts, Ctrl+S saves only what changed', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    for (const key of ['w', 'a', 'd', ' ', '\x1b[C']) await ui.key(key);
    assert.match(ui.screen(), /❯ Theme/); assert.deepEqual(ui.calls.opened, []);
    await ui.key('\x1b[B\x1b[B'); await ui.key('\x1b[C');
    assert.match(ui.screen(), /Settings · 1 unsaved/); assert.match(ui.screen(), /‹ Underline _ ›/);
    await ui.key('\x1b[D'); assert.doesNotMatch(ui.screen(), /Settings · .*unsaved/, 'back to the saved value is no change');
    await ui.key('\x1b[D'); assert.doesNotMatch(ui.screen(), /Settings · .*unsaved/, 'left stays at the first option');
    await ui.key('d'); await ui.key('d'); await ui.key('d'); assert.match(ui.screen(), /‹ Bar \| ›/);
    await ui.key('\x1b[B'); await ui.key(' ');
    assert.match(ui.screen(), /❯ Animations +\[ \] Off \*/, 'Space toggles a checkbox'); assert.match(ui.screen(), /Settings · 2 unsaved/);
    await ui.key('\x1b[B'); await ui.key('\x1b[B'); await ui.key('\x1b[B'); await ui.key('\x1b[C'); await ui.key('\x1b[C');
    assert.match(ui.screen(), /❯ Context bar width +‹ 24 › \*/, 'a number steps by 4 and stops at its maximum');
    await ui.key('\x1b[C'); assert.match(ui.screen(), /‹ 24 ›/);
    await ui.key('\x13');
    assert.deepEqual(ui.calls.saved, [{cursor: 'Bar |', animations: false, contextBarWidth: 24}]);
    assert.equal(ui.calls.discards, 0);
  } finally {await ui.close(); await f.close();}
});

test('Enter steps a clean value; Ctrl+S saves from a page row', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    await ui.key('\r'); assert.deepEqual(ui.calls.opened, ['theme'], 'Enter on the Theme row opens the /theme page'); assert.equal(ui.calls.discards, 0);
    await ui.key('\x1b[B\x1b[B'); await ui.key('\r'); assert.equal(ui.calls.discards, 0); assert.deepEqual(ui.calls.saved, []); assert.match(ui.screen(), /‹ Underline _ › \*/);
    await ui.key('\x1b[C'); await ui.key('\x1b[F'); assert.match(ui.screen(), /Enter Open.*Ctrl\+S Save/);
    await ui.key('\x13'); assert.equal(ui.calls.saved.length, 1);
  } finally {await ui.close(); await f.close();}
});

test('a text row edits in place: Enter starts, typing and Backspace change the draft, Enter commits, Esc cancels', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    const index = settingsEntries(f.items(), f.pages, '').findIndex(entry => entry.key === 'userName');
    assert.ok(index > 0);
    for (let step = 0; step < index; step++) await ui.key('\x1b[B');
    assert.match(ui.screen(), /❯ Your name/); assert.match(ui.screen(), /Enter Edit/);
    await ui.key('\r'); assert.match(ui.screen(), /▌/);
    await ui.key('Adx'); await ui.key('\x7f'); await ui.key('a');
    assert.match(ui.screen(), /Ada▌/);
    await ui.key('\x1b'); assert.match(ui.screen(), /\(none\)/, 'Esc drops the edit, not the page'); assert.equal(ui.calls.discards, 0);
    await ui.key('\r'); await ui.key('Ada'); await ui.key('\r');
    assert.match(ui.screen(), /Ada/); assert.match(ui.screen(), /Settings · 1 unsaved/); assert.doesNotMatch(ui.screen(), /▌/);
    await ui.key('\x13'); assert.deepEqual(ui.calls.saved, [{userName: 'Ada'}]);
  } finally {await ui.close(); await f.close();}
});

test('search filters rows by label, description and group; Esc clears, no match says so', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    await ui.key('/'); assert.match(ui.screen(), /\/▌/);
    await ui.key('diff layout'); assert.match(ui.screen(), new RegExp(`/diff layout▌ +1/1`), 'the header counts within the filtered list');
    assert.match(ui.screen(), /Diff layout/); assert.doesNotMatch(ui.screen(), /Cursor/); assert.match(ui.screen(), /Conversation · \d+/);
    assert.match(ui.screen(), /Enter Done · Esc Clear/);
    await ui.key('\r'); assert.match(ui.screen(), new RegExp(`/diff layout +1/1`), 'Enter keeps the filter and returns to the list');
    await ui.key('\x1b[C'); assert.match(ui.screen(), /‹ unified ›/, 'the filtered row is editable');
    await ui.key('\x1b'); assert.match(ui.screen(), /Cursor/, 'Esc clears the filter first'); assert.equal(ui.calls.discards, 0);
    await ui.key('/'); await ui.key('splash'); assert.match(ui.screen(), /Start page/); assert.match(ui.screen(), /Tagline/); assert.doesNotMatch(ui.screen(), /Theme/);
    await ui.key('\x7f\x7f\x7f\x7f\x7f\x7f'); await ui.key('zzzz'); assert.match(ui.screen(), /No setting matches "zzzz"/);
    await ui.key('\x1b'); assert.match(ui.screen(), /Theme/);
  } finally {await ui.close(); await f.close();}
});

test('Esc with unsaved changes asks inline; n keeps editing, y discards, both are buttons', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    await ui.key('\x1b'); assert.equal(ui.calls.discards, 1, 'nothing to lose, nothing to ask');
    await ui.key('\x1b[B\x1b[B'); await ui.key('\x1b[C'); await ui.key('\x1b');
    assert.match(ui.screen(), /Discard 1 unsaved change\?\s+y Discard · n Keep editing/);
    assert.equal(ui.calls.discards, 1);
    await ui.key('\r'); assert.equal(ui.calls.discards, 1, 'Enter never discards by accident');
    await ui.key('n'); assert.doesNotMatch(ui.screen(), /Discard 1/); assert.match(ui.screen(), /Settings · 1 unsaved/);
    await ui.key('\x1b'); await ui.key('\x1b'); assert.doesNotMatch(ui.screen(), /Discard 1/, 'Esc answers no');
    await ui.key('\x1b'); await ui.key('y'); assert.equal(ui.calls.discards, 2);
    await ui.key('n');
    // The question is clickable too.
    await ui.key('\x1b');
    let row = rowOf(ui.lines(), 'y Discard · n');
    await ui.click(ui.lines()[row]!.indexOf('n Keep editing') + 2, row); assert.doesNotMatch(ui.screen(), /Discard 1/);
    await ui.key('\x1b');
    row = rowOf(ui.lines(), 'y Discard · n');
    await ui.click(ui.lines()[row]!.indexOf('y Discard') + 2, row);
    assert.equal(ui.calls.discards, 3);
  } finally {await ui.close(); await f.close();}
});

test('mouse: click selects, ‹ › change, a checkbox toggles, wheel moves, page rows open, footer buttons run', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    const click = (text: string) => {const row = rowOf(ui.lines(), text); return ui.click(ui.lines()[row]!.indexOf(text), row);};
    await click('Cursor'); assert.match(ui.screen(), /❯ Cursor/); assert.deepEqual(ui.calls.previews, []);
    await click('‹ Block'); assert.match(ui.screen(), /‹ Bar \| ›/);
    const row = rowOf(ui.lines(), '❯ Cursor');
    await ui.click(ui.lines()[row]!.indexOf('›'), row); assert.doesNotMatch(ui.screen(), /Settings · .*unsaved/);
    await click('[✓] On'); assert.match(ui.screen(), /❯ Animations +\[ \] Off/);
    await click('On   Off'); assert.match(ui.screen(), /Animations +\[✓\]/);
    await ui.wheel(30, row, -1); assert.match(ui.screen(), /❯ Cursor/);
    await ui.wheel(30, row, 1); assert.match(ui.screen(), /❯ Animations/);
    await ui.key('w'); await click('←→ Change'); await click('/ Search'); assert.match(ui.screen(), /\/▌/);
    await ui.key('\x1b'); await click('Ctrl+S Save'); assert.deepEqual(ui.calls.saved, [{cursor: 'Underline _'}]);
    await click('Esc Close'); assert.match(ui.screen(), /Discard 1 unsaved change/);
    await ui.key('n'); await ui.key('\x1b[F');
    await click('Permissions'); assert.deepEqual(ui.calls.opened, []);
    const page = rowOf(ui.lines(), '❯ Permissions');
    await ui.click(ui.lines()[page]!.indexOf('›'), page); assert.deepEqual(ui.calls.opened, ['permissions']);
  } finally {await ui.close(); await f.close();}
});

test('hover highlights rows and footer buttons without moving rows', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    const cursor = rowOf(ui.lines(), 'Cursor'), count = () => ui.output.text.split(HOVER_SGR).length;
    const initial = count();
    await ui.move(ui.lines()[cursor]!.indexOf('Cursor'), cursor); assert.match(ui.screen(), /❯ Theme/, 'hover never moves the selection');
    assert.ok(count() > initial, 'the hovered row repaints in the window colour');
    await ui.key('\x1b[B\x1b[B');
    await ui.move(6, rowOf(ui.lines(), 'Tool card tint'));
    assert.match(ui.screen(), /❯ Cursor +‹ Block █ ›/);
    assert.ok(ui.lines().filter(line => line.includes('‹')).length > 1);
    assert.match(ui.lines()[rowOf(ui.lines(), 'Tool card tint')]!, /[‹›]/);
    const footer = ui.lines().findIndex(text => text.includes('↑↓ Move')), mark = count();
    await ui.move(ui.lines()[footer]!.indexOf('Esc Close') + 2, footer);
    assert.ok(count() > mark, 'a footer button repaints too');
  } finally {await ui.close(); await f.close();}
});

test('a sub-page draws over the settings, Esc returns, and the drafts underneath are kept', async () => {
  const f = await settingsFixture();
  const tabs: CommandTab[] = [{id: 'shortcuts', title: 'Shortcuts', lines: ['Ctrl+S  save']}];
  const sub: SettingsSubPage = {id: 'shortcuts', title: 'Shortcuts', tabs, initialTab: 'shortcuts'};
  const ui = await mount(f.items(), f.pages);
  try {
    await ui.key('\x1b[B\x1b[B'); await ui.key('\x1b[C'); assert.match(ui.screen(), /1 unsaved/);
    await ui.rerender({sub});
    assert.match(ui.screen(), /Shortcuts/); assert.match(ui.screen(), /Ctrl\+S {2}save/); assert.doesNotMatch(ui.screen(), /Appearance · /);
    await ui.key('\x1b[B'); await ui.key('\r'); assert.deepEqual(ui.calls.saved, [], 'settings keys are inert while the sub-page is open');
    const header = rowOf(ui.lines(), '◀ Settings');
    await ui.click(ui.lines()[header]!.indexOf('Settings'), header); assert.equal(ui.calls.closedSub, 1);
    await ui.key('\x1b'); assert.equal(ui.calls.closedSub, 2);
    await ui.rerender({});
    assert.match(ui.screen(), /Settings · 1 unsaved/, 'the draft survived the round trip'); assert.match(ui.screen(), /‹ Underline _ ›/);
    await ui.rerender({sub});
    await ui.click(ui.lines()[header]!.indexOf('×'), header);
    await ui.rerender({});
    assert.match(ui.screen(), /Discard 1 unsaved change/);
    assert.equal(ui.calls.discards, 0);
    await ui.key('y'); assert.equal(ui.calls.discards, 1);
  } finally {await ui.close(); await f.close();}
});

test('saving locks the page and an error stays in the footer with the drafts intact', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages);
  try {
    await ui.key('\x1b[B\x1b[B'); await ui.key('\x1b[C');
    await ui.rerender({saving: true}); assert.match(ui.screen(), /Saving…/);
    await ui.key('\x1b[C'); await ui.key('\r'); assert.deepEqual(ui.calls.saved, []); assert.match(ui.screen(), /‹ Underline _ ›/);
    await ui.rerender({error: 'Cursor was not saved: disk full'});
    assert.match(ui.screen(), /Cursor was not saved: disk full/); assert.match(ui.screen(), /1 unsaved/);
    await ui.rerender({}); assert.match(ui.screen(), /↑↓ Move/);
  } finally {await ui.close(); await f.close();}
});

test('the layout plan is the single source for drawing and hit regions', async () => {
  const f = await settingsFixture();
  try {
    const items = f.items(), common = {items, pages: f.pages, width: 100, height: 30, y: 0, pointer: null, hoverColor: HOVER};
    const view = {drafts: {cursor: 'Underline _'}, query: '', searching: false, selected: 0, scroll: 0, confirming: false, saving: false, error: '', notice: ''};
    const plan = settingsLayout({...common, view});
    assert.equal(plan.dirty, 1); assert.equal(plan.header.map(seg => seg.text).join('').trim().startsWith('Settings · 1 unsaved'), true);
    assert.ok(plan.header.some(seg => seg.text === '1 unsaved' && seg.color === palette.warning), 'the unsaved count uses the warning colour');
    assert.deepEqual(plan.hits.filter(hit => hit.region.y === 4).map(hit => hit.command.kind), ['open', 'select'], 'the value opens and the label selects');
    assert.deepEqual(plan.hits.filter(hit => hit.region.y === 5).map(hit => hit.command.kind), [], 'the description is inert');
    const hovered = settingsLayout({...common, view, pointer: {x: 6, y: 5}});
    assert.deepEqual(hovered.hits.filter(hit => hit.region.y === 5).map(hit => hit.command.kind), [], 'hover adds no arrow hits');
    const cursor = settingsLayout({...common, view: {...view, selected: 2}}).hits.filter(hit => hit.region.y === 6);
    assert.deepEqual(cursor.map(hit => hit.command.kind), ['change', 'change', 'select'], 'narrow regions come before the row-wide one');
    assert.ok(cursor[0]!.region.x1 === cursor[0]!.region.x0 + 1 && cursor[1]!.region.x1 === cursor[2]!.region.x1 - 2, 'the arrows are one cell at the value block edges');
    assert.deepEqual(changedDrafts(items, {cursor: 'Bar |', animations: true, ghost: 1}), {cursor: 'Bar |'}, 'unchanged and unknown drafts are not changes');
    // Selected rows use the picker style (❯ cursor and accent label, never a background).
    const selectedRow = plan.rows.find(row => row.some(seg => seg.text === '❯ '))!;
    assert.ok(selectedRow, 'selected row carries the ❯ cursor');
    assert.ok(selectedRow.every(seg => !seg.bg), 'a selected settings row has no background');
    assert.ok(selectedRow.some(seg => seg.text === '❯ ' && seg.color === HOVER && seg.bold === true), 'the cursor takes the window colour');
    assert.ok(selectedRow.some(seg => seg.text === 'Theme' && seg.color === HOVER && seg.bold === true));
  } finally {await f.close();}
});

test('the compact header searches and × checks an in-progress edit even with a filter', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages, 38, 12);
  try {
    const close = () => ui.click(ui.lines()[0]!.indexOf('×'), 0);
    await close(); assert.equal(ui.calls.discards, 1);
    await ui.click(ui.lines()[0]!.indexOf('/ Search'), 0);
    await ui.key('your name'); await ui.key('\r');
    const row = rowOf(ui.lines(), 'Your name');
    await ui.click(ui.lines()[row]!.indexOf('(none)'), row);
    await ui.key('Ada'); assert.match(ui.screen(), /Ada▌/);
    await close(); assert.equal(ui.calls.discards, 1);
    assert.match(ui.screen(), /Discard 1 unsaved change\?/);
    await ui.key('n'); assert.match(ui.screen(), /Ada \*/);
    await close(); await ui.key('y'); assert.equal(ui.calls.discards, 2);
  } finally {await ui.close(); await f.close();}
});

test('boolean arrows set a side idempotently and Enter toggles without saving', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages, 90, 24);
  try {
    await ui.key('\x1b[B\x1b[B\x1b[B');
    await ui.key('a'); await ui.key('\x1b[D'); assert.match(ui.screen(), /Animations +\[ \] Off \*/);
    assert.match(ui.screen(), /Default On/);
    await ui.key('d'); await ui.key('\x1b[C'); assert.match(ui.screen(), /Animations +\[✓\]/);
    assert.doesNotMatch(ui.screen(), /Settings · .*unsaved|Backspace Reset/);
    await ui.key('\r'); await ui.key('\r'); assert.deepEqual(ui.calls.saved, []);
    await ui.key('\r'); await ui.key('\x13'); assert.deepEqual(ui.calls.saved, [{animations: false}]);
  } finally {await ui.close(); await f.close();}
});

test('narrow numeric reset stays clickable and reverts only the selected draft', async () => {
  const f = await settingsFixture();
  const ui = await mount(f.items(), f.pages, 38, 16);
  try {
    await ui.key('s'); await ui.key('s'); await ui.key('d'); await ui.key('/'); await ui.key('context bar width'); await ui.key('\r'); await ui.key('d');
    assert.match(ui.screen(), /Range .*step 4/);
    const row = rowOf(ui.lines(), 'Backspace Reset');
    await ui.click(ui.lines()[row]!.indexOf('Reset'), row);
    await ui.key('\x13'); assert.deepEqual(ui.calls.saved, [{cursor: 'Underline _'}]);
  } finally {await ui.close(); await f.close();}
});

test('below the floor only the widening hint and close action remain', async () => {
  const ui = await mount([], [], 37, 12);
  try {
    assert.equal(ui.screen().trim(), 'Widen to 38 columns · Esc Close');
    await ui.key('/'); await ui.key('\x1b');
    assert.equal(ui.calls.discards, 1);
    await ui.click(ui.lines()[0]!.indexOf('Esc'), 0);
    assert.equal(ui.calls.discards, 2);
  } finally {await ui.close();}
});
