/**
 * The list pages of the sidebar (the Plan, Changes and Usage tabs) as pure functions: a model of fixed head lines and two-line items (`planModel()`,
 * `changesModel()`, `usageModel()`), `paintList()` (model + view -> one line of segments per row, `content` cells wide, no border), and the reducers
 * `stepListKey()` and `stepListMouse()`. The view is the scroll offset, the selected item (or `-1` for an actionable head title) and the hovered one; selection
 * uses the `❯` cursor and accent colour with no background; an item is activated by a click or Enter. `use-team-sidebar.ts` hosts the pages next to Team.
 */
import stringWidth from 'string-width';
import type {NodeStatus} from '../../runtime/plan.js';
import type {ActStatus, ProgrammeAct} from '../../runtime/team-acts.js';
import {PLAN_GLYPHS} from '../../commands/plan-page.js';
import {formatDuration} from '../../commands/tasks-page.js';
import {faintColor} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {COMPOSER_EXPAND_LABEL} from '../input/fullscreen-editor.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {fit} from './panel-text.js';
import {overflows, scrollThumb} from '../components/scroll-thumb.js';
import type {FileChange} from './changes-model.js';

export type Line = readonly SideSegment[];
/** One list item: its two lines (name and figures, then a faint detail line) and what activating it does. */
export interface ListItem {readonly id: string; readonly lines: readonly [Line, Line]}
/** Optional actionable head title (head row 0): clicking it or its right-aligned control, or pressing Enter while it is selected (`selected === -1`), emits `{kind: 'open', id}`. */
export interface ListHeadAction {readonly id: string; readonly icon: string}
export interface ListModel {
  /** Fixed lines above the scrolling list (a summary and a rule). */
  readonly head: readonly Line[];
  readonly items: readonly ListItem[];
  /** Shown instead of the items when there are none. */
  readonly empty: readonly string[];
  readonly headAction?: ListHeadAction | undefined;
}
export const ITEM_ROWS = 2;
/** Cells the marker column takes in front of an item line: models are built this much narrower than the page. */
export const MARKER = 2;
export interface ListView {readonly scroll: number; readonly selected?: number | undefined; readonly hovered?: number | undefined; readonly hoveredHead?: boolean | undefined}
export const emptyListView: ListView = {scroll: 0};

const seg = (text: string, color: string, extra: Partial<SideSegment> = {}): SideSegment => ({text, color, ...extra});
/** `1.2k`, `34k`, `1.2M`: whole tokens compactly. */
export function compact(count: number): string {
  if (count < 1000) return String(Math.round(count));
  if (count < 1e6) return (count < 1e4 ? (count / 1e3).toFixed(1) : String(Math.round(count / 1e3))).replace(/\.0$/, '') + 'k';
  return (count < 1e7 ? (count / 1e6).toFixed(1) : String(Math.round(count / 1e6))).replace(/\.0$/, '') + 'M';
}
/** `left` on the left and `right` right-aligned in `content` cells; the left text gives way first. */
function split(content: number, left: readonly SideSegment[], right: readonly SideSegment[], gap = 2): SideSegment[] {
  const rightWidth = right.reduce((sum, item) => sum + stringWidth(item.text), 0);
  const room = Math.max(1, content - rightWidth - gap);
  const out: SideSegment[] = [];
  let used = 0;
  for (const item of left) {
    const size = stringWidth(item.text);
    if (used + size <= room) {out.push(item); used += size; continue;}
    if (room - used > 1) out.push({...item, text: fit(item.text, room - used)});
    used = room; break;
  }
  return [...out, seg(' '.repeat(Math.max(1, content - used - rightWidth)), palette.fg), ...right];
}
const rule = (content: number): Line => [seg('─'.repeat(Math.max(0, content)), palette.line)];

// ---------------------------------------------------------------------------------------------------------------------------------- Plan
export const PLAN_PROGRAMME_ID = 'programme';
export const PLAN_ACT_PREFIX = 'act:';
export const PLAN_TASK_PREFIX = 'task:';
export const PLAN_EMPTY_TEXT = 'No plan yet';

export interface PlanPageInput {
  /** The acts projected by `programme(acts)` (`src/runtime/team-acts.ts`): the same source the Programme page uses. */
  readonly acts: readonly ProgrammeAct[];
  /** The act currently shown on the Team stage (marked with `▸`), or `-1` when none. */
  readonly stageAct: number;
  /** The active plan's title when the session has a plan. */
  readonly title?: string | undefined;
  /** Resolves an owner id to a display name. */
  readonly name: (ownerId: string) => string;
}
function actStatusColor(status: ActStatus): string {
  switch (status) {
    case 'running': return palette.accent;
    case 'done': return palette.success;
    case 'failed': return palette.error;
    default: return palette.muted;
  }
}
function nodeStatusColor(status: NodeStatus): string {
  switch (status) {
    case 'accepted':
    case 'done': return palette.success;
    case 'running': return palette.accent;
    case 'waiting': return palette.warning;
    case 'failed': return palette.error;
    default: return palette.muted;
  }
}
/**
 * The Plan tab as a `ListModel`: head title with overall progress and a right-aligned `⛶` control that opens the full-screen Programme page, then acts in order
 * (the act on stage marked with `▸`) and their tasks with status glyph, title, owner, running/duration, `after <title>`, `⑂` and `◦N`. Ids are never shown.
 */
export function planModel(input: PlanPageInput, content: number): ListModel {
  const {acts, stageAct, title, name} = input;
  const done = acts.reduce((sum, act) => sum + act.progress.done, 0);
  const total = acts.reduce((sum, act) => sum + act.progress.total, 0);
  const failed = acts.reduce((sum, act) => sum + act.progress.failed, 0);
  const headLeft: SideSegment[] = acts.length
    ? [seg(title ?? `${acts.length} ${acts.length === 1 ? 'act' : 'acts'}`, palette.strong, {bold: true}), seg(` · ${done}/${total}`, palette.muted),
      ...(failed ? [seg(` · ${failed} failed`, palette.error)] : [])]
    : [seg(PLAN_EMPTY_TEXT, palette.muted)];
  const summary = split(content, headLeft, [seg(COMPOSER_EXPAND_LABEL, palette.muted)], 1);
  const items: ListItem[] = [];
  for (const act of acts) {
    const onStage = act.index === stageAct;
    const label = `Act ${act.index + 1} of ${acts.length}`;
    const actLeft: SideSegment[] = [
      seg(onStage ? '▸ ' : '  ', onStage ? palette.accent : palette.fg, onStage ? {bold: true} : {}),
      seg(label, actStatusColor(act.status)),
      seg(' · ', palette.muted),
      seg(act.title, palette.strong, {bold: true}),
    ];
    const actRight: SideSegment[] = [seg(`${act.progress.done}/${act.progress.total}`, palette.fg)];
    const actDetail = [act.status, ...(act.progress.failed ? [`${act.progress.failed} failed`] : []), ...(onStage ? ['on stage'] : [])].join(' · ');
    items.push({
      id: PLAN_ACT_PREFIX + act.index,
      lines: [split(content, actLeft, actRight, 1), [seg('  ' + fit(actDetail, Math.max(1, content - 2)), faintColor())]],
    });
    for (const task of act.tasks) {
      const indent = '  '.repeat(Math.min(3, task.depth + 1));
      const glyph = PLAN_GLYPHS[task.status];
      const timing = task.status === 'running' ? 'running' : task.took !== undefined ? formatDuration(task.took) : task.status;
      const timingColor = task.status === 'running' ? palette.accent : task.status === 'failed' ? palette.error : task.status === 'waiting' ? palette.warning
        : task.took !== undefined ? palette.muted : nodeStatusColor(task.status);
      const titleColor = task.status === 'running' ? palette.strong : task.status === 'abandoned' ? palette.muted : palette.fg;
      const taskLeft: SideSegment[] = [
        seg(indent, palette.fg),
        seg(glyph + ' ', nodeStatusColor(task.status)),
        seg(task.title, titleColor, task.status === 'running' ? {bold: true} : {}),
      ];
      const parts = [
        name(task.owner),
        ...(task.after.length ? ['after ' + task.after.join(', ')] : []),
        ...(task.forked ? ['⑂'] : []),
        ...(task.workers ? ['◦' + task.workers] : []),
      ];
      const detailIndent = indent + '  ';
      items.push({
        id: PLAN_TASK_PREFIX + task.id,
        lines: [
          split(content, taskLeft, [seg(timing, timingColor)], 1),
          [seg(detailIndent + fit(parts.join(' · '), Math.max(1, content - detailIndent.length)), faintColor())],
        ],
      });
    }
  }
  return {
    head: [summary, rule(content + MARKER)],
    items,
    empty: ['Acts and tasks appear here once work starts', `Click ${COMPOSER_EXPAND_LABEL} or press Enter on the title for the Programme`],
    headAction: {id: PLAN_PROGRAMME_ID, icon: COMPOSER_EXPAND_LABEL},
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------- Changes
export interface ChangesNames {readonly name: (ownerId: string) => string}
/** `3 files · +42 −7` over the changed files, newest first: `● name.ts   +12 −3` over `src/dir · 2 edits · Techne`. */
export function changesModel(changes: readonly FileChange[], content: number, names: ChangesNames): ListModel {
  const added = changes.reduce((sum, change) => sum + change.added, 0), removed = changes.reduce((sum, change) => sum + change.removed, 0);
  const summary: Line = changes.length ? [seg(`${changes.length} ${changes.length === 1 ? 'file' : 'files'}`, palette.strong, {bold: true}), seg(' · ', palette.muted), seg(`+${added}`, palette.success), seg(' ', palette.fg), seg(`−${removed}`, palette.error)]
    : [seg('No files changed yet', palette.muted)];
  const items = changes.map((change): ListItem => {
    const at = Math.max(change.path.lastIndexOf('/'), change.path.lastIndexOf('\\')), base = change.path.slice(at + 1), dir = at > 0 ? change.path.slice(0, at) : '';
    const figures = [seg(`+${change.added}`, palette.success), seg(' ', palette.fg), seg(`−${change.removed}`, palette.error)];
    const who = change.owners.map(names.name).join(', ');
    const detail = [dir ? fit(tail(dir, Math.max(8, content - 4 - stringWidth(who) - 14)), content) : '', change.edits.length === 1 ? '1 edit' : change.edits.length + ' edits', who].filter(Boolean).join(' · ');
    return {id: change.path, lines: [split(content, [seg('● ', palette.accent), seg(base, palette.strong, {bold: true})], figures), [seg('  ' + fit(detail, Math.max(1, content - 2)), faintColor())]]};
  });
  return {head: [summary, rule(content + MARKER)], items, empty: ['Edits and writes of this session appear here', 'Click a file to see its diff']};
}
/** The end of a path that fits `width` cells: `…/last/folders`. */
function tail(path: string, width: number): string {
  if (stringWidth(path) <= width) return path;
  const parts = path.split(/[\\/]/);
  let out = parts.pop() ?? '';
  while (parts.length && stringWidth(parts.at(-1) + '/' + out) + 2 <= width) out = parts.pop() + '/' + out;
  return '…/' + out;
}

// ---------------------------------------------------------------------------------------------------------------------------------- Usage
export interface UsageEntry {
  readonly id: string;
  readonly name: string;
  readonly symbol: string;
  /** The actor's colour; the page falls back to the foreground. */
  readonly color?: string | undefined;
  readonly model?: string | undefined;
  readonly input: number;
  readonly output: number;
  readonly cached: number;
  readonly cost?: {readonly amount: number; readonly currency: string; readonly partial: boolean} | undefined;
}
export const formatCost = (cost: NonNullable<UsageEntry['cost']>): string => (cost.partial ? '~' : '') + cost.currency + ' ' + cost.amount.toFixed(cost.amount < 1 ? 4 : 2);
/** `1.2M tokens · USD 3.1200` over the actors by total, each `◇ Name   34k tok   USD 0.4100` over `in 20k · out 14k · cached 8k · model`. */
export function usageModel(entries: readonly UsageEntry[], content: number): ListModel {
  const used = entries.filter(entry => entry.input + entry.output > 0).sort((a, b) => b.input + b.output - (a.input + a.output));
  const total = used.reduce((sum, entry) => sum + entry.input + entry.output, 0);
  const currencies = new Set(used.flatMap(entry => entry.cost ? [entry.cost.currency] : []));
  const cost = currencies.size === 1 ? used.reduce((sum, entry) => sum + (entry.cost?.amount ?? 0), 0) : undefined;
  const partial = used.some(entry => !entry.cost || entry.cost.partial);
  const summary: Line = used.length
    ? [seg(compact(total) + ' tokens', palette.strong, {bold: true}), ...cost !== undefined ? [seg(' · ', palette.muted), seg(formatCost({amount: cost, currency: [...currencies][0]!, partial}), palette.fg)] : []]
    : [seg('No usage recorded yet', palette.muted)];
  const items = used.map((entry): ListItem => {
    const right = [seg(compact(entry.input + entry.output) + ' tok', palette.fg), ...entry.cost ? [seg('  ' + formatCost(entry.cost), palette.muted)] : []];
    const detail = [`in ${compact(entry.input)}`, `out ${compact(entry.output)}`, ...entry.cached ? [`cached ${compact(entry.cached)}`] : [], ...entry.model ? [entry.model] : []].join(' · ');
    return {id: entry.id, lines: [split(content, [seg(entry.symbol + ' ', entry.color ?? palette.fg), seg(entry.name, entry.color ?? palette.strong, {bold: true})], right), [seg('  ' + fit(detail, Math.max(1, content - 2)), faintColor())]]};
  });
  return {head: [summary, rule(content + MARKER)], items, empty: ['Tokens and cost per actor appear here', 'Click an actor to open its window']};
}

// ---------------------------------------------------------------------------------------------------------------------------------- paint and reducers
/** Rows the scrolling list has (the height less the head). */
export const bodyRows = (model: ListModel, height: number): number => Math.max(0, height - model.head.length);
/** True when the items do not fit the body: the host then builds the model one column narrower (`SCROLL_BAR_COLS`) and `paintList` draws the scroll thumb in the freed column. */
export const listOverflows = (model: ListModel, height: number): boolean => model.items.length > 0 && overflows(bodyRows(model, height), model.items.length * ITEM_ROWS);
const maxScroll = (model: ListModel, height: number): number => Math.max(0, model.items.length * ITEM_ROWS - bodyRows(model, height));
export const clampView = (model: ListModel, view: ListView, height: number): ListView => {
  const scroll = Math.max(0, Math.min(maxScroll(model, height), view.scroll));
  const keepSelected = (value: number | undefined) => {
    if (value === undefined) return undefined;
    if (value === -1) return model.headAction ? -1 : undefined;
    return value >= 0 && value < model.items.length ? value : undefined;
  };
  const keepHovered = (value: number | undefined) => value === undefined || value < 0 || value >= model.items.length ? undefined : value;
  const hoveredHead = model.headAction ? view.hoveredHead : undefined;
  const selected = keepSelected(view.selected), hovered = keepHovered(view.hovered);
  return scroll === view.scroll && selected === view.selected && hovered === view.hovered && hoveredHead === view.hoveredHead
    ? view : {scroll, selected, hovered, ...(hoveredHead ? {hoveredHead} : {})};
};
/** The view scrolled just enough to show item `index`. */
function reveal(model: ListModel, view: ListView, height: number, index: number): ListView {
  if (index < 0) return view;
  const body = bodyRows(model, height), top = index * ITEM_ROWS;
  const scroll = top < view.scroll ? top : top + ITEM_ROWS > view.scroll + body ? top + ITEM_ROWS - body : view.scroll;
  return {...view, scroll: Math.max(0, Math.min(maxScroll(model, height), scroll))};
}
/** The item under body row `row` (relative to the first body row) at `scroll`, if any. */
const itemAt = (model: ListModel, view: ListView, row: number): number | undefined => {
  const index = Math.floor((view.scroll + row) / ITEM_ROWS);
  return row >= 0 && index >= 0 && index < model.items.length ? index : undefined;
};
/** The selected item's title text in the window colour, bold (the `❯` lead is drawn by the caller). */
const tintSelected = (line: Line, windowColor: string): Line => line.map(item =>
  item.color === palette.strong || item.color === palette.fg ? {...item, color: windowColor, bold: true}
    : item.color === faintColor() ? item : {...item, bold: true});
/** A hovered item: its title text takes the one hover look (the window colour, bold); semantic colours (status glyphs, errors) keep theirs and turn bold; faint stays. */
const tintHovered = (line: Line, windowColor: string): Line => line.map(item => ({...item, underline: false,
  ...item.color === palette.strong || item.color === palette.fg ? {color: windowColor, bold: true} : item.color === faintColor() ? {} : {bold: true}}));
/** `height` lines of the page, each `content` cells at most (the host pads and adds the border); item lines are built two cells narrower, for the marker column. `focused`: the selected item shows its `❯` marker and `windowColor` (the actor colour of the window; the same colour hover uses). */
export function paintList(model: ListModel, view: ListView, content: number, height: number, focused: boolean, windowColor: string = palette.accent, bar = false): Line[] {
  const lines: Line[] = [];
  for (let i = 0; i < Math.min(height, model.head.length); i++) {
    const raw = model.head[i]!;
    if (i === 0 && model.headAction) {
      const chosen = focused && view.selected === -1, hot = view.hoveredHead === true;
      const mark = chosen ? seg('❯ ', windowColor, {bold: true}) : seg('  ', palette.fg);
      const styled = chosen || hot
        ? raw.map(item => item.color === palette.error ? {...item, bold: true} : {...item, color: windowColor, bold: true})
        : raw;
      lines.push([mark, ...styled]);
    } else {
      lines.push([...raw]);
    }
  }
  const body = bodyRows(model, height);
  if (!model.items.length) {
    for (let i = 0; i < Math.min(body, model.empty.length); i++) lines.push([seg(' ' + fit(model.empty[i]!, Math.max(1, content - 1)), i === 0 ? palette.muted : faintColor(), {italic: true})]);
  } else {
    for (let row = 0; row < body; row++) {
      const index = Math.floor((view.scroll + row) / ITEM_ROWS), item = model.items[index];
      if (!item) break;
      const subRow = (view.scroll + row) % ITEM_ROWS;
      const line = [...item.lines[subRow]!];
      const chosen = index === view.selected && focused, hot = index === view.hovered;
      // The marker column (two cells): `❯` + the window colour on the first line of the selected item; the hovered item's text turns bold; never a background.
      const mark = chosen && subRow === 0 ? seg('❯ ', windowColor, {bold: true}) : seg('  ', palette.fg);
      const painted = chosen && subRow === 0 ? tintSelected(line, windowColor) : hot ? tintHovered(line, windowColor) : line;
      lines.push([mark, ...painted]);
    }
  }
  if (bar && model.items.length) {
    // The model was built one column narrower: pad each body row to it and end the row with the thumb cell.
    const thumb = scrollThumb({rows: body, offset: view.scroll, total: model.items.length * ITEM_ROWS});
    thumb.forEach((cell, row) => {
      const at = model.head.length + row, line = lines[at];
      if (!line) return;
      const used = line.reduce((sum, item) => sum + stringWidth(item.text), 0);
      lines[at] = [...line, seg(' '.repeat(Math.max(0, content - 1 - used)), palette.fg), seg(cell.text, cell.color)];
    });
  }
  while (lines.length < height) lines.push([]);
  return lines.slice(0, height);
}
export interface ListKey {readonly up?: boolean; readonly down?: boolean; readonly enter?: boolean; readonly escape?: boolean; readonly pageUp?: boolean; readonly pageDown?: boolean; readonly home?: boolean; readonly end?: boolean}
export type ListEffect = {readonly kind: 'open'; readonly id: string} | {readonly kind: 'blur'} | {readonly kind: 'focus'};
export interface ListStep {readonly view: ListView; readonly effects: readonly ListEffect[]; readonly consumed: boolean}
export function stepListKey(model: ListModel, view: ListView, height: number, key: ListKey): ListStep {
  const done = (next: ListView, ...effects: ListEffect[]): ListStep => ({view: next, effects, consumed: true});
  if (key.escape) return done(view, {kind: 'blur'});
  const min = model.headAction ? -1 : 0, last = model.items.length - 1;
  const page = Math.max(1, Math.floor(bodyRows(model, height) / ITEM_ROWS));
  const go = (index: number) => {
    if (last < 0) return model.headAction ? {...view, selected: -1} : view;
    const to = Math.max(min, Math.min(last, index));
    return reveal(model, {...view, selected: to}, height, to);
  };
  if (key.up) return done(go(view.selected === undefined ? (last >= 0 ? last : min) : view.selected - 1));
  if (key.down) return done(go(view.selected === undefined ? (last >= 0 ? 0 : min) : view.selected + 1));
  if (key.pageUp || key.pageDown) {
    const base = view.selected === undefined ? 0 : view.selected;
    return done(go(base + (key.pageUp ? -page : page)));
  }
  if (key.home) return done(go(min));
  if (key.end) return done(go(last >= 0 ? last : min));
  if (key.enter) {
    if (view.selected === -1 && model.headAction) return done(view, {kind: 'open', id: model.headAction.id});
    if (view.selected !== undefined && view.selected >= 0 && model.items[view.selected]) return done(view, {kind: 'open', id: model.items[view.selected]!.id});
  }
  return {view, effects: [], consumed: false};
}
export interface ListPointer {readonly x: number; readonly y: number; readonly action: 'press' | 'move' | 'wheel_up' | 'wheel_down'}
/** Mouse inside the page (`y` 0 is the first row below the header bar): hover marks an item (or actionable head title), a click selects and opens it, the wheel scrolls three rows. */
export function stepListMouse(model: ListModel, view: ListView, height: number, pointer: ListPointer): ListStep {
  const row = pointer.y - model.head.length;
  if (pointer.action === 'wheel_up' || pointer.action === 'wheel_down') {
    const scroll = Math.max(0, Math.min(maxScroll(model, height), view.scroll + (pointer.action === 'wheel_down' ? 3 : -3)));
    return {view: scroll === view.scroll && !view.hoveredHead ? view : {...view, scroll, hovered: undefined, hoveredHead: undefined}, effects: [], consumed: true};
  }
  if (pointer.y === 0 && model.headAction) {
    if (pointer.action === 'move') return {view: view.hoveredHead && view.hovered === undefined ? view : {...view, hovered: undefined, hoveredHead: true}, effects: [], consumed: true};
    return {view: {...view, selected: -1}, effects: [{kind: 'focus'}, {kind: 'open', id: model.headAction.id}], consumed: true};
  }
  const index = row >= 0 && row < bodyRows(model, height) ? itemAt(model, view, row) : undefined;
  if (pointer.action === 'move') return {view: index === view.hovered && !view.hoveredHead ? view : {...view, hovered: index, hoveredHead: undefined}, effects: [], consumed: true};
  if (index === undefined) return {view, effects: [{kind: 'focus'}], consumed: true};
  return {view: {...view, selected: index}, effects: [{kind: 'focus'}, {kind: 'open', id: model.items[index]!.id}], consumed: true};
}
