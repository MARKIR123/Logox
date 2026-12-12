import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import chalk from 'chalk';
import {act, type ReactElement} from 'react';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {MouseHost} from '../src/tui/terminal/mouse.js';
import {SettingsPage} from '../src/tui/panels/settings-page.js';
import {CommandSuggestions} from '../src/tui/commands/command-suggestions.js';
import {accentFor} from '../src/tui/appearance/accent.js';
import {palette} from '../src/tui/appearance/theme.js';
import {tabRow} from '../src/tui/components/tab-row.js';
import {ruleRow, RULE_LEAD} from '../src/tui/components/rule-row.js';
import {settingsFixture} from './settings-fixture.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
chalk.level = 3;
const ACTOR = '#a070ff', ACTOR_SGR = '38;2;160;112;255';
const sgrOf = (hex: string) => '38;2;' + [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16)).join(';');

test('accentFor: the window colour, or the theme accent where no window exists', () => {
  assert.equal(accentFor(ACTOR), ACTOR);
  assert.equal(accentFor(undefined), palette.accent);
});

test('tabRow: the selected tab is `❯ ` plus the window colour, bold; the others keep a blank slot, a muted label, and hover lights the label alone', () => {
  const tabs = [{id: 'a', label: 'Alpha'}, {id: 'b', label: 'Beta'}, {id: 'c', label: 'Gamma'}];
  const row = tabRow({tabs, active: 'b', windowColor: ACTOR, width: 60, y: 4, x0: 2});
  assert.equal(row.narrow, false);
  assert.equal(row.segments.map(part => part.text).join(''), '  Alpha  ❯ Beta    Gamma  ');
  const lead = row.segments.find(part => part.text === '❯ ')!, label = row.segments.find(part => part.text === 'Beta')!;
  assert.deepEqual([lead.color, lead.bold, label.color, label.bold], [ACTOR, true, ACTOR, true]);
  const rest = row.segments.find(part => part.text === 'Alpha')!;
  assert.deepEqual([rest.color, rest.bold], [palette.muted, undefined]);
  assert.deepEqual(row.regions.map(cell => [cell.id, cell.region.x0, cell.region.x1, cell.region.y]), [['a', 2, 11, 4], ['b', 11, 19, 4], ['c', 19, 28, 4]], 'regions tile the strip from x0');
  const hovered = tabRow({tabs, active: 'b', windowColor: ACTOR, width: 60, y: 4, x0: 2, pointer: {x: 5, y: 4}});
  const over = hovered.segments.find(part => part.text === 'Alpha')!;
  assert.deepEqual([over.color, over.bold], [ACTOR, true]);
  assert.equal(hovered.segments.find(part => part.text === '  ')?.color, palette.muted, 'the blank slot never lights');
  assert.equal(tabRow({tabs, active: 'b', windowColor: undefined, width: 60}).segments.find(part => part.text === 'Beta')!.color, palette.accent);
});

test('tabRow: too narrow becomes one `❯ Tab · n/N` run with a single stepping region', () => {
  const tabs = [{id: 'a', label: 'Alpha'}, {id: 'b', label: 'Beta'}, {id: 'c', label: 'Gamma'}];
  const row = tabRow({tabs, active: 'c', windowColor: ACTOR, width: 20, y: 1, x0: 3});
  assert.equal(row.narrow, true);
  assert.equal(row.segments.map(part => part.text).join(''), '❯ Gamma · 3/3');
  assert.deepEqual(row.regions.map(cell => cell.id), ['']);
  assert.ok(row.segments.every(part => part.color === ACTOR && part.bold === true));
});

test('ruleRow: no title is dashes; a title is `─── Title ───…`; a right label sits before the closing dashes and reports its range', () => {
  assert.equal(ruleRow({width: 12, color: ACTOR}).segments.map(part => part.text).join(''), '─'.repeat(12));
  const titled = ruleRow({width: 30, color: ACTOR, title: 'Inbox'});
  const text = titled.segments.map(part => part.text).join('');
  assert.equal(text.length, 30);
  assert.ok(text.startsWith(RULE_LEAD + ' Inbox ─'), text);
  assert.ok(titled.segments.every(part => part.color === ACTOR));
  const both = ruleRow({width: 40, color: ACTOR, title: [{text: 'Inbox', color: palette.fg, bold: true}, {text: ' · held', color: palette.muted}], right: 'Send all'});
  const line = both.segments.map(part => part.text).join('');
  assert.equal(line.length, 40);
  assert.ok(line.endsWith(' Send all ───'), line);
  assert.deepEqual(both.rightRange, {x0: line.indexOf('Send all'), x1: line.indexOf('Send all') + 8});
  assert.equal(both.segments.find(part => part.part === 'right')?.text, 'Send all');
  assert.equal(both.segments.find(part => part.text === 'Inbox')?.bold, true);
  const crowded = ruleRow({width: 18, color: ACTOR, title: 'Inbox · held', right: 'Send all'});
  assert.equal(crowded.rightRange, undefined, 'the right label is dropped before the title shrinks under five cells');
  assert.equal(crowded.segments.map(part => part.text).join('').length, 18);
});

async function renderInActorWindow(element: ReactElement, columns: number, rows: number): Promise<string> {
  const input = new Input(), output = new TerminalScreen(); output.columns = columns; output.rows = rows;
  let instance!: ReturnType<typeof render>;
  try {
    await act(async () => {
      instance = render(<MouseHost subscribe={() => () => {}} color={ACTOR}>{element}</MouseHost>,
        {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
    });
    await act(async () => {await instance.waitUntilRenderFlush();});
    return output.text;
  } finally {
    await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();
  }
}

test('in an actor window the settings page rule, title and selected row all take that actor colour, none the theme accent', async () => {
  assert.notEqual(palette.accent.toLowerCase(), ACTOR, 'the fixture colour must differ from the theme accent');
  const f = await settingsFixture();
  try {
    const raw = await renderInActorWindow(<SettingsPage items={f.items()} pages={f.pages} width={100} height={30} saving={false} error="" sub={undefined}
      onSave={() => {}} onPreview={() => {}} onDiscard={() => {}} onOpenPage={() => {}} onCloseSub={() => {}}/>, 100, 30);
    const top = raw.indexOf('─'.repeat(40));
    assert.ok(top >= 0, 'the page draws its top rule');
    assert.ok(raw.slice(Math.max(0, top - 60), top).includes(ACTOR_SGR), 'the top rule is the actor colour: ' + JSON.stringify(raw.slice(Math.max(0, top - 60), top)));
    const cursor = raw.indexOf('❯ ');
    assert.match(raw.slice(Math.max(0, cursor - 40), cursor + 20), new RegExp(ACTOR_SGR + 'm(\u001b\\[[0-9;]*m)*❯ '), 'the selected row takes the actor colour');
    assert.ok(!raw.includes(sgrOf(palette.accent)), 'nothing on the page is drawn in the theme accent');
  } finally {
    await f.close();
  }
});

test('in an actor window the command menu title rule and selected row take that actor colour, none the theme accent', async () => {
  const commands = [{name: '/settings', description: 'Open settings'}, {name: '/theme', description: 'Pick a theme'}];
  const raw = await renderInActorWindow(<CommandSuggestions commands={commands} selectedIndex={0} columns={60} title="Commands"/>, 60, 8);
  const heading = raw.indexOf('Commands');
  assert.ok(heading >= 0 && raw.slice(Math.max(0, heading - 60), heading).includes(ACTOR_SGR), 'the heading rule is the actor colour: ' + JSON.stringify(raw.slice(Math.max(0, heading - 60), heading)));
  const cursor = raw.indexOf('❯ ');
  assert.ok(cursor >= 0 && raw.slice(Math.max(0, cursor - 40), cursor + 20).includes(ACTOR_SGR), 'the selected row is the actor colour');
  assert.ok(!raw.includes(sgrOf(palette.accent)), 'nothing in the menu is drawn in the theme accent');
});
