import {recordEdit, recordWrite} from '../src/tools/WriteTool/record.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import stringWidth from 'string-width';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdir, mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TerminalScreen} from './terminal-screen.js';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {App} from '../src/tui/app.js';
import {loadConfig} from '../src/config/config.js';
import {commandCatalog, commandHelp} from '../src/commands.js';
import type {Message} from '../src/runtime/contracts.js';
import type {Provider} from '../src/runtime/messages.js';
import {SIDEBAR_USAGE} from '../src/commands/tasks-page.js';
import {FadeSet} from '../src/tui/panels/hover-fade.js';
import {sideLine} from '../src/tui/panels/sidebar-frame.js';
import {palette} from '../src/tui/appearance/theme.js';
import {SIDEBAR_TABS, TOGGLE_ICON, activateTab, adjacentTab, buildTabMenu, closeTab, cycleTab, headerTargetAt, initialTabMenu, normalizeTabs, openTab, overlayTabMenu, stepTabMenuKey, stepTabMenuMouse, tabHeader, tabIcon, type SidebarTabsState} from '../src/tui/panels/sidebar-tabs.js';
import {PLAN_ACT_PREFIX, PLAN_EMPTY_TEXT, PLAN_PROGRAMME_ID, PLAN_TASK_PREFIX, changesModel, compact, emptyListView, listAtTop, paintList, planModel, stepListKey, stepListMouse, usageModel} from '../src/tui/panels/sidebar-pages.js';
import {actModel, directorCloses, programme} from '../src/runtime/team-acts.js';
import {taskGraph} from '../src/runtime/task-graph.js';
import {projectDelegations} from '../src/runtime/delegations.js';
import {teamEvents} from '../src/runtime/team-events.js';
import type {CommandSurface} from '../src/runtime/command-surface.js';
import {changeDetail, fileChanges} from '../src/tui/panels/changes-model.js';
import {useClassicStyle, createTestApplication as createApplication} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';
import {usageEntries} from '../src/tui/app.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}
type Application = Awaited<ReturnType<typeof createApplication>>;

const text = (line: readonly {text: string}[]) => line.map(segment => segment.text).join('');

// ---------------------------------------------------------------------------------------------------------------------------------- pure: tabs and header
test('the tab state is always valid: unknown and repeated ids drop out, the last tab cannot close, closing the shown one shows its neighbour, cycling wraps', () => {
  assert.deepEqual(normalizeTabs(undefined, undefined), {open: ['team'], active: 'team'}, 'fresh profile defaults to Team only');
  assert.deepEqual(normalizeTabs(['nope', 'usage', 'usage', 'plan', 'changes'], 'plan'), {open: ['usage', 'plan', 'changes'], active: 'plan'});
  assert.deepEqual(normalizeTabs(['usage'], 'team'), {open: ['usage'], active: 'usage'}, 'an active tab that is not open falls back to the first');
  let state: SidebarTabsState = normalizeTabs(['team']);
  assert.equal(closeTab(state, 'team'), state, 'the last tab stays');
  state = openTab(openTab(state, 'plan'), 'usage');
  assert.deepEqual(state, {open: ['team', 'plan', 'usage'], active: 'usage'});
  assert.equal(openTab(state, 'plan').active, 'plan');
  state = activateTab(state, 'plan');
  assert.deepEqual(closeTab(state, 'plan'), {open: ['team', 'usage'], active: 'usage'}, 'the right neighbour is shown');
  assert.deepEqual(closeTab(activateTab(state, 'team'), 'usage'), {open: ['team', 'plan'], active: 'team'}, 'closing another tab keeps the shown one');
  assert.equal(cycleTab(state, 1).active, 'usage');
  assert.equal(cycleTab(cycleTab(state, 1), 1).active, 'team', 'wraps around');
  assert.equal(cycleTab(state, -1).active, 'team');
  for (const tab of SIDEBAR_TABS) assert.equal(stringWidth(tab.icon), 1, tab.id + ' icon is one cell wide');
});

test('the header bar: active tab shows full title with heavy accent rule, inactive tabs show only icons and never change width on hover, hint appears only with active plan while Plan is closed, and every region hit-tests', () => {
  assert.equal(stringWidth(TOGGLE_ICON), 1, 'the toggle glyph is one cell wide');
  const one = tabHeader(normalizeTabs(['team']), 34);
  assert.equal(stringWidth(text(one.strip)), 34);
  assert.equal(stringWidth(text(one.rule)), 34);
  assert.ok(!text(one.strip).includes('×'), 'a single tab has no close mark');
  assert.ok(text(one.strip).includes('+'), '+ is always present to open the tab menu');
  assert.equal(text(one.strip).trimEnd().at(-1), TOGGLE_ICON, 'the toggle icon is the last cell');

  // Team active with Plan and Usage open: active tab full title + ×, inactive tabs icons only (≡ and $).
  const multi = activateTab(openTab(openTab(normalizeTabs(['team']), 'plan'), 'usage'), 'team');
  const header = tabHeader(multi, 38);
  const strip = text(header.strip), rule = text(header.rule);
  assert.equal(stringWidth(strip), 38); assert.equal(stringWidth(rule), 38);
  assert.match(strip, /^ Team × +≡ +\$ +\+ +◨ $/);
  assert.ok(!strip.includes('Plan') && !strip.includes('Usage'), 'inactive tabs show only their icons at rest');
  // Heavy underline sits under the active tab only.
  assert.equal(rule[1], '━');
  assert.equal(rule[strip.indexOf('≡')], '─', 'inactive icon has the light rule');
  assert.deepEqual(headerTargetAt(header, strip.indexOf('Team') + 1), {kind: 'tab', id: 'team'});
  assert.deepEqual(headerTargetAt(header, strip.indexOf('×')), {kind: 'close', id: 'team'});
  assert.deepEqual(headerTargetAt(header, strip.indexOf('≡')), {kind: 'tab', id: 'plan'});
  assert.deepEqual(headerTargetAt(header, strip.indexOf('$')), {kind: 'tab', id: 'usage'});
  assert.deepEqual(headerTargetAt(header, strip.indexOf('+')), {kind: 'add'});
  assert.deepEqual(headerTargetAt(header, strip.indexOf(TOGGLE_ICON)), {kind: 'toggle'});
  assert.deepEqual(headerTargetAt(header, 37), {kind: 'toggle'}, 'the toggle target includes the air around the icon');
  assert.equal(headerTargetAt(header, strip.indexOf('+') + 4), undefined, 'empty strip');

  // Plan active with Team and Usage open: Team becomes ◊, Plan shows full title with heavy underline.
  const planActive = activateTab(multi, 'plan');
  const planHeader = tabHeader(planActive, 38);
  const planStrip = text(planHeader.strip), planRule = text(planHeader.rule);
  assert.match(planStrip, /^ ◊ +Plan × +\$ +\+ +◨ $/);
  assert.equal(planRule[planStrip.indexOf('Plan')], '━');
  assert.equal(planRule[planStrip.indexOf('◊')], '─');

  // Hovering an inactive icon changes no width and moves nothing: the two-cell slot reserved after it shows its × and that is all.
  const hovered = tabHeader(multi, 38, {kind: 'tab', id: 'plan'});
  const hoveredStrip = text(hovered.strip);
  assert.equal(stringWidth(hoveredStrip), 38);
  assert.equal(hoveredStrip, strip.replace(/≡ {4}\$/, '≡ ×  $'), 'only the reserved slot fills');
  assert.ok(!hoveredStrip.includes('Plan'), 'an inactive tab never expands into its title');
  assert.deepEqual(headerTargetAt(hovered, hoveredStrip.indexOf('≡')), {kind: 'tab', id: 'plan'});
  assert.deepEqual(headerTargetAt(hovered, hoveredStrip.indexOf('×', hoveredStrip.indexOf('≡'))), {kind: 'close', id: 'plan'});
  assert.deepEqual(headerTargetAt(header, strip.indexOf('≡') + 2), {kind: 'tab', id: 'plan'}, 'the hidden slot clicks as the tab, never as an invisible ×');
  // Hovering the close slot keeps it shown.
  const hoveredClose = tabHeader(multi, 38, {kind: 'close', id: 'plan'});
  assert.equal(text(hoveredClose.strip), hoveredStrip);
  // The one hover look: the window colour and bold, no underline; the regions of a hovered strip equal those of a resting one except the slot.
  const lit = hovered.strip.find(item => item.text.includes('≡'))!;
  assert.equal(lit.color, palette.accent); assert.equal(lit.bold, true); assert.ok(!lit.underline);
  assert.equal(tabHeader(multi, 38, {kind: 'tab', id: 'plan'}, false, undefined, undefined, {windowColor: '#123456'}).strip.find(item => item.text.includes('≡'))!.color, '#123456', 'the window colour');
  assert.notEqual(tabHeader(multi, 38, {kind: 'toggle'}).strip.at(-1)!.color, header.strip.at(-1)!.color, 'hover recolours the toggle');

  // Active plan hint appears muted left of the toggle ONLY while Plan is closed.
  const withHint = tabHeader(normalizeTabs(['team']), 38, undefined, false, undefined, undefined, {planHint: {done: 2, total: 6}});
  const hintStrip = text(withHint.strip);
  assert.equal(stringWidth(hintStrip), 38);
  assert.match(hintStrip, /^ Team  \+ +≡ 2\/6  ◨ $/);
  assert.deepEqual(headerTargetAt(withHint, hintStrip.indexOf('2/6')), {kind: 'hint'});
  assert.equal(withHint.strip.find(seg => seg.text.includes('2/6'))!.color, palette.muted);
  const noHintWhenOpen = tabHeader(multi, 38, undefined, false, undefined, undefined, {planHint: {done: 2, total: 6}});
  assert.ok(!text(noHintWhenOpen.strip).includes('2/6'), 'no hint when the Plan tab is already open');

  // + stays visible even when all 4 tabs are open, and narrow widths stay inside bounds.
  const all = openTab(openTab(openTab(normalizeTabs(['team']), 'plan'), 'changes'), 'usage');
  for (const width of [38, 34, 30, 24, 18]) {
    const narrow = tabHeader(all, width);
    assert.equal(stringWidth(text(narrow.strip)), width, 'strip at ' + width);
    assert.ok(narrow.regions.every(region => region.x1 <= width && region.x0 >= 0), 'regions at ' + width);
    assert.ok(text(narrow.strip).trimEnd().endsWith(TOGGLE_ICON), 'toggle at ' + width);
  }
  assert.ok(text(tabHeader(all, 38).strip).includes('+'), '+ stays available when all tabs are open');
});

test('the header strip as a keyboard stop: ← → walk the open tabs without wrapping and the active tab takes the ❯ cursor in its own cell', () => {
  const state = openTab(openTab(normalizeTabs(['team']), 'plan'), 'usage');
  assert.equal(adjacentTab(state, 1), state, 'the last tab stays put: walking the strip never wraps');
  let walk = adjacentTab(state, -1);
  assert.equal(walk.active, 'plan');
  walk = adjacentTab(walk, -1);
  assert.equal(walk.active, 'team');
  assert.equal(adjacentTab(walk, -1), walk, 'the first tab stays put too');
  assert.equal(adjacentTab(adjacentTab(state, -1), 1).active, 'usage', 'and forward again');
  // The cursor replaces the active tab's leading cell: the strip keeps its width and every hit region.
  const rest = tabHeader(state, 38), lit = tabHeader(state, 38, undefined, undefined, undefined, undefined, {barFocused: true});
  assert.ok(!text(rest.strip).includes('❯'), 'no cursor at rest');
  assert.equal(text(lit.strip), text(rest.strip).replace(' Usage', '❯Usage'));
  assert.equal(stringWidth(text(lit.strip)), 38);
  assert.deepEqual(lit.regions, rest.regions, 'the hit regions are unchanged');
  const cursors = lit.strip.filter(item => item.text.includes('❯'));
  assert.equal(cursors.length, 1, 'only the active tab carries the cursor');
  assert.equal(cursors[0]!.color, palette.accent); assert.equal(cursors[0]!.bold, true);
  assert.equal(tabHeader(state, 38, undefined, undefined, undefined, undefined, {barFocused: true, windowColor: '#123456'}).strip.find(item => item.text.includes('❯'))!.color, '#123456', 'the cursor takes the window colour');
});

test('a list page stands at its top only on its first row: ↑ from there reaches the tab bar', () => {
  const changes = changesModel(fileChanges([tool('m0', 'techne', 'Edit', {file_path: '/p/a.ts', old_string: 'a', new_string: 'b'})], 's'), 30, {name: id => id});
  assert.equal(changes.headAction, undefined);
  assert.equal(listAtTop(changes, emptyListView), false, 'nothing selected: ↑ still picks a row first');
  assert.equal(listAtTop(changes, {scroll: 0, selected: 0}), true, 'the first item, unscrolled');
  assert.equal(listAtTop(changes, {scroll: 3, selected: 0}), false, 'scrolled away from the top');
  const plan = planModel({act: undefined, count: 0, name: id => id}, 36);
  assert.equal(listAtTop(plan, emptyListView), false);
  assert.equal(listAtTop(plan, {scroll: 0, selected: -1}), true, 'the actionable head title is the row above the items');
  assert.equal(listAtTop(plan, {scroll: 0, selected: 0}), false, 'an item below the head title keeps ↑ in the list');
  assert.equal(listAtTop({head: [], items: [], empty: ['none']}, emptyListView), true, 'a page with nothing to select is at its top at once');
});

test('the + menu lists every page with its icon and name, ✓ on open tabs, ❯ + accent on selection, and overlays cleanly over CJK text with no background', () => {
  const tabs = openTab(normalizeTabs(['team']), 'usage');
  const initial = initialTabMenu(tabs);
  assert.equal(initial.selected, 1, 'initial selection points to the first closed tab (Plan)');
  const box = buildTabMenu(tabs, initial, 38, 12, 10)!;
  assert.ok(box && box.framed);
  const rendered = box.rows.map(text);
  assert.equal(rendered.length, SIDEBAR_TABS.length + 2);
  assert.match(rendered[1]!, /^│   ◊ Team +✓ │$/);
  assert.match(rendered[2]!, /^│ ❯ ≡ Plan +│$/);
  assert.match(rendered[3]!, /^│   ± Changes +│$/);
  assert.match(rendered[4]!, /^│   \$ Usage +✓ │$/);
  assert.ok(box.rows.every(row => row.every(seg => seg.bg === undefined)), 'no background fill on any menu cell');
  const selectedSeg = box.rows[2]!.find(seg => seg.text.includes('Plan'))!;
  assert.equal(selectedSeg.color, palette.accent);
  assert.equal(selectedSeg.bold, true);

  // Keyboard navigation: arrows, Home, End, Enter chooses, Esc closes.
  let step = stepTabMenuKey(initial, {down: true});
  assert.equal(step.menu?.selected, 2);
  step = stepTabMenuKey(step.menu!, {enter: true});
  assert.equal(step.menu, undefined);
  assert.equal(step.choose, 'changes');
  assert.equal(stepTabMenuKey(initial, {escape: true}).menu, undefined);
  assert.equal(stepTabMenuKey(initial, {toggle: true}).menu, undefined);

  // Mouse: hover highlights row, click chooses, click outside closes, wheel moves selection.
  const hovered = stepTabMenuMouse(initial, box, {cx: box.x0 + 3, bodyY: 3, action: 'move'});
  assert.equal(hovered.menu?.hovered, 2);
  const clicked = stepTabMenuMouse(initial, box, {cx: box.x0 + 3, bodyY: 4, action: 'press'});
  assert.equal(clicked.menu, undefined);
  assert.equal(clicked.choose, 'usage');
  const outside = stepTabMenuMouse(initial, box, {cx: 0, bodyY: 0, action: 'press'});
  assert.equal(outside.menu, undefined);
  assert.equal(outside.choose, undefined);

  // Overlaying over CJK text preserves exact display width on every row.
  const width = 40;
  const cjk = Array.from({length: 8}, () => sideLine({width, accent: false}, [{text: '构思鹈鹕骑自行车动画与测试验证流程', color: palette.fg}]));
  const overlaid = overlayTabMenu(cjk, box, width, 2);
  assert.equal(overlaid.length, 8);
  for (const row of overlaid) assert.equal(stringWidth(text(row)), width, 'exact width after CJK splice');
  assert.ok(text(overlaid[2]!).includes('❯ ≡ Plan'));
});

test('Plan shows one act with its own tasks and progress, a fixed pager, Programme and an empty state', () => {
  const empty = planModel({act: undefined, count: 0, name: id => id}, 36);
  assert.match(text(empty.head[0]!), /^No plan yet +⛶$/);
  assert.equal(empty.items.length, 0);
  assert.equal(empty.headAction?.id, PLAN_PROGRAMME_ID);
  assert.equal(PLAN_EMPTY_TEXT, 'No plan yet');

  // Empty state: pressing Down selects the title (-1) and Enter opens the Programme page.
  const selHead = stepListKey(empty, emptyListView, 8, {down: true});
  assert.equal(selHead.view.selected, -1);
  assert.deepEqual(stepListKey(empty, selHead.view, 8, {enter: true}).effects, [{kind: 'open', id: PLAN_PROGRAMME_ID}]);
  assert.deepEqual(stepListMouse(empty, emptyListView, 8, {x: 35, y: 0, action: 'press'}).effects, [{kind: 'focus'}, {kind: 'open', id: PLAN_PROGRAMME_ID}]);

  // Two-act plan with running task, duration, after prerequisite, fork, workers and failed count.
  const input: {name: (id: string) => string; acts: NonNullable<Parameters<typeof planModel>[0]['act']>[]} = {
    name: id => ({logox: 'Logox', kalon: 'Kalon', techne: 'Techne', aletheia: 'Aletheia'}[id] ?? id),
    acts: [
      {index: 0, title: 'Pelican', status: 'done', progress: {done: 2, failed: 0, interrupted: 0, total: 2}, open: false, tasks: [
        {id: '1', title: 'Draw', owner: 'logox', status: 'done', depth: 0, after: [], workers: 0, forked: false},
        {id: '1.1', title: 'Sketch pelican', owner: 'kalon', status: 'accepted', depth: 1, took: 30_000, after: [], workers: 0, forked: false},
        {id: '1.2', title: 'Build rider', owner: 'techne', status: 'done', depth: 1, took: 45_000, after: [], workers: 0, forked: false},
      ]},
      {index: 1, title: 'Pelican', status: 'running', progress: {done: 1, failed: 0, interrupted: 0, total: 3}, open: true, tasks: [
        {id: '2', title: 'Animate', owner: 'logox', status: 'running', depth: 0, after: [], workers: 0, forked: false},
        {id: '2.1', title: 'Pedal loop', owner: 'techne', status: 'done', depth: 1, took: 18_000, after: [], workers: 2, forked: false},
        {id: '2.2', title: 'Review', owner: 'kalon', status: 'ready', depth: 1, after: ['Pedal loop'], workers: 0, forked: true},
        {id: '2.3', title: 'Final check', owner: 'aletheia', status: 'running', depth: 1, after: [], workers: 0, forked: false},
      ]},
    ],
  };
  const model = planModel({act: input.acts[1], count: 2, name: input.name}, 40);
  assert.match(text(model.head[0]!), /^Pelican +⛶$/);
  assert.match(text(model.head[1]!), /‹ Act 2 of 2 ›  running +━+─+ 1\/3$/);
  assert.deepEqual(model.items.map(item => item.id), ['2', '2.1', '2.2', '2.3'].map(id => PLAN_TASK_PREFIX + id));
  const allText = paintList(model, emptyListView, 42, 12, false).map(text).join('\n');
  assert.doesNotMatch(allText, /\b\d+\.\d+\b|Sketch pelican|Act 1|3\/5/);
  assert.match(allText, /Techne · ◦2/);
  assert.match(allText, /Kalon · after Pedal loop · ⑂/);
  assert.match(allText, /● Final check +running/);
  const first = planModel({act: input.acts[0], count: 2, name: input.name}, 40);
  const painted = paintList(first, {scroll: 0, selected: 0}, 42, 12, true);
  assert.ok(painted.every(line => line.every(seg => seg.bg === undefined)));
  assert.match(text(painted[1]!), /Act 1 of 2.*2\/2$/);
  assert.match(text(painted[3]!), /^❯ .*Draw/);
  assert.match(text(painted[5]!), /✓ Sketch pelican +30s$/);
  assert.equal(painted[3]![0]!.color, palette.accent);
  assert.deepEqual(stepListKey(first, emptyListView, 7, {left: true}).effects, []);
  const next = stepListKey(first, {scroll: 2, selected: 2}, 7, {right: true});
  assert.deepEqual(next.view, emptyListView);
  assert.deepEqual(next.effects, [{kind: 'page', index: 1}]);
  const click = (x: number) => stepListMouse(model, emptyListView, 8, {x, y: 1, action: 'press'}).effects;
  assert.deepEqual(click(2), [{kind: 'focus'}, {kind: 'page', index: 0}]);
  assert.deepEqual(click(4), [{kind: 'focus'}, {kind: 'open', id: PLAN_ACT_PREFIX + '1'}]);
  assert.deepEqual(click(text(model.head[1]!).indexOf('›')), [{kind: 'focus'}]);
  assert.deepEqual(stepListKey(model, emptyListView, 7, {right: true}).effects, []);
  assert.equal(planModel({act: input.acts.at(-1), count: 2, name: input.name}, 40).pager?.index, 1);
  const single = planModel({act: input.acts[0], count: 1, name: input.name}, 32);
  assert.doesNotMatch(text(single.head[1]!), /‹|›|of 1/);
});

// ---------------------------------------------------------------------------------------------------------------------------------- pure: Changes and Usage pages
const tool = (id: string, ownerId: string, name: string, args: {file_path: string; old_string?: string; new_string?: string; content?: string}, state: 'completed' | 'failed' = 'completed', time = 1): Message => ({id, sessionId: 's', ownerId, role: 'assistant', kind: 'tool',
  text: name + '\n' + JSON.stringify(args), time, step: {title: name, state, elapsedMs: 5,
    facts: state === 'failed' ? undefined : {file: name === 'Write' ? recordWrite(args.file_path, args.content!, null)
      : recordEdit(args.file_path, args.old_string!, [{start: 0, end: args.old_string!.length}], args.new_string!)}, call: {id, name, arguments: JSON.stringify(args)}}} as Message);

test('Changes lists the files the session edited with added and removed lines, newest first; failed calls and other sessions do not count', () => {
  const messages = [
    tool('a', 'techne', 'Edit', {file_path: '/p/src/a.ts', old_string: 'one\ntwo\n', new_string: 'one\nTWO\nthree\n'}, 'completed', 1),
    tool('b', 'kalon', 'Edit', {file_path: '/p/src/b.ts', old_string: 'x\n', new_string: 'y\n'}, 'completed', 5),
    tool('c', 'techne', 'Edit', {file_path: '/p/src/a.ts', old_string: 'three\n', new_string: ''}, 'completed', 9),
    tool('d', 'techne', 'Edit', {file_path: '/p/src/zzz.ts', old_string: 'x', new_string: 'y'}, 'failed', 10),
    tool('e', 'techne', 'Write', {file_path: '/p/src/new.ts', content: 'l1\nl2\nl3\n'}, 'completed', 3),
    {...tool('f', 'techne', 'Edit', {file_path: '/other/x.ts', old_string: 'a', new_string: 'b'}), sessionId: 'other'} as Message,
  ];
  const changes = fileChanges(messages, 's');
  assert.deepEqual(changes.map(change => change.path), ['/p/src/a.ts', '/p/src/b.ts', '/p/src/new.ts']);
  const a = changes[0]!;
  assert.deepEqual([a.added, a.removed, a.edits.length], [2, 2, 2]);
  assert.equal(changes[2]!.added, 3, 'a new file counts every line as added');
  const model = changesModel(changes, 32, {name: id => id});
  assert.equal(text(model.head[0]!), '3 files · +6 −3');
  assert.match(text(model.items[0]!.lines[0]), /^● a\.ts +\+2 −2$/);
  assert.match(text(model.items[0]!.lines[1]), /^ {2}\/p\/src · 2 edits · techne$/);
  const detail = changeDetail(a, id => id);
  assert.match(detail, /^2 edits · \+2 −2/);
  assert.match(detail, /### 1\. Edit by techne · \+2 −1\n\n```diff\n@@ [^\n]*\n-two\n\+TWO\n\+three/);
  assert.equal(text(changesModel([], 32, {name: id => id}).head[0]!), 'No files changed yet');
});

test('Usage lists the actors by tokens with cost, and compact numbers read well', () => {
  assert.deepEqual([0, 999, 1000, 1234, 15800, 1_200_000].map(compact), ['0', '999', '1k', '1.2k', '16k', '1.2M']);
  const model = usageModel([
    {id: 'techne', name: 'Techne', symbol: '⬡', input: 20000, output: 14000, cached: 8000, model: 'mock/m', cost: {amount: 0.41, currency: 'USD', partial: false}},
    {id: 'logox', name: 'Logox', symbol: '◈', input: 1000, output: 500, cached: 0, cost: {amount: 0.05, currency: 'USD', partial: true}},
    {id: 'idle', name: 'Idle', symbol: '◇', input: 0, output: 0, cached: 0},
  ], 48);
  assert.equal(model.items.length, 2, 'actors without usage are left out');
  assert.equal(model.items[0]!.id, 'techne', 'the biggest first');
  assert.equal(text(model.head[0]!), '36k tokens · ~USD 0.4600', 'the total is the sum, partial when one price is');
  assert.match(text(model.items[0]!.lines[0]), /^⬡ Techne +34k tok {2}USD 0\.4100$/);
  assert.match(text(model.items[0]!.lines[1]), /in 20k · out 14k · cached 8k · mock\/m/);
  assert.match(text(model.items[1]!.lines[0]), /~USD 0\.0500/, 'a partial price is marked');
});

test('Usage takes the own window figures of each actor, never the session totals every status also carries', () => {
  const session = {input: 900_000, output: 300_000, cached: 9_000_000};
  const own: Record<string, {input: number; output: number; cached: number; cost: number}> = {
    logox: {input: 100_000, output: 20_000, cached: 1_000_000, cost: 0.1}, techne: {input: 500_000, output: 200_000, cached: 6_000_000, cost: 0.6},
  };
  const getStatus = (id: string) => ({ownerId: id, name: id, model: {provider: 'mock', model: 'm'}, effort: 'Unsupported', permission: 'default', state: 'Ready',
    tokens: session.input + session.output, cost: 0.95, costCurrency: 'USD',
    usage: {window: own[id] ?? {input: 0, output: 0, cached: 0}, session},
    ...(own[id] ? {windowCost: {amount: own[id]!.cost, currency: 'USD'}} : {})}) as never;
  const entries = usageEntries(getStatus, {logox: {symbol: '◈', name: 'Logox', color: '#fff'}, techne: {symbol: '⬡', name: 'Techne', color: '#fff'}, kalon: {symbol: '✧', name: 'Kalon', color: '#fff'}} as never);
  assert.deepEqual(entries.map(entry => [entry.id, entry.input, entry.output, entry.cost?.amount]), [['logox', 100_000, 20_000, 0.1], ['techne', 500_000, 200_000, 0.6]],
    'per-actor figures; an actor with no usage of its own is left out');
});

test('list pages scroll by wheel and keys, hover marks an item, a click opens it and Enter opens the selected one', () => {
  const changes = Array.from({length: 8}, (_, i) => tool('m' + i, 'techne', 'Edit', {file_path: `/p/f${i}.ts`, old_string: 'a', new_string: 'b'}, 'completed', i + 1));
  const model = changesModel(fileChanges(changes, 's'), 30, {name: id => id});
  const height = 8, body = height - model.head.length;
  assert.equal(body, 6);
  const painted = paintList(model, emptyListView, 30, height, true);
  assert.equal(painted.length, height);
  assert.match(text(painted[2]!), /f7\.ts/, 'newest first');
  let step = stepListMouse(model, emptyListView, height, {x: 3, y: 4, action: 'wheel_down'});
  assert.equal(step.view.scroll, 3, 'the wheel scrolls three rows');
  assert.equal(stepListMouse(model, step.view, height, {x: 3, y: 4, action: 'wheel_up'}).view.scroll, 0);
  step = stepListMouse(model, step.view, height, {x: 3, y: 2, action: 'move'});
  assert.equal(step.view.hovered, 1, 'hover finds the item under the pointer');
  const clicked = stepListMouse(model, step.view, height, {x: 3, y: 2, action: 'press'});
  assert.deepEqual(clicked.effects, [{kind: 'focus'}, {kind: 'open', id: '/p/f6.ts'}]);
  assert.deepEqual(stepListMouse(model, emptyListView, height, {x: 3, y: 0, action: 'press'}).effects, [{kind: 'focus'}], 'a click on the head only focuses');
  let key = stepListKey(model, emptyListView, height, {down: true});
  assert.equal(key.view.selected, 0);
  for (let i = 0; i < 7; i++) key = stepListKey(model, key.view, height, {down: true});
  assert.equal(key.view.selected, 7);
  assert.ok(key.view.scroll > 0, 'the selection scrolls into view');
  assert.deepEqual(stepListKey(model, key.view, height, {enter: true}).effects, [{kind: 'open', id: '/p/f0.ts'}]);
  assert.deepEqual(stepListKey(model, key.view, height, {escape: true}).effects, [{kind: 'blur'}]);
  assert.equal(stepListKey(model, emptyListView, height, {enter: true}).consumed, false, 'Enter with nothing selected does nothing');
  assert.match(text(paintList(model, key.view, 30, height, true).find(line => text(line).startsWith('❯'))!), /^❯ ● f0\.ts/);
});

test('hover fades ease over 150 ms and are instant without motion: header tabs, close, +, toggle and stage cards', () => {
  const fades = new FadeSet();
  assert.equal(fades.step(['tab:changes'], 1000, true), true);
  assert.equal(fades.level('tab:changes'), 0, 'starts at rest');
  fades.step(['tab:changes'], 1075, true);
  const half = fades.level('tab:changes');
  assert.ok(half > 0.3 && half < 1, 'eased in between: ' + half);
  assert.equal(fades.step(['tab:changes'], 1200, true), false);
  assert.equal(fades.level('tab:changes'), 1);
  fades.step([], 1300, true); fades.step([], 1375, true);
  const back = fades.level('tab:changes');
  assert.ok(back < 1 && back > 0, 'fades out again');
  fades.step([], 1500, true);
  assert.equal(fades.level('tab:changes'), 0);
  assert.equal(fades.signature(), '', 'a settled control is forgotten');
  const jump = new FadeSet();
  assert.equal(jump.step(['toggle'], 1000, false), false);
  assert.equal(jump.level('toggle'), 1, 'no motion: at once');
  // The header colours follow the level.
  const state = openTab(normalizeTabs(['team']), 'changes');
  // Tabs and their × are frequent controls: instant, whatever level the fade set holds.
  const tab = (hover: Parameters<typeof tabHeader>[2], level: number) => tabHeader(state, 34, hover, false, () => level).strip.find(item => item.text.includes(tabIcon('team')))!;
  assert.equal(tab(undefined, 0.5).color, palette.muted); assert.equal(tab({kind: 'tab', id: 'team'}, 0.5).color, palette.accent);
  const toggle = (level: number) => tabHeader(state, 34, undefined, false, key => key === 'toggle' ? level : 0).strip.at(-1)!.color;
  assert.notEqual(toggle(0), toggle(0.5)); assert.notEqual(toggle(0.5), toggle(1));
  const close = (hover: Parameters<typeof tabHeader>[2]) => tabHeader(state, 34, hover, false, () => 0.5).strip.find(item => item.text.includes('×'))!.color;
  assert.notEqual(close(undefined), close({kind: 'close', id: 'changes'}), 'the × takes the hover look at once');
});

// ---------------------------------------------------------------------------------------------------------------------------------- rendered sidebar
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-tabs-ui-')));
  const cwd = join(root, 'project'), home = join(root, 'home');
  await mkdir(cwd, {recursive: true}); await mkdir(join(home, '.logox'), {recursive: true});
  await useClassicStyle(home);
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, home, root);
  const provider: Provider = {async respond() {return {message: {role: 'assistant', text: 'Understood.'}, stop: 'complete'};}};
  const apps: Application[] = [];
  return {root,
    async open(sessionId = 'tabs-ui'): Promise<Application> {
      const app = await createApplication({cwd, config, provider, sessionId, resourceOptions: {home, boundary: root}, env: {}, authPath: join(root, 'auth.json')});
      apps.push(app); return app;
    },
    async close() {for (const app of apps) await app.close().catch(() => {}); await rm(root, {recursive: true, force: true, maxRetries: 50, retryDelay: 50});}};
}
interface Rig {app: Application; input: TerminalInput; output: TerminalScreen; instance: ReturnType<typeof render>; send(value: string): Promise<void>; screen(): string;
  find(needle: string, from?: number): {x: number; y: number}; mouse(kind: 'press' | 'move' | 'wheel_down' | 'wheel_up', x: number, y: number): Promise<void>; click(x: number, y: number): Promise<void>; sidebarX: number; columns: number}
async function mount(app: Application, columns: number, rows: number, extra: Record<string, unknown> = {}): Promise<Rig> {
  const input = new TerminalInput(), output = new TerminalScreen();
  output.columns = columns; output.rows = rows;
  app.store.message(app.sessionId, 'logox', 'assistant', 'Ready when you are.');
  let instance!: ReturnType<typeof render>;
  await act(async () => {instance = render(<App projectRoot={process.cwd()} stage sessionId={app.sessionId} store={app.store} plans={app.plans} surfaces={app.surfaces} onSubmit={app.submit}
    onCancel={() => {}} onClose={async () => {}} {...extra}/>,
  {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const send = async (value: string) => {await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 10);}); await instance.waitUntilRenderFlush(); await delay(25);};
  const screen = () => output.lines.join('\n');
  const find = (needle: string, from = 0) => {
    for (let y = 0; y < output.lines.length; y++) {const x = output.lines[y]!.indexOf(needle, from); if (x >= 0) return {x, y};}
    assert.fail(needle + ' is not on screen:\n' + screen());
  };
  const mouse = async (kind: 'press' | 'move' | 'wheel_down' | 'wheel_up', x: number, y: number) =>
    send(kind === 'press' ? `\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m` : kind === 'move' ? `\x1b[<35;${x + 1};${y + 1}M` : `\x1b[<${kind === 'wheel_up' ? 64 : 65};${x + 1};${y + 1}M`);
  const size = Math.max(36, Math.min(56, Math.floor((columns - 1) * 0.34)));
  return {app, input, output, instance, send, screen, find, mouse, click: (x, y) => mouse('press', x, y), sidebarX: columns - 1 - size, columns};
}
async function unmount(rig: Rig) {try {await act(async () => rig.instance.unmount());} catch {} rig.input.destroy(); rig.output.destroy();}
const submit = (rig: Rig, line: string) => act(async () => {await rig.app.submit(line);});
const stripOf = (rig: Rig) => rig.output.lines[0]!.slice(rig.sidebarX);
const teamUp = (screen: string) => /No team activity yet/.test(screen);

test('the toggle icon opens and closes the sidebar by mouse, Ctrl+B does too, and the closed sidebar keeps its icon in the top-right gutter, in cells of its own', {timeout: 60000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const app = await f.open();
    rig = await mount(app, 120, 34);
    await waitFor(() => rig.screen(), screen => screen.includes('Ready when you are.'), {label: 'mounted'});
    const gutterY = 0, gutterIcon = () => rig.output.lines[gutterY]![rig.columns - 2];
    await waitFor(() => gutterIcon(), glyph => glyph === TOGGLE_ICON, {label: 'the toggle icon in the top-right gutter'});
    assert.equal(rig.output.lines[0]![rig.columns - 3], ' ', 'the timeline ends before the gutter');
    assert.ok(!teamUp(rig.screen()));
    // A hover over the corner is harmless and a click opens the sidebar on its first tab.
    await rig.mouse('move', rig.columns - 2, gutterY);
    await rig.click(rig.columns - 2, gutterY);
    await waitFor(() => rig.screen(), teamUp, {label: 'opened by the gutter icon'});
    assert.match(stripOf(rig), /Team/);
    assert.ok(rig.output.lines[0]!.lastIndexOf(TOGGLE_ICON) >= rig.sidebarX, 'the header bar carries the icon while the sidebar is open');
    // The header's toggle closes it again.
    const icon = rig.output.lines[0]!.lastIndexOf(TOGGLE_ICON);
    assert.ok(icon >= rig.sidebarX, 'the toggle sits at the right end of the header bar');
    await rig.click(icon, 0);
    await waitFor(() => rig.screen(), screen => !teamUp(screen), {label: 'closed by the header toggle'});
    await waitFor(() => gutterIcon(), glyph => glyph === TOGGLE_ICON, {label: 'the gutter icon is back'});
    // Ctrl+B shows it with the keyboard in it, and again hides it.
    await rig.send('\x02');
    await waitFor(() => rig.screen(), teamUp, {label: 'Ctrl+B opens'});
    await rig.send('\x02');
    await waitFor(() => rig.screen(), screen => !teamUp(screen), {label: 'Ctrl+B hides'});
  } finally {if (rig) await unmount(rig); await f.close();}
});

test('tabs: /sidebar opens Changes and Usage, icons represent inactive tabs (a hover fills the reserved × slot), + opens the tab menu, wheel cycles, × closes, and /team shows Team', {timeout: 60000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const app = await f.open();
    const sample = (ownerId: string) => ({ownerId, name: ownerId === 'logox' ? 'Logox' : ownerId, state: 'ready', model: {provider: 'mock', model: 'm'},
      usage: {window: ownerId === 'logox' ? {input: 1200, output: 300, cached: 0} : {input: 0, output: 0, cached: 0}, session: {input: 1200, output: 300, cached: 0}}, cost: 0.02, costCurrency: 'USD', windowCost: {amount: 0.02, currency: 'USD'}});
    rig = await mount(app, 120, 34, {getStatus: sample});
    await waitFor(() => rig.screen(), screen => screen.includes('Ready when you are.'), {label: 'mounted'});
    await submit(rig, '/team');
    await waitFor(() => rig.screen(), teamUp, {label: '/team opens the Team tab'});
    assert.match(stripOf(rig), /^│  Team +\+/, 'one tab, no close mark, a + to open the menu');
    await submit(rig, '/sidebar changes');
    await waitFor(() => rig.screen(), screen => /No files changed yet/.test(screen), {label: 'the Changes tab'});
    assert.match(stripOf(rig), /◊ +Changes ×/, 'inactive Team shows its icon, active Changes shows its full title');
    // Hover over the inactive Team icon fills its reserved × slot; nothing shifts.
    const teamIconX = stripOf(rig).indexOf('◊');
    await rig.mouse('move', rig.sidebarX + teamIconX, 0);
    await waitFor(() => stripOf(rig), text => /◊ × +Changes ×/.test(text), {label: 'hover over inactive icon shows its × in the reserved slot'});
    await rig.mouse('move', rig.sidebarX + 20, 4);
    await waitFor(() => stripOf(rig), text => !/◊ ×/.test(text), {label: 'leaving the strip hides the × again'});
    await submit(rig, '/sidebar usage');
    await waitFor(() => rig.screen(), screen => /1\.5k tok/.test(screen) && /USD 0\.0200/.test(screen), {label: 'the Usage tab shows the Director'});
    assert.match(stripOf(rig), /◊ +± +Usage ×/);
    // The persisted tab set follows.
    await waitFor(() => rig.app.surfaces.sidebarTabsStore!.get(), saved => saved.active === 'usage' && saved.open?.join() === 'team,changes,usage', {label: 'remembered'});
    // A click on an inactive tab icon switches to it.
    await rig.click(rig.sidebarX + stripOf(rig).indexOf('◊'), 0);
    await waitFor(() => rig.screen(), teamUp, {label: 'clicked Team icon'});
    assert.match(stripOf(rig), /Team × +± +\$/);
    // The wheel over the strip cycles: down goes right.
    await rig.mouse('wheel_down', rig.sidebarX + 20, 0);
    await waitFor(() => rig.screen(), screen => /No files changed yet/.test(screen), {label: 'wheel to Changes'});
    await rig.mouse('wheel_up', rig.sidebarX + 20, 0);
    await waitFor(() => rig.screen(), teamUp, {label: 'wheel back to Team'});
    // Hovering ± reveals × on Changes, clicking × closes Changes.
    await rig.mouse('move', rig.sidebarX + stripOf(rig).indexOf('±'), 0);
    await waitFor(() => stripOf(rig), text => /± ×/.test(text), {label: 'hover Changes icon'});
    const closeChanges = stripOf(rig).indexOf('×', stripOf(rig).indexOf('±'));
    await rig.click(rig.sidebarX + closeChanges, 0);
    await waitFor(() => stripOf(rig), text => !text.includes('±') && !text.includes('Changes'), {label: 'Changes closed'});
    await waitFor(() => rig.app.surfaces.sidebarTabsStore!.get(), saved => saved.open?.join() === 'team,usage', {label: 'the close is remembered'});
    // Clicking + opens the tab menu listing every page with ✓ on open ones; Esc closes it.
    const plus = stripOf(rig).indexOf('+');
    await rig.click(rig.sidebarX + plus, 0);
    await waitFor(() => rig.screen(), screen => /◊ Team\s+✓/.test(screen) && /≡ Plan/.test(screen) && /± Changes/.test(screen) && /\$ Usage\s+✓/.test(screen), {label: '+ opened menu'});
    await rig.send('\x1b');
    await waitFor(() => rig.screen(), screen => !/± Changes/.test(screen), {label: 'Esc closed menu'});
    // Pressing + while the sidebar has focus opens the menu; arrows + Enter opens Changes.
    await rig.send('+');
    await waitFor(() => rig.screen(), screen => /❯ ≡ Plan/.test(screen), {label: '+ key opened menu on first closed tab'});
    await rig.send('\x1b[B'); // Down -> Changes
    await waitFor(() => rig.screen(), screen => /❯ ± Changes/.test(screen), {label: 'Down moved selection to Changes'});
    await rig.send('\r');
    await waitFor(() => rig.screen(), screen => /No files changed yet/.test(screen), {label: 'Enter opened Changes'});
    // Click outside closes the + menu without activating anything behind it.
    await rig.send('+');
    await waitFor(() => rig.screen(), screen => /≡ Plan/.test(screen), {label: 'menu opened again'});
    await rig.click(rig.sidebarX + 2, 12);
    await waitFor(() => rig.screen(), screen => !/≡ Plan/.test(screen), {label: 'click outside closed menu'});
    // Choosing an already-open tab from the + menu switches to it without duplicating it.
    await rig.send('+');
    await waitFor(() => rig.screen(), screen => /◊ Team\s+✓/.test(screen), {label: 'menu open for switch'});
    const teamRow = rig.find('◊ Team', rig.sidebarX);
    await rig.click(teamRow.x + 1, teamRow.y);
    await waitFor(() => rig.screen(), teamUp, {label: 'clicking open Team in + menu switched to Team'});
    assert.deepEqual(rig.app.surfaces.sidebarTabsStore!.get().open, ['team', 'usage', 'changes']);
    // Keyboard: digits pick tabs, w closes the shown one, last tab cannot close.
    await rig.send('2');
    await waitFor(() => rig.screen(), screen => /1\.5k tok/.test(screen), {label: 'digit 2 -> Usage'});
    await rig.send('w');
    await waitFor(() => rig.screen(), screen => /No files changed yet/.test(screen), {label: 'w closed Usage'});
    await rig.send('w');
    await waitFor(() => rig.screen(), teamUp, {label: 'w closed Changes'});
    await rig.send('w');
    assert.ok(teamUp(rig.screen()), 'the last open tab cannot be closed');
    assert.ok(!stripOf(rig).includes('×'), 'no close mark on the last tab');
    // /team on another tab shows Team; on Team it hides.
    await submit(rig, '/sidebar usage');
    await waitFor(() => rig.screen(), screen => /tok/.test(screen) && !teamUp(screen), {label: 'on Usage'});
    await submit(rig, '/team');
    await waitFor(() => rig.screen(), teamUp, {label: '/team focuses the Team tab instead of hiding'});
    await submit(rig, '/team');
    await waitFor(() => rig.screen(), screen => !teamUp(screen), {label: 'a second /team hides'});
    // /sidebar alone toggles the visibility on whatever tab was last shown.
    await submit(rig, '/sidebar');
    await waitFor(() => rig.screen(), teamUp, {label: '/sidebar shows the last tab'});
    await submit(rig, '/sidebar hide');
    await waitFor(() => rig.screen(), screen => !teamUp(screen), {label: '/sidebar hide'});
  } finally {if (rig) await unmount(rig); await f.close();}
});

test('the tab bar is a focus stop: ↑ on the content\'s first row reaches it, ← → change tabs only there and never wrap, ↓ returns to the content, and no arrow leaks into the blurred composer', {timeout: 60000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const app = await f.open();
    const actors = [{id: 'logox', symbol: '◈', name: 'Logox', title: 'Director', color: '#e08a3c'}, {id: 'techne', symbol: '⬡', name: 'Techne', title: 'Builder', color: '#3ca0e0'}];
    const sample = (ownerId: string) => ({ownerId, name: ownerId === 'logox' ? 'Logox' : 'Techne', state: 'ready', model: {provider: 'mock', model: 'm'},
      usage: {window: {input: ownerId === 'logox' ? 900 : 1200, output: ownerId === 'logox' ? 100 : 300, cached: 0}, session: {input: 2100, output: 400, cached: 0}},
      cost: 0.03, costCurrency: 'USD', windowCost: {amount: ownerId === 'logox' ? 0.01 : 0.02, currency: 'USD'}});
    rig = await mount(app, 120, 34, {getActors: () => actors, getStatus: sample});
    await waitFor(() => rig.screen(), screen => screen.includes('Ready when you are.'), {label: 'mounted'});
    // A draft the composer is editing: nothing the sidebar does with the arrows may touch it.
    await rig.send('hi');
    await submit(rig, '/sidebar changes');
    await submit(rig, '/sidebar usage');
    await waitFor(() => rig.screen(), screen => /2\.5k tokens/.test(screen), {label: 'Usage lists both actors'});
    assert.match(stripOf(rig), /◊ +± +Usage ×/, 'three tabs open in order, Usage shown');
    // Ctrl+B gives the sidebar the keyboard. A page without a pager has no use for ← →, but they are the sidebar's: the hidden draft stays untouched.
    await rig.send('\x02');
    await rig.send('\x1b[D'); await rig.send('\x1b[D'); await rig.send('\x1b[D');
    await rig.send('\x1b'); // Esc still leaves the sidebar for the composer
    await rig.send('X');
    assert.match(rig.screen(), /❯ hiX/, 'the arrows did not edit the blurred draft');
    // ↑ walks the content first: nothing selected picks the last Usage item, then the first, and only then the tab bar.
    await rig.send('\x02');
    await rig.send('\x1b[A');
    await rig.send('\x1b[A');
    assert.ok(!stripOf(rig).includes('❯'), 'the bar has no cursor yet: ↑ still moved inside the list');
    await rig.send('\x1b[A');
    await waitFor(() => stripOf(rig), line => line.includes('❯Usage'), {label: '↑ from the first item reached the bar'});
    // ← → change tabs only on the bar, and never wrap: Usage is the last tab, Team the first.
    await rig.send('\x1b[C');
    assert.ok(stripOf(rig).includes('❯Usage') && /2\.5k tokens/.test(rig.screen()), '→ at the last tab stays put, the strip never wraps');
    await rig.send('\x1b[D');
    await waitFor(() => stripOf(rig), line => line.includes('❯Changes'), {label: '← to Changes, the bar keeps the keyboard'});
    await waitFor(() => rig.screen(), screen => /No files changed yet/.test(screen), {label: 'the Changes page'});
    await rig.send('\x1b[D');
    await waitFor(() => stripOf(rig), line => line.includes('❯Team'), {label: '← to Team'});
    await waitFor(() => rig.screen(), teamUp, {label: 'the Team page'});
    await rig.send('\x1b[D'); await rig.send('\x1b[D');
    assert.ok(stripOf(rig).includes('❯Team') && teamUp(rig.screen()), '← at the first tab stays put: the bar never wraps');
    // Single keys keep their meaning on the bar: a digit picks the Nth open tab and the bar stays.
    await rig.send('2');
    await waitFor(() => stripOf(rig), line => line.includes('❯Changes'), {label: 'digit 2 still picks the second tab'});
    await rig.send('1');
    await waitFor(() => stripOf(rig), line => line.includes('❯Team'), {label: 'digit 1 back to Team'});
    // ↓ returns to the content: the cursor leaves the strip and ← → are the content's again.
    await rig.send('\x1b[B');
    await waitFor(() => stripOf(rig), line => !line.includes('❯'), {label: '↓ returned to the content'});
    await rig.send('\x1b[C'); await rig.send('\x1b[D');
    assert.match(stripOf(rig), /Team/, '← → in the content never change the tab');
    assert.ok(!stripOf(rig).includes('❯'), 'the bar keeps no cursor while the content has the keyboard');
    // ↑ from the top of the content reaches the bar again, and Esc still leaves the sidebar without touching the draft.
    await rig.send('\x1b[A');
    await waitFor(() => stripOf(rig), line => line.includes('❯Team'), {label: '↑ from the content top reached the bar'});
    await rig.send('\x1b');
    await waitFor(() => stripOf(rig), line => !line.includes('❯'), {label: 'Esc left the bar and the sidebar'});
    await rig.send('Y');
    assert.match(rig.screen(), /❯ hiXY/, 'the draft is still at the cursor it had');
    // While the composer edits, the arrows belong to the draft: the sidebar never steals them.
    await rig.send('\x1b[D'); await rig.send('\x1b[D');
    await rig.send('W');
    assert.match(rig.screen(), /❯ hiWXY/, 'the arrows edited the composer');
    assert.match(stripOf(rig), /Team/, 'the sidebar tab did not change while the composer had the keyboard');
  } finally {if (rig) await unmount(rig); await f.close();}
});

test('the open tabs and the active tab are remembered across runs, and the Usage page opens an actor window by click', {timeout: 60000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const first = await f.open('one');
    first.surfaces.sidebarTabsStore!.set({open: ['team', 'plan', 'usage'], active: 'usage'});
    const file = join(f.root, 'home', '.logox', 'ui-preferences.json');
    await waitFor(() => readFile(file, 'utf8').catch(() => '{}'), raw => raw.includes('"sidebarActive": "usage"') || raw.includes('"sidebarActive":"usage"'), {label: 'saved to ui-preferences.json'});
    const second = await f.open('two');
    const sample = (ownerId: string) => ({ownerId, name: ownerId, state: 'ready', usage: {window: ownerId === 'logox' ? {input: 900, output: 100, cached: 0} : {input: 0, output: 0, cached: 0}, session: {input: 900, output: 100, cached: 0}}});
    const windows: string[] = [];
    second.surfaces.subscribeWindow(id => windows.push(id));
    rig = await mount(second, 120, 34, {getStatus: sample});
    await waitFor(() => rig.screen(), screen => screen.includes('Ready when you are.'), {label: 'mounted'});
    await submit(rig, '/sidebar show');
    await waitFor(() => rig.screen(), screen => /1k tok/.test(screen), {label: 'the second run starts on the remembered Usage tab'});
    assert.match(stripOf(rig), /◊ +≡ +Usage ×/);
    const row = rig.find('in 900', rig.sidebarX); // the Director's item (its second line); the head line reads '1k tokens' too
    await rig.mouse('move', row.x, row.y);
    await rig.click(row.x, row.y);
    await waitFor(() => windows, list => list.includes('logox'), {label: 'a click on the Director opens its window'});
  } finally {if (rig) await unmount(rig); await f.close();}
});

test('/sidebar validates its arguments, is in the command catalog and the help, and the narrow overlay has the header bar too', {timeout: 60000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const app = await f.open();
    await assert.rejects(app.submit('/sidebar bogus'), (error: Error) => error.message === SIDEBAR_USAGE);
    await assert.rejects(app.submit('/sidebar team sideways'), (error: Error) => error.message === SIDEBAR_USAGE);
    await assert.rejects(app.submit('/sidebar plan'), /needs the terminal UI/);
    assert.ok(commandCatalog.some(command => command.name === 'sidebar'));
    assert.match(commandHelp(), /\/sidebar \[team\|plan\|changes\|usage\] \[show\|hide\|toggle\]: Sidebar tabs/);
    const modes: [string, string | undefined][] = [];
    const stop = app.surfaces.subscribeSidebar((mode, tab) => modes.push([mode, tab]));
    await app.submit('/sidebar'); await app.submit('/sidebar plan'); await app.submit('/sidebar usage'); await app.submit('/sidebar hide'); await app.submit('/sidebar changes hide'); await app.submit('/team show');
    assert.deepEqual(modes, [['toggle', undefined], ['toggle', 'plan'], ['toggle', 'usage'], ['hide', undefined], ['hide', 'changes'], ['show', 'team']]);
    stop();
    rig = await mount(app, 100, 30);
    await waitFor(() => rig.screen(), screen => screen.includes('Ready when you are.'), {label: 'mounted'});
    await rig.mouse('move', 98, 0);
    await rig.click(98, 0);
    await waitFor(() => rig.screen(), screen => /No team activity yet/.test(screen) && rig.output.lines[0]!.includes(TOGGLE_ICON), {label: 'the gutter icon opens the overlay with its header bar'});
    const icon = rig.output.lines[0]!.lastIndexOf(TOGGLE_ICON);
    await rig.click(icon, 0);
    await waitFor(() => rig.screen(), screen => !/No team activity yet/.test(screen), {label: 'the overlay closes by its toggle'});
  } finally {if (rig) await unmount(rig); await f.close();}
});

test('Plan recovers an earlier root’s three goals, not eighteen worker steps; expand, inspect and return', {timeout: 40000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const app = await f.open(), root = 'growth', now = Date.now();
    app.store.activities.create({sessionId: app.sessionId, stage: '', detail: '', activityId: root, ownerId: 'logox', kind: 'director', title: 'Research',
      status: 'completed', stopReason: 'completed', rootActivityId: root, inputKind: 'human', startedAt: now - 1000, finishedAt: now + 1000});
    const goals = ['Check evidence', 'Compare handoffs', 'Publish findings'];
    assert.ok((await app.plans.apply([{op: 'create', title: 'Team Growth 01', nodes: goals.map(title => ({title}))}], 'logox', {root})).ok);
    for (const id of ['1', '2', '3']) assert.ok((await app.plans.apply([{op: 'accept', id, evidence: ['Reviewed']}], 'logox')).ok);
    assert.ok((await app.plans.apply([{op: 'close'}], 'logox')).ok);
    let n = 0;
    for (const size of [12, 4, 2]) {
      const jobs = Array.from({length: size}, () => ({id: 'L' + ++n, title: 'Sample ' + n, state: 'done', elapsedMs: 100, calls: [], route: 'read',
        model: 'mock/reader', stopReason: 'completed', summary: 'Read sample ' + n}));
      app.store.message(app.sessionId, 'logox', 'assistant', '', {activityId: root, kind: 'tool',
        step: {title: 'Automa', state: 'completed', elapsedMs: 0, swarm: {name: 'experiment', jobs}}} as never);
    }
    assert.ok((await app.plans.apply([{op: 'create', title: 'Other plan', nodes: [{title: 'Different first node'}]}], 'logox', {root: 'another'})).ok);
    rig = await mount(app, 120, 36);
    await waitFor(() => rig.screen(), screen => screen.includes('Ready when you are.'), {label: 'mounted'});
    await submit(rig, '/sidebar plan');
    const side = () => rig.output.lines.map(line => line.slice(rig.sidebarX)).join('\n');
    await waitFor(side, s => s.includes('Act 1'), {label: 'act selected'});
    assert.match(side(), /Team Growth 01/);
    assert.match(side(), /3\/3/);
    for (const goal of goals) assert.ok(side().includes(goal));
    assert.doesNotMatch(side(), /18\/18|Sample 1|Different first node/);
    const node = rig.find('Compare handoffs', rig.sidebarX);
    await rig.click(node.x, node.y);
    await waitFor(() => app.surfaces.getSnapshot(), s => s?.kind === 'page' && s.title === 'Plan node · Compare handoffs');
    await rig.send('\x1b');
    await waitFor(() => app.surfaces.getSnapshot(), s => s === null);
    const group = rig.find('18 workers', rig.sidebarX);
    await rig.click(group.x, group.y);
    await waitFor(side, s => s.includes('Sample 1'));
    await rig.send('\r');
    await waitFor(side, s => !s.includes('Sample 1'));
    await rig.send('\r');
    await waitFor(side, s => s.includes('Sample 1'));
    await rig.send('\x1b[F');
    await waitFor(side, s => s.includes('Sample 18'));
    await rig.send('\r');
    await waitFor(() => app.surfaces.getSnapshot(), s => s?.kind === 'page' && s.tabs.some(t => t.lines.join(' ').includes('Read sample 18')));
    await rig.send('\x1b');
    await waitFor(side, s => s.includes('Sample 18'));
  } finally {if (rig) await unmount(rig); await f.close();}
});

test('Plan hint opens a single act; mouse and keyboard page without leaving Plan, detail and Programme remain accessible', {timeout: 60000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const app = await f.open();
    rig = await mount(app, 120, 36);
    await waitFor(() => rig.screen(), screen => screen.includes('Ready when you are.'), {label: 'mounted'});
    // With no plan, /sidebar plan shows the empty state and no hint on Team.
    await submit(rig, '/sidebar plan');
    await waitFor(() => rig.screen(), screen => /No plan yet/.test(screen), {label: 'empty Plan tab'});
    // Close Plan back to Team-only before creating an active plan.
    await rig.click(rig.sidebarX + stripOf(rig).indexOf('×'), 0);
    await waitFor(() => rig.screen(), teamUp, {label: 'back to Team only'});
    assert.ok(!stripOf(rig).includes('≡'), 'no hint without an active plan');

    // Seed two natural rounds (two acts) with an active plan linking tasks to both acts.
    const now = Date.now(), base = {sessionId: app.sessionId, stage: '', detail: ''};
    const round = (id: string, from: number, to: number) => app.store.activities.create({...base, activityId: id, ownerId: 'logox', kind: 'director', title: id, status: 'completed', stopReason: 'completed', rootActivityId: id, inputKind: 'human', startedAt: now - from, finishedAt: now - to});
    const work = (id: string, root: string, ownerId: string, title: string, status: 'completed' | 'running', from: number, to?: number) =>
      app.store.activities.create({...base, activityId: id, ownerId, kind: 'actor', title: ownerId, taskTitle: title, status, ...(status === 'completed' ? {stopReason: 'completed' as const, finishedAt: now - (to ?? 0)} : {}), rootActivityId: root, parentActivityId: root, inputKind: 'director', startedAt: now - from});
    round('r1', 300_000, 220_000);
    work('k1', 'r1', 'kalon', 'Sketch pelican', 'completed', 280_000, 240_000);
    work('t2', 'r2', 'techne', 'Animate pedal', 'running', 100_000);
    const created = await app.plans.apply([{op: 'create', title: 'Pelican', nodes: [
      {title: 'Draw', owner: 'logox', nodes: [{title: 'Sketch pelican', owner: 'kalon', acceptance: ['clean outline']}]},
      {title: 'Animate', owner: 'logox', nodes: [{title: 'Animate pedal', owner: 'techne'}, {title: 'Review', owner: 'kalon', after: ['2.1']}]},
    ]}], 'logox');
    assert.ok(created.ok);
    app.plans.link('1.1', {activityId: 'k1'});
    app.plans.link('2.1', {activityId: 't2'});

    // Active plan never auto-opens or auto-switches to the Plan tab: Team stays active and muted ≡ 1/3 hint appears left of ◨.
    await waitFor(() => stripOf(rig), strip => /Team/.test(strip) && /≡ 1\/3/.test(strip), {label: 'active-plan hint on Team strip'});
    assert.ok(!stripOf(rig).includes('Plan'), 'Plan tab was never auto-opened');
    assert.ok(stripOf(rig).indexOf('≡ 1/3') < stripOf(rig).lastIndexOf(TOGGLE_ICON), 'hint sits left of toggle');

    // Verify Plan tab projects from the exact same actModel/programme projection as Programme.
    const snap = app.store.getSnapshot();
    const expectedActs = programme(actModel(taskGraph(app.plans.peek(), projectDelegations({snapshot: snap, sessionId: app.sessionId}), app.sessionId), teamEvents({snapshot: snap, sessionId: app.sessionId}), directorCloses(snap, app.sessionId)));
    assert.equal(expectedActs.length, 2);

    // Clicking the ≡ 1/3 hint opens the Plan tab and hides the hint.
    await rig.click(rig.sidebarX + stripOf(rig).indexOf('1/3'), 0);
    const side = () => rig.output.lines.map(line => line.slice(rig.sidebarX)).join('\n');
    await waitFor(side, screen => /‹ Act 2 of 2 ›/.test(screen), {label: 'clicking hint opened Plan tab'});
    assert.ok(!stripOf(rig).includes('1/3'), 'hint disappears once Plan tab is open');
    const sidebarAll = side();
    assert.match(sidebarAll, /Pelican +⛶/);
    assert.match(sidebarAll, /Act 2 of 2.*0\/2/);
    assert.doesNotMatch(sidebarAll, /Act 1|Sketch pelican/);
    assert.match(sidebarAll, /Animate pedal/);
    assert.match(sidebarAll, /after Animate pedal/);
    assert.doesNotMatch(sidebarAll, /\b\d+\.\d+\b/, 'no node id shown anywhere in the Plan tab');

    const prev = rig.find('‹ Act 2', rig.sidebarX);
    await rig.click(prev.x, prev.y);
    await waitFor(side, s => /Act 1 of 2.*1\/1/.test(s) && s.includes('Sketch pelican'));
    assert.doesNotMatch(side(), /Animate pedal|Act 2/);
    await rig.send(']');
    await waitFor(side, s => s.includes('Act 2 of 2 ›'));
    await rig.send('\x1b[D');
    await waitFor(side, s => s.includes('Act 1 of 2 ›'));
    const next = rig.find('›', rig.sidebarX);
    await rig.click(next.x, next.y);
    await waitFor(side, s => s.includes('Act 2 of 2 ›'));
    await rig.send('[');
    await waitFor(side, s => s.includes('Act 1 of 2 ›'));
    assert.match(stripOf(rig), /Plan/);
    // Clicking a task opens its detail page (plan node detail); Esc closes it.
    const sketch = rig.find('Sketch pelican', rig.sidebarX);
    await rig.click(sketch.x + 1, sketch.y);
    await waitFor(() => app.surfaces.getSnapshot()?.kind, kind => kind === 'page', {label: 'task click opened detail page'});
    const detail = app.surfaces.getSnapshot() as Extract<CommandSurface, {kind: 'page'}>;
    assert.equal(detail.title, 'Plan node · Sketch pelican');
    assert.match(detail.tabs[0]!.lines.join('\n'), /clean outline/);
    await rig.send('\x1b');
    await waitFor(() => app.surfaces.getSnapshot(), current => current === null, {label: 'Esc closed node detail'});

    // Clicking the ⛶ header control opens the full-screen Programme page; Esc closes it.
    const expand = rig.find('⛶', rig.sidebarX);
    await rig.click(expand.x, expand.y);
    await waitFor(() => app.surfaces.getSnapshot()?.kind, kind => kind === 'picker', {label: '⛶ opened Programme'});
    assert.equal((app.surfaces.getSnapshot() as Extract<CommandSurface, {kind: 'picker'}>).title, 'Programme');
    await rig.send('\x1b');
    await waitFor(() => app.surfaces.getSnapshot(), current => current === null, {label: 'Esc closed Programme'});

    // Clicking Act 1 of 2 moves the Team stage to Act 1 (and shows it on the Team tab).
    const act1 = rig.find('Act 1 of 2', rig.sidebarX);
    await rig.click(act1.x + 1, act1.y);
    await waitFor(() => rig.output.lines.map(line => line.slice(rig.sidebarX)).join('\n'), text => /‹ Act 1 of 2 · Pelican/.test(text), {label: 'clicking Act 1 moved Team stage to Act 1'});

    // Switching back to Plan via /sidebar plan shows Act 1 marked on stage and persists preferences.
    await submit(rig, '/sidebar plan');
    await waitFor(side, text => /‹ Act 1 of 2 ›/.test(text) && text.includes('Sketch pelican'), {label: 'Plan shows the act on stage'});
    await waitFor(() => rig.app.surfaces.sidebarTabsStore!.get(), saved => saved.active === 'plan' && Boolean(saved.open?.includes('plan')), {label: 'plan tab persisted'});
  } finally {if (rig) await unmount(rig); await f.close();}
});

test('the sidebar is a focus region: its header rule and border fade between dim and full chrome over 220 ms, instantly without motion', () => {
  const state = openTab(normalizeTabs(['team']), 'changes');
  const rule = (level?: number) => tabHeader(state, 34, undefined, false, undefined, level).rule;
  const active = (level?: number) => rule(level).find(item => item.text.includes('━'))!.color;
  const plain = (level?: number) => rule(level).find(item => item.text.includes('─'))!.color;
  assert.equal(active(1), palette.accent, 'focused: the accent rule at full strength');
  assert.equal(plain(1), palette.accent, 'focused: the whole rule wears the accent');
  assert.equal(active(0), palette.line, 'blurred: the hairline grey');
  assert.equal(plain(0), palette.line, 'blurred: the hairline grey');
  assert.notEqual(active(0.5), active(0)); assert.notEqual(active(0.5), active(1));
  assert.equal(active(undefined), palette.accent, 'without a level the old behaviour stays');
  const frame = (level: number) => ({width: 20, accent: false, level});
  const border = (level: number) => sideLine(frame(level), [])[0]!.color;
  assert.equal(border(1), palette.accent); assert.equal(border(0), palette.line, 'blurred border: the hairline grey'); assert.notEqual(border(0.5), border(0));
  assert.equal(sideLine({...frame(0), hoveredEdge: 'handle'}, [])[0]!.color, palette.accent, 'the resize handle still lights up under the pointer');
  assert.equal(sideLine({width: 20, accent: true, level: 0}, [])[0]!.color, palette.accent, 'a drag keeps the accent');
  // The fade: 220 ms, eased, and back; without motion at once.
  const fades = new FadeSet();
  fades.step(['focus'], 1000, true);
  assert.equal(fades.level('focus'), 0);
  fades.step(['focus'], 1100, true);
  const mid = fades.level('focus');
  assert.ok(mid > 0.3 && mid < 1, 'still moving at 100 ms: ' + mid);
  assert.equal(fades.step(['focus'], 1150, true), true, 'busy before 220 ms');
  assert.equal(fades.step(['focus'], 1230, true), false);
  assert.equal(fades.level('focus'), 1);
  fades.step([], 1300, true); fades.step([], 1400, true);
  assert.ok(fades.level('focus') < 1 && fades.level('focus') > 0, 'dims again');
  const instant = new FadeSet();
  instant.step(['focus'], 1000, false);
  assert.equal(instant.level('focus'), 1);
  instant.step([], 1001, false);
  assert.equal(instant.level('focus'), 0, 'motion off: no easing either way');
});

test('a click anywhere in the sidebar gives it the keyboard: header, rule, border and body', {timeout: 60000}, async () => {
  const f = await fixture(); let rig!: Rig;
  try {
    const app = await f.open();
    rig = await mount(app, 120, 34);
    await submit(rig, '/sidebar show');
    await waitFor(() => rig.screen(), teamUp, {label: 'open'});
    // Typing goes to the composer until the sidebar is clicked; a typing key then comes back to it (the sidebar has the keyboard in between).
    await rig.click(rig.sidebarX + 10, 1); // the rule row
    await rig.send('\x1b'); // Esc from the sidebar returns the keyboard to the composer (only a focused sidebar reacts to it)
    await rig.send('ab');
    assert.ok(/❯ ab/.test(rig.screen()), 'Esc left the sidebar for the composer');
    await rig.click(rig.sidebarX + 10, 6); // the body
    await rig.send('x');
    assert.ok(/❯ abx/.test(rig.screen()), 'a click in the body focused the sidebar; a typing key returned to the composer and was typed there');
    await rig.click(rig.sidebarX, 6); // the border (the resize handle)
    await rig.send('\x1b');
    await rig.send('c');
    assert.ok(/ab.*c|abc/.test(rig.screen().replace(/\s/g, '')), 'the border click focused the sidebar, Esc gave it back');
  } finally {if (rig) await unmount(rig); await f.close();}
});
