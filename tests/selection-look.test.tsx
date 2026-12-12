import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import chalk from 'chalk';
import {act} from 'react';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {MouseHost} from '../src/tui/terminal/mouse.js';
import {SettingsPage} from '../src/tui/panels/settings-page.js';
import {pointerOnRow, selectionLook, SELECT_BLANK, SELECT_LEAD} from '../src/tui/appearance/selection.js';
import {palette} from '../src/tui/appearance/theme.js';
import {settingsFixture} from './settings-fixture.js';
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
chalk.level = 3;
const ACTOR = '#ff8800', ACTOR_SGR = '38;2;255;136;0';

test('selectionLook: selected is a cursor and the window colour, bold; the rest keep a blank slot of the same width', () => {
  const selected = selectionLook({selected: true, windowColor: ACTOR, rest: {color: palette.muted}});
  assert.deepEqual(selected, {lead: SELECT_LEAD, leadColor: ACTOR, color: ACTOR, bold: true});
  const rest = selectionLook({selected: false, windowColor: ACTOR, rest: {color: palette.muted}});
  assert.deepEqual(rest, {lead: SELECT_BLANK, leadColor: palette.muted, color: palette.muted, bold: false});
  assert.equal(rest.lead.length, selected.lead.length, 'nothing shifts when the cursor appears');
  assert.equal(selectionLook({selected: false, windowColor: ACTOR}).color, palette.fg, 'the resting colour defaults to the foreground');
});

test('selectionLook: hover lights the label only (window colour, bold), the lead stays blank; selection wins over hover', () => {
  const hovered = selectionLook({selected: false, hovered: true, windowColor: ACTOR, rest: {color: palette.muted}});
  assert.equal(hovered.lead, SELECT_BLANK);
  assert.equal(hovered.leadColor, palette.muted);
  assert.equal(hovered.color, ACTOR);
  assert.equal(hovered.bold, true);
  assert.deepEqual(selectionLook({selected: true, hovered: true, windowColor: ACTOR}), selectionLook({selected: true, windowColor: ACTOR}));
  assert.equal(selectionLook({selected: true, windowColor: undefined}).color, palette.accent, 'without a window colour the theme accent stands in');
});

test('pointerOnRow: one row inside the width, or a block of rows from an offset', () => {
  assert.equal(pointerOnRow(null, 3, 10), false);
  assert.equal(pointerOnRow({x: 0, y: 3}, 3, 10), true);
  assert.equal(pointerOnRow({x: 9, y: 3}, 3, 10), true);
  assert.equal(pointerOnRow({x: 10, y: 3}, 3, 10), false);
  assert.equal(pointerOnRow({x: 5, y: 4}, 3, 10), false);
  assert.equal(pointerOnRow({x: 5, y: 4}, 3, 10, {rows: 2}), true);
  assert.equal(pointerOnRow({x: 5, y: 5}, 3, 10, {rows: 2}), false);
  assert.equal(pointerOnRow({x: 2, y: 3}, 3, 10, {x0: 4}), false);
  assert.equal(pointerOnRow({x: 4, y: 3}, 3, 10, {x0: 4}), true);
});

test('in an actor window the selected list row draws its cursor and label in that actor colour, not the Director accent', async () => {
  const f = await settingsFixture();
  const input = new Input(), output = new TerminalScreen(); output.columns = 100; output.rows = 30;
  let instance!: ReturnType<typeof render>;
  try {
    await act(async () => {
      instance = render(<MouseHost subscribe={() => () => {}} color={ACTOR}>
        <SettingsPage items={f.items()} pages={f.pages} width={100} height={30} saving={false} error="" sub={undefined}
          onSave={() => {}} onPreview={() => {}} onDiscard={() => {}} onOpenPage={() => {}} onCloseSub={() => {}}/>
      </MouseHost>, {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});
    });
    await act(async () => {await instance.waitUntilRenderFlush();});
    const raw = output.text, cursor = raw.indexOf('❯ ');
    assert.ok(cursor >= 0, 'a selected row carries the cursor');
    // The cursor and the label share one style run: the actor colour (and bold) opens it right before `❯ Theme`.
    const window = raw.slice(Math.max(0, cursor - 40), cursor + 20);
    assert.match(window, new RegExp(ACTOR_SGR + 'm(\u001b\[[0-9;]*m)*❯ Theme'), 'cursor and label are drawn in the actor colour: ' + JSON.stringify(window));
  } finally {
    await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy(); await f.close();
  }
});
