import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act, createElement} from 'react';
import {render} from 'ink';
import {palette} from '../src/tui/appearance/theme.js';
import {paintTooltipRow, planHoverTooltip, sliceCells, TOOLTIP_DWELL_MS, useHoverTooltip} from '../src/tui/components/hover-tooltip.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const bounds = {x0: 15, x1: 54, y0: 4, y1: 16};
const input = {bounds, anchorRow: 10, anchorCol: 35, text: 'Pin to top · s'};

test('dwell restarts on a new cell, clears on leave, and is immediate without motion', async t => {
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
  t.mock.timers.enable({apis: ['setTimeout']});
  let visible = false;
  function Probe({target, motion}: {target: string | null; motion: boolean}) {
    visible = useHoverTooltip(target, motion);
    return null;
  }
  const output = new PassThrough();
  let ui!: ReturnType<typeof render>;
  const show = (target: string | null, motion = true) => act(() => {ui.rerender(createElement(Probe, {target, motion}));});
  const advance = (ms: number) => act(() => {t.mock.timers.tick(ms);});
  await act(() => {ui = render(createElement(Probe, {target: 'a', motion: true}), {stdout: output, patchConsole: false});});
  try {
    await advance(399);
    assert.equal(visible, false);
    await show('b');
    await advance(399);
    assert.equal(visible, false);
    await advance(1);
    assert.equal(visible, true);
    await show(null);
    assert.equal(visible, false);
    await show('c');
    await show(null);
    await advance(400);
    assert.equal(visible, false);
    await show('d', false);
    assert.equal(visible, true);
  } finally {
    await act(() => {ui.unmount();});
    output.destroy();
  }
});

test('tooltip sits directly above the cell, clamps at both pane edges and flips at the top', () => {
  const plan = planHoverTooltip(input)!;
  assert.equal(TOOLTIP_DWELL_MS, 400);
  assert.equal(plan.x, input.anchorCol - Math.floor(plan.width / 2));
  assert.equal(plan.y + plan.rows.length, input.anchorRow);
  assert.equal(planHoverTooltip({...input, anchorCol: bounds.x0})!.x, bounds.x0);
  assert.equal(planHoverTooltip({...input, anchorCol: bounds.x1 - 1})!.x + plan.width, bounds.x1);
  assert.equal(planHoverTooltip({...input, anchorRow: 6})!.y, 7);
  assert.equal(planHoverTooltip({...input, anchorRow: 7})!.y, 4);
  assert.equal(planHoverTooltip({...input, anchorCol: bounds.x1}), undefined);
  assert.equal(planHoverTooltip({...input, anchorRow: 6, bounds: {...bounds, y1: 9}}), undefined);
  assert.deepEqual(plan.rows.map(row => row.map(s => s.text).join('')), [
    '╭' + '─'.repeat(plan.width - 2) + '╮', '│ Pin to top · s │', '╰' + '─'.repeat(plan.width - 2) + '╯',
  ]);
  for (const row of plan.rows) for (const part of row) assert.equal(part.bg, palette.bg);
  assert.equal(plan.rows[0]![0]!.color, palette.borderMuted);
});

test('painting preserves both styled sides and the divider without tearing wide glyphs', () => {
  const plan = planHoverTooltip({...input, anchorCol: 16, text: '置顶📌'.repeat(20), textTone: palette.accent})!;
  const left = {text: ' '.repeat(14) + '│', color: palette.line, bold: true};
  const right = {text: '尾', color: palette.warning, underline: true};
  const under = [left, {text: 'x'.repeat(bounds.x1 - bounds.x0)}, right];
  assert.equal(paintTooltipRow(under, input.anchorRow, plan), under);
  for (const i of [0, 1, 2]) {
    const row = paintTooltipRow(under, plan.y + i, plan);
    assert.deepEqual(row[0], left);
    assert.deepEqual(row.at(-1), right);
    assert.equal(displayWidth(row.map(s => s.text).join('')), bounds.x1 + 2);
  }
  assert.equal(plan.rows[1]![1]!.color, palette.accent);
  assert.match(plan.rows[1]![1]!.text, /… $/);
  assert.deepEqual(sliceCells([{text: '甲Z乙', italic: true}], 1, 4), [{text: ' Z ', italic: true}]);
  assert.equal(paintTooltipRow([], plan.y, plan)[0]!.text.length, plan.x);
});
