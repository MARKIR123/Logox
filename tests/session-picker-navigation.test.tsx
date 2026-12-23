import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {SessionPicker, sessionList} from '../src/tui/panels/session-picker.js';
import {sessionLayout} from '../src/tui/panels/session-picker-layout.js';
import {planSplitPane} from '../src/tui/components/split-pane.js';
import {MouseHost} from '../src/tui/terminal/mouse.js';
import {palette} from '../src/tui/appearance/theme.js';
import type {PickerItem} from '../src/runtime/command-surface.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

const browser = {current: 'main', selected: 'main', loading: false, workspaces: [
  {key: 'main', name: 'Logox', state: 'registered', host: 'active', running: 2, waiting: 1, pinned: false},
  {key: 'gone', name: 'Lost', state: 'missing', host: 'cold', running: 0, waiting: 0, pinned: false},
]} as const;
const items: readonly PickerItem[] = [
  {id: 'a', label: 'Alpha', detail: 'one', editable: true, session: {state: 'approval', running: true, created: 1}},
  {id: 'b', label: 'Beta', detail: 'two', deletable: true, session: {state: 'history'}},
  {id: 'new', label: 'New', session: {state: 'new'}},
];

async function renderSessions(width: number, height: number) {
  const input = new Input(), output = new TerminalScreen();
  output.columns = width; output.rows = height;
  const events: string[] = [];
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(<MouseHost color={palette.accent} subscribe={() => () => {}}>
      <SessionPicker title="Sessions" width={width} height={height} items={items} browser={browser} current="a" motion={false}
        onSelect={id => events.push('open ' + id)} onCancel={() => events.push('close')} onTogglePin={id => events.push('pin ' + id)}
        onDelete={id => events.push('delete ' + id)} onStop={id => events.push('stop ' + id)} onEdit={id => events.push('edit ' + id)}
        onRename={(id, title) => events.push(id + ' ' + title)} onPinWorkspace={() => events.push('pin workspace')}
        onManageWorkspace={action => events.push(JSON.stringify(action))} onAddWorkspace={path => events.push('add ' + path)}/>
    </MouseHost>, {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});
  });
  await instance.waitUntilRenderFlush();
  const key = async (text: string) => {await act(async () => {input.write(text);}); await instance.waitUntilRenderFlush();};
  return {events, key, frame: () => output.lines.join('\n'),
    async close() {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}

test('/resume: horizontal editing stays in the search even at a text boundary', async () => {
  const ui = await renderSessions(120, 20);
  try {
    await ui.key('\x1b[C'); await ui.key('/'); await ui.key('lpha');
    await ui.key('\x1b[H'); await ui.key('\x1b[D'); await ui.key('A');
    assert.match(ui.frame(), /\/ Alpha/);
    assert.deepEqual(ui.events, []);
  } finally {await ui.close();}
});

test('/resume: an arrow at either edge moves between panes but never closes the page or opens a session', async () => {
  const ui = await renderSessions(120, 20);
  try {
    assert.match(ui.frame(), /❯ ● Logox/);
    await ui.key('\x1b[D');
    assert.deepEqual(ui.events, [], 'left at the workspace edge never closes the page');
    assert.match(ui.frame(), /❯ ● Logox/);
    await ui.key('\x1b[C');
    assert.match(ui.frame(), /❯ ☆ Alpha/, 'right enters the sessions pane');
    await ui.key('\x1b[C');
    assert.deepEqual(ui.events, [], 'right at the session edge never opens a session');
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    await ui.key('\x1b[D');
    assert.match(ui.frame(), /❯ ● Logox/, 'left comes back to the workspaces');
    assert.deepEqual(ui.events, [], 'still no side effect');
  } finally {await ui.close();}
});

test('/resume: the scope strip only changes the scope while it owns the arrows', async () => {
  const ui = await renderSessions(120, 20);
  try {
    await ui.key('\x1b[C');
    assert.match(ui.frame(), /❯ ☆ Alpha/);
    // The New row sits above the first session, so the top of the list needs two steps up.
    await ui.key('\x1b[A');
    assert.match(ui.frame(), /❯ \+ New session/);
    await ui.key('\x1b[A');
    assert.match(ui.frame(), /←→ Scope/, 'the scope strip took the arrows');
    assert.doesNotMatch(ui.frame(), /← Workspaces/, 'and left/right no longer switch panes');
    await ui.key('\x1b[C');
    assert.match(ui.frame(), /Alpha/);
    assert.doesNotMatch(ui.frame(), /Beta/, 'right changed the scope to Running instead of switching panes');
    assert.match(ui.frame(), /❯ ● Logox|WORKSPACES/);
    assert.doesNotMatch(ui.frame(), /❯ ● Logox/, 'the workspace pane is still unfocused');
    await ui.key('\x1b[D');
    assert.match(ui.frame(), /Beta/, 'left cycles the scope back to All');
    await ui.key('\x1b[A');
    assert.match(ui.frame(), /←→ Scope/, 'up inside the strip stays there');
    await ui.key('\r');
    assert.deepEqual(ui.events, [], 'Enter on the strip never opens a session');
    assert.doesNotMatch(ui.frame(), /←→ Scope/, 'Enter hands the arrows back to the list');
    assert.match(ui.frame(), /← Workspaces/);
    await ui.key('\x1b[D');
    assert.match(ui.frame(), /❯ ● Logox/, 'left switches panes again once the list owns the arrows');
    assert.deepEqual(ui.events, []);
    // Enter still opens the selected session once the list owns Enter.
    await ui.key('\x1b[C');
    await ui.key('\r');
    assert.deepEqual(ui.events, ['open a']);
  } finally {await ui.close();}
});

test('/resume: without a scope strip the floor layout keeps every boundary arrow harmless', async () => {
  const ui = await renderSessions(37, 12);
  try {
    assert.match(ui.frame(), /● Alpha/);
    await ui.key('\x1b[C');
    assert.deepEqual(ui.events, [], 'right at the single-pane edge never opens a session');
    await ui.key('\t');
    assert.match(ui.frame(), /WORKSPACES|Logox/);
    await ui.key('\x1b[D');
    assert.deepEqual(ui.events, [], 'left in the workspace pane never closes the page');
    await ui.key('\x1b[A');
    assert.deepEqual(ui.events, [], 'the workspace list still answers up');
  } finally {await ui.close();}
});

test('the focused scope strip underlines its active scope without moving a hit region', () => {
  const now = new Date(2026, 11, 17, 12).getTime();
  const list = sessionList(items.map(item => item.session?.state === 'new' ? item : {...item, session: {...item.session!, updated: now}}), 'All', '', now);
  const build = (stripFocused: boolean) => sessionLayout({panes: planSplitPane({columns: 120, rows: 20, mode: 'dual', focus: 'right'}),
    top: 0, height: 16, padding: 2, scope: 'All', list, index: 0, current: 'a', accent: palette.accent, pointer: null,
    rightLevel: 1, searchLabel: '/ Type to filter…', empty: '', canPin: true, browser, columns: 120, stripFocused});
  const plain = build(false), focused = build(true);
  const text = (layout: ReturnType<typeof build>) => layout.rows.map(line => line.map(part => part.text).join(''));
  assert.deepEqual(text(focused), text(plain), 'focus never shifts the strip');
  assert.deepEqual(focused.hits.map(hit => hit.region), plain.hits.map(hit => hit.region), 'and never moves a click region');
  const underlined = (layout: ReturnType<typeof build>) => layout.rows.flat().filter(part => part.underline).map(part => part.text);
  assert.deepEqual(underlined(plain), []);
  assert.deepEqual(underlined(focused), ['All 2'], 'only the active scope wears the focus mark');
});
