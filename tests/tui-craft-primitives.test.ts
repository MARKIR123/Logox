import assert from 'node:assert/strict';
import test from 'node:test';
import {mixHex, palette} from '../src/tui/appearance/theme.js';
import {planActivityHeatmap} from '../src/tui/components/activity-heatmap.js';
import {planGroupHeader} from '../src/tui/components/group-header.js';
import {planKpiGrid} from '../src/tui/components/kpi-grid.js';
import {meterBarSegments} from '../src/tui/components/meter-bar.js';
import {footerParts, panelRows, planPanelFrame} from '../src/tui/components/panel-frame.js';
import {paneTiers, planSplitPane, resolvePaneTier} from '../src/tui/components/split-pane.js';
import {tabRow} from '../src/tui/components/tab-row.js';
import {themeTiers} from '../src/tui/panels/theme-layout.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const text = (segments: readonly {text: string}[]) => segments.map(s => s.text).join('');
const columns = [37, 38, 49, 50, 89, 90, 120];

test('pane tiers switch whole blocks at the column and row thresholds', () => {
  assert.deepEqual(paneTiers, {splitColumns: 90, singleColumns: 50, compactColumns: 38, compactRows: 14});
  for (const rows of [12, 14, 24]) {
    assert.deepEqual(columns.map(width => resolvePaneTier(width, rows)), rows < 14
      ? ['floor', 'compact', 'compact', 'compact', 'compact', 'compact', 'compact']
      : ['floor', 'compact', 'compact', 'single', 'single', 'split', 'split']);
  }
  assert.equal(themeTiers.wideColumns, paneTiers.splitColumns);
  assert.equal(themeTiers.stackedColumns, paneTiers.singleColumns);
});

test('preview stays lit, dual lists dim only the inactive pane and the divider is neutral', () => {
  for (const focus of ['left', 'right'] as const) {
    const opts = {columns: 98, rows: 24, focus};
    const preview = planSplitPane({...opts, mode: 'preview'});
    const dual = planSplitPane({...opts, mode: 'dual'});
    assert.deepEqual([preview.leftDimmed, preview.rightDimmed], [false, false]);
    assert.deepEqual([dual.leftDimmed, dual.rightDimmed], [focus !== 'left', focus !== 'right']);
    assert.deepEqual(preview.divider, {col: 37, text: '│', color: palette.line});
    assert.deepEqual(dual.divider, preview.divider);
    assert.equal(dual.left!.x1 + 3, dual.right!.x0);
    assert.equal(dual.right!.x1, 98);
    const single = planSplitPane({...opts, mode: 'dual', columns: 89});
    assert.equal(single.divider, null);
    assert.deepEqual(single[focus], {x0: 0, x1: 89, y0: 0, y1: 24});
    assert.equal(single[focus === 'left' ? 'right' : 'left'], null);
    assert.equal(planSplitPane({...opts, mode: 'preview', minLeft: 28, leftRatio: .1}).left!.x1, 28);
  }
});

test('meter labels align in display cells and a short meter yields just its value', () => {
  const meter = {ratio: .625, cells: 8, tone: 'success', label: '基准', labelWidth: 8, value: '62.5%'};
  const first = meterBarSegments(meter);
  assert.equal(text(first), '基准     ━━━━━─── 62.5%');
  assert.equal(first[2]?.tone, 'line');
  for (const label of ['personal', '基准', '测量数据长']) {
    assert.equal(displayWidth(text(meterBarSegments({...meter, label})).split('━')[0]!), 9);
  }
  for (const cells of [0, 1, 3]) assert.equal(text(meterBarSegments({...meter, cells})), '62.5%');
  assert.equal(text(meterBarSegments({cells: 4, ratio: -1, tone: 'accent'})), '────');
  assert.equal(text(meterBarSegments({cells: 4, ratio: 2, tone: 'accent'})), '━━━━');
});

test('KPI colons, inline meters and hit spans align across CJK values and resizes', () => {
  const items = [
    {label: '调用', value: '123', id: 'calls'}, {label: 'Cache', value: '50%', id: 'cache', meter: {tone: palette.success, ratio: .5, cells: 8}},
    {label: 'Sessions', value: '示例'}, {label: 'Total tokens', value: '1.2M'},
  ];
  const grid = planKpiGrid(items, 90, 'split');
  assert.equal(grid.rows.length, 2);
  const colons = (line: string) => [...line.matchAll(/:/g)].map(m => displayWidth(line.slice(0, m.index)));
  assert.deepEqual(colons(text(grid.rows[0]!)), [8, 59]);
  assert.deepEqual(colons(text(grid.rows[1]!)), [8, 59]);
  assert.match(text(grid.rows[0]!), /━━━━──── 50%$/);
  assert.equal(grid.rows[0]!.find(s => s.text === '────')?.color, palette.line);
  const narrow = planKpiGrid([{label: 'Long label', value: '12.5%'}], 10, 'compact');
  assert.match(text(narrow.rows[0]!), /: 12.5%$/);
  assert.deepEqual(grid.hits.map(hit => hit.region), [{y: 0, x0: 0, x1: 13}, {y: 0, x0: 47, x1: 73}]);
  for (const tier of ['single', 'compact'] as const) {
    const stacked = planKpiGrid(items, 40, tier);
    assert.equal(stacked.rows.length, 4);
    for (const row of stacked.rows) assert.deepEqual(colons(text(row)), [12]);
    assert.equal(text(stacked.rows[1]!).includes('━'), tier === 'single');
    assert.equal(stacked.hits[1]?.region.y, 1);
  }
  for (let width = 1; width <= 60; width++) {
    const {rows, hits} = planKpiGrid(items, width, 'split');
    assert.ok(rows.every(row => displayWidth(text(row)) <= width));
    assert.ok(hits.every(hit => hit.region.x1 <= width));
  }
});

test('group count drops whole and active groups and narrow tabs take the window colour without a cursor', () => {
  const group = planGroupHeader({label: '资源', count: 0, width: 8});
  assert.equal(text(group.segments), '资源 · 0');
  assert.equal(group.region.x1, 8);
  assert.equal(group.segments[0]?.color, palette.muted);
  const active = planGroupHeader({label: '资源', count: 12, active: true, width: 7, windowColor: palette.user});
  assert.deepEqual(active.segments, [{text: '资源', color: palette.user, bold: true}]);
  const tabs = [{label: '会话列表', id: 'a'}, {label: 'History', id: 'b'}];
  for (const width of [9, 18, 48]) {
    const row = tabRow({tabs, active: 'a', width, windowColor: palette.user});
    assert.doesNotMatch(text(row.segments), /❯/);
    assert.equal(row.regions.at(-1)!.region.x1, displayWidth(text(row.segments)));
    assert.ok(displayWidth(text(row.segments)) <= width);
  }
});

test('frame rows preserve legacy geometry, header offsets and key hits when description drops', () => {
  assert.deepEqual(panelRows(14), {bodyY: 2, bodyHeight: 10, footerY: 12});
  assert.deepEqual(panelRows(14, true), {bodyY: 2, bodyHeight: 11, footerY: 13});
  const run = () => {};
  for (const width of [38, 49, 50, 90]) for (const height of [12, 14, 24]) {
    const opts = {width, height, top: 3, tabDivider: true, tabs: 'Tabs', contextFooter: 'Details', backLabel: '团队', onBack: run, onClose: run};
    const frame = planPanelFrame(opts), show = height >= 14 && width >= 50;
    assert.equal(frame.context, show ? 'Details' : undefined);
    assert.deepEqual(frame.back?.region, {x0: 2, x1: 8, y: 3});
    assert.deepEqual(frame.close?.region, {x0: width - 3, x1: width - 2, y: 3});
    assert.equal(frame.bodyY, 3);
    assert.equal(frame.bodyHeight, height - 4 - Number(show));
    assert.equal(footerParts('Esc', [{label: 'Esc', run}], width, 3, height, false, opts)[0]?.region?.y, height + 2);
  }
});

test('UTC heatmap fits 8–16 weeks with exact hits, theme-derived levels and no future or off-grid activity', () => {
  const todayUtcDay = Date.parse('2026-01-03T00:00:00Z') / 86_400_000;
  const daily = [1, 2, 3, 4, 0, 99].map((calls, i) => ({day: todayUtcDay - (i === 5 ? 120 : i), calls, tokens: 0, sessions: 1}));
  const opts = {daily, todayUtcDay, width: 40, lineHex: palette.line, bgHex: palette.bg, accentHex: palette.user, mutedHex: palette.muted};
  assert.equal(planActivityHeatmap({...opts, width: 23}), null);
  assert.equal(planActivityHeatmap({...opts, tier: 'compact'}), null);
  for (const width of [24, 25, 32, 38, 40, 120]) {
    const plan = planActivityHeatmap({...opts, width})!;
    assert.equal(plan.weeks, Math.min(16, Math.floor((width - 8) / 2)));
    assert.equal(plan.rows.length, 9);
    assert.ok(plan.rows.every(row => displayWidth(text(row)) <= width));
    assert.match(text(plan.rows[0]!), /Dec +Jan/);
    assert.equal(text(plan.rows[8]!).trim(), 'Less · ░ ▒ ▓ █ More');
    assert.equal(new Set(plan.hits.map(hit => hit.day)).size, plan.weeks * 7);
    for (const {day, row, col, region} of plan.hits) {
      assert.equal(row, new Date(day * 86_400_000).getUTCDay() + 1);
      assert.equal(col, 5 + 2 * (plan.weeks - 1 - Math.floor((todayUtcDay - day) / 7)));
      assert.deepEqual(region, {y: row, x0: col, x1: col + 1});
      const level = daily.find(p => p.day === day)?.calls ?? 0;
      assert.equal(text(plan.rows[row]!)[col], '·░▒▓█'[level]);
    }
    assert.equal(plan.rows[1]![1]?.color, palette.line);
    assert.equal(plan.rows[7]!.at(-2)?.color, mixHex(palette.user, palette.bg, .35));
  }
  const midweek = planActivityHeatmap({...opts, todayUtcDay: todayUtcDay - 3, selectedDay: todayUtcDay - 4, hoveredDay: todayUtcDay - 3})!;
  assert.equal(midweek.hits.length, 109);
  assert.ok(midweek.hits.every(hit => hit.day <= todayUtcDay - 3));
  assert.equal(midweek.rows[4]!.at(-2)?.bold, true);
  assert.equal(midweek.rows[3]!.at(-2)?.bold, undefined);
});
