import test from 'node:test';
import assert from 'node:assert/strict';
import {displayWidth} from '../src/tui/terminal/text.js';
import {createBuilder, appendActorCard, actionAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {STOP_LABEL, STOPPING_LABEL, stopControl} from '../src/tui/timeline/stop-control.js';
import {hoverStyle} from '../src/tui/appearance/hover.js';
import {palette} from '../src/tui/appearance/theme.js';

const WINDOW = '#12ab34';

test('stopControl draws one label and a region computed from the frame that docks it', () => {
  const idle = stopControl({disabled: false, focused: false, hovered: false}, WINDOW, 'k:stop', {gutterCols: 3, innerWidth: 40});
  assert.equal(idle.label, STOP_LABEL);
  assert.deepEqual(idle.region, {startCol: 3 + 40 - displayWidth(STOP_LABEL), endCol: 43});
  assert.equal(idle.segment.color, palette.muted, 'at rest the label is muted');
  assert.notEqual(idle.segment.bold, true);
  const hot = stopControl({disabled: false, focused: false, hovered: true}, WINDOW, 'k:stop', {gutterCols: 3, innerWidth: 40});
  assert.equal(hot.segment.color, hoverStyle(true, WINDOW).color, 'hover is the window colour');
  assert.equal(hot.segment.bold, true);
  const focused = stopControl({disabled: false, focused: true, hovered: false}, WINDOW, 'k:stop', {gutterCols: 3, innerWidth: 40});
  assert.equal(focused.segment.color, WINDOW);
  const stopping = stopControl({disabled: true, focused: false, hovered: false}, WINDOW, 'k:stop', {gutterCols: 0, innerWidth: 20});
  assert.equal(stopping.label, STOPPING_LABEL);
  assert.equal(stopping.region.endCol - stopping.region.startCol, displayWidth(STOPPING_LABEL));
});

const roles = {kalon: {symbol: '◇', name: 'Kalon', title: 'Kalon', color: '#c2a14b'}};
function actorRows(width: number, task: string, stop: {disabled: boolean; focused: boolean; hovered: boolean}, status = 'Running'): SceneRow[] {
  const builder = createBuilder(width, null, roles);
  appendActorCard(builder, {id: 'card', owner: 'kalon', roles, task, status, open: false, railColor: '#c2a14b', stop, activityId: 'act-1', renderBody: () => {}});
  return builder.rows;
}
const labelOf = (row: SceneRow) => Array.from(row.text).length ? row.text : '';

test('the actor card Stop control hits exactly the drawn label, even when the title says Stop', () => {
  for (const task of ['Refactor the transport layer', 'Stop the world ■ Stop ■ Stop']) {
    const rows = actorRows(100, task, {disabled: false, focused: false, hovered: false});
    const row = rows.find(item => item.controls?.length)!;
    assert.ok(row, 'a row carries the control: ' + task);
    const control = row.controls![0]!;
    assert.equal(control.action.kind, 'stop_actor');
    assert.equal(control.action.foldId, 'act-1');
    const drawn = (row.segments ?? []).filter(segment => segment.text === STOP_LABEL);
    assert.equal(drawn.length, 1, 'the label is its own segment');
    const prefix = (row.segments ?? []).slice(0, (row.segments ?? []).indexOf(drawn[0]!)).reduce((sum, segment) => sum + displayWidth(segment.text), 0);
    assert.equal(control.startCol, prefix + 2, 'the region starts where the label is drawn (after the two-cell rail)');
    assert.equal(control.endCol - control.startCol, displayWidth(STOP_LABEL));
    assert.equal(actionAt(row, control.startCol)?.kind, 'stop_actor');
    assert.notEqual(actionAt(row, control.startCol - 1)?.kind, 'stop_actor');
    assert.ok(labelOf(row).includes(STOP_LABEL));
  }
});

test('the actor card Stop takes the hover look in the card colour, bold, and Stopping is disabled', () => {
  const hovered = actorRows(100, 'Refactor', {disabled: false, focused: false, hovered: true});
  const label = hovered.flatMap(row => row.segments ?? []).find(segment => segment.text === STOP_LABEL)!;
  assert.equal(label.color, roles.kalon.color);
  assert.equal(label.bold, true);
  const rest = actorRows(100, 'Refactor', {disabled: false, focused: false, hovered: false});
  assert.equal(rest.flatMap(row => row.segments ?? []).find(segment => segment.text === STOP_LABEL)!.color, palette.muted);
  const stopping = actorRows(100, 'Refactor', {disabled: true, focused: false, hovered: false});
  const row = stopping.find(item => item.controls?.length)!;
  assert.equal(row.controls![0]!.disabled, true);
  assert.ok(row.text.includes(STOPPING_LABEL));
});

test('a narrow actor card keeps the control on the status row it draws', () => {
  const rows = actorRows(26, 'A long task that will not fit on the header row at all', {disabled: false, focused: false, hovered: false});
  const row = rows.find(item => item.controls?.length)!;
  assert.ok(row, 'the control survives wrapping');
  const control = row.controls![0]!;
  assert.equal(control.endCol - control.startCol, displayWidth(STOP_LABEL));
  assert.equal(row.text.slice(row.text.length - STOP_LABEL.length), STOP_LABEL);
});
