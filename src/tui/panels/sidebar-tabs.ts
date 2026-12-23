/**
 * The sidebar's tab registry, its header bar and the `+` tab menu, as pure functions. The sidebar is a small window host: a header bar (a tab strip with an
 * underline rule, `+` to open the tab menu, an optional muted active-plan progress hint while Plan is closed and the toggle icon at its right end) over the page of
 * the active tab. The pages themselves are `team-sidebar.ts` (Team) and `sidebar-pages.ts` (Plan, Changes, Usage); `use-team-sidebar.ts` hosts them. Nothing here
 * reads a clock, a store or the terminal.
 *
 * Adding a tab: add its id to `SidebarTabId` and an entry to `SIDEBAR_TABS` (title, one-cell icon present in Cascadia Mono and Consolas, one-line summary), then
 * give the host a page for it.
 */
import stringWidth from 'string-width';
import {faintColor} from '../appearance/colors.js';
import {hoverStyle} from '../appearance/hover.js';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {SIDEBAR_TAB_IDS, type SidebarTabId} from '../../commands/surfaces.js';
import {fit} from './panel-text.js';
import {lerpColor} from './hover-fade.js';
import {segmenter as graphemes} from '../terminal/text.js';

export type {SidebarTabId};
export interface SidebarTabSpec {readonly id: SidebarTabId; readonly title: string; readonly icon: string; readonly summary: string}
/** Every tab the sidebar knows, in the order the `+` menu lists them. Icons are one cell wide and present in both Cascadia Mono and Consolas. */
export const SIDEBAR_TABS: readonly SidebarTabSpec[] = [
  {id: 'team', title: 'Team', icon: '◊', summary: 'the team stage: acts, task graph and the posts of the team'},
  {id: 'plan', title: 'Plan', icon: '≡', summary: 'acts and tasks of this session, with progress and details'},
  {id: 'changes', title: 'Changes', icon: '±', summary: 'files changed in this session with added and removed lines'},
  {id: 'usage', title: 'Usage', icon: '$', summary: 'tokens and cost per actor in this session'},
];
const known = new Set<string>(SIDEBAR_TAB_IDS);
export const isTabId = (value: string): value is SidebarTabId => known.has(value);
/** A tab named by a person (`Team`, `plan`, `changes`), case-insensitive; undefined when unknown. */
export const parseTabId = (text: string): SidebarTabId | undefined => {const id = text.trim().toLowerCase(); return isTabId(id) ? id : undefined;};
export const tabTitle = (id: SidebarTabId): string => SIDEBAR_TABS.find(tab => tab.id === id)!.title;
export const tabIcon = (id: SidebarTabId): string => SIDEBAR_TABS.find(tab => tab.id === id)!.icon;

/** Which tabs are open (in strip order) and which one is shown. `active` is always one of `open`, and `open` is never empty. */
export interface SidebarTabsState {readonly open: readonly SidebarTabId[]; readonly active: SidebarTabId}
export const DEFAULT_TABS: SidebarTabsState = {open: ['team'], active: 'team'};
/** A remembered state (possibly stale or hand-edited) made valid: unknown and repeated ids dropped, an empty set becomes Team, a missing active tab the first open one. */
export function normalizeTabs(open?: readonly string[], active?: string): SidebarTabsState {
  const ids = [...new Set((open ?? []).filter(isTabId))];
  if (!ids.length) return DEFAULT_TABS;
  return {open: ids, active: active !== undefined && isTabId(active) && ids.includes(active) ? active : ids[0]!};
}
export const sameTabs = (a: SidebarTabsState, b: SidebarTabsState): boolean => a.active === b.active && a.open.length === b.open.length && a.open.every((id, at) => id === b.open[at]);
/** `id` opened (appended when new) and shown. */
export const openTab = (state: SidebarTabsState, id: SidebarTabId): SidebarTabsState => state.open.includes(id) ? state.active === id ? state : {...state, active: id} : {open: [...state.open, id], active: id};
export const activateTab = (state: SidebarTabsState, id: SidebarTabId): SidebarTabsState => state.open.includes(id) && state.active !== id ? {...state, active: id} : state;
/** `id` closed; the last open tab stays, and closing the shown one shows its right neighbour (else the left one). */
export function closeTab(state: SidebarTabsState, id: SidebarTabId): SidebarTabsState {
  const at = state.open.indexOf(id);
  if (at < 0 || state.open.length < 2) return state;
  const open = state.open.filter(item => item !== id);
  return {open, active: state.active === id ? open[Math.min(at, open.length - 1)]! : state.active};
}
/** The next (`1`) or previous (`-1`) open tab, wrapping. */
export function cycleTab(state: SidebarTabsState, direction: 1 | -1): SidebarTabsState {
  const at = state.open.indexOf(state.active), next = state.open[(at + direction + state.open.length) % state.open.length]!;
  return next === state.active ? state : {...state, active: next};
}
/** The neighbouring open tab, never wrapping: the ends of the strip stay put while the keyboard walks it (the wheel still cycles). */
export function adjacentTab(state: SidebarTabsState, direction: 1 | -1): SidebarTabsState {
  const at = state.open.indexOf(state.active), next = at < 0 ? undefined : state.open[at + direction];
  return next === undefined || next === state.active ? state : {...state, active: next};
}

// ---------------------------------------------------------------------------------------------------------------------------------- header bar
/** The header is the tab strip and the rule under it. */
export const HEADER_ROWS = 2;
/** The sidebar toggle: a square with the right panel filled, like an editor's secondary-sidebar button (one cell wide). */
export const TOGGLE_ICON = '◨';
/** Columns the timeline leaves free at the right while no sidebar is docked: row 0 holds the toggle icon there (a space and the icon). */
export const TOGGLE_GUTTER = 2;
export const CLOSE_MARK = '×', ADD_MARK = '+';
/** Progress of the active plan (`done/total`), shown muted left of the toggle while the Plan tab is closed. */
export interface PlanHint {readonly done: number; readonly total: number}
export interface TabHeaderOptions {
  /** True while the `+` menu is open (`+` stays highlighted in the accent colour). */
  readonly menuOpen?: boolean | undefined;
  /** Progress of the active plan; shown left of the toggle only while the Plan tab is not in `state.open`. */
  readonly planHint?: PlanHint | undefined;
  /** The window colour a hovered control takes (the viewed actor's colour); default the theme accent. */
  readonly windowColor?: string | undefined;
  /** The strip itself has the keyboard: the active tab takes the `❯` cursor in the window colour, in its own cells (nothing moves, no region changes). */
  readonly barFocused?: boolean | undefined;
}
export type HeaderTarget =
  | {readonly kind: 'tab'; readonly id: SidebarTabId}
  | {readonly kind: 'close'; readonly id: SidebarTabId}
  | {readonly kind: 'add'}
  | {readonly kind: 'hint'}
  | {readonly kind: 'toggle'};
/** The key a control's hover fade is stored under (`FadeSet`). */
export const targetKey = (target: HeaderTarget): string => target.kind === 'tab' || target.kind === 'close' ? target.kind + ':' + target.id : target.kind;
export const sameTarget = (a: HeaderTarget | undefined, b: HeaderTarget | undefined): boolean =>
  a === b || a !== undefined && b !== undefined && a.kind === b.kind && (a.kind === 'add' || a.kind === 'toggle' || a.kind === 'hint' || a.kind === b.kind && 'id' in b && a.id === b.id);
/** A clickable span of the strip in content cells (`x0` inclusive, `x1` exclusive). */
export interface HeaderRegion {readonly x0: number; readonly x1: number; readonly target: HeaderTarget}
export interface TabHeader {
  /** The strip and the rule under it, as segments `content` cells wide (no border). */
  readonly strip: readonly SideSegment[];
  readonly rule: readonly SideSegment[];
  readonly regions: readonly HeaderRegion[];
}
const pad = (count: number): SideSegment => ({text: ' '.repeat(Math.max(0, count)), color: palette.fg});
/** The width of the toggle's click target: the icon and a cell of air on both sides. */
export const TOGGLE_SPAN = 3;

/**
 * The header in `content` cells: the active tab shows its full title (` Team × ` or ` Team ` when sole), inactive tabs show only their icon (` ≡ `, `$`) and
 * never change width: each reserves a two-cell slot for its `×`, blank until the tab or the slot is hovered (a hover shifts nothing and tabs never fade: they are frequent
 * controls). Without room for the slots only the active tab keeps one. `+` opens the tab menu, an optional muted `≡ 2/6` hint sits left of the toggle while a plan is active and the Plan
 * tab is closed, and the toggle `◨` is the last cell; row 1 draws a heavy accent rule under the active tab and a light rule elsewhere. `hover` is what the pointer
 * is over, `fade` the eased hover level 0..1 by `targetKey`, `focused` whether the sidebar has the keyboard and `focusLevel` the eased focus chrome 0..1.
 * `options.barFocused` marks the strip itself as the keyboard's owner (`use-team-sidebar.ts`): only the active tab's leading cell becomes `❯`.
 */
export function tabHeader(state: SidebarTabsState, content: number, hover?: HeaderTarget, focused = false, fade?: (key: string) => number, focusLevel?: number, options?: TabHeaderOptions): TabHeader {
  // The rule is the header's focus chrome: the hairline grey at rest, the accent while the sidebar is the focused region (`focusLevel` 0..1); the active tab's
  // segment is heavy either way. Without a focus level the active segment is the accent.
  const windowColor = accentFor(options?.windowColor);
  const ruleColor = (active: boolean): string => focusLevel === undefined ? (active ? windowColor : palette.line) : lerpColor(palette.line, windowColor, focusLevel);
  // Tabs and their `×` switch instantly; only the showcase controls (`+`, the hint, the toggle) fade.
  const level = (target: HeaderTarget): number => target.kind === 'tab' || target.kind === 'close' ? sameTarget(hover, target) ? 1 : 0 : fade ? fade(targetKey(target)) : sameTarget(hover, target) ? 1 : 0;
  const closable = state.open.length > 1;
  const addWidth = 3;
  const reveals = (id: SidebarTabId): boolean => sameTarget(hover, {kind: 'tab', id}) || sameTarget(hover, {kind: 'close', id});
  const hintText = options?.planHint && !state.open.includes('plan') ? ` ${tabIcon('plan')} ${options.planHint.done}/${options.planHint.total} ` : undefined;
  const hintWidth = hintText ? stringWidth(hintText) : 0;

  let showClose: (id: SidebarTabId) => boolean = () => closable;
  let limit = Infinity;
  const labelFor = (id: SidebarTabId): string => {
    if (id === state.active) return fit(tabTitle(id), limit === Infinity ? 99 : limit);
    return tabIcon(id);
  };
  const tabWidth = (id: SidebarTabId): number => 2 + stringWidth(labelFor(id)) + (showClose(id) ? 2 : 0);
  const total = () => state.open.reduce((sum, id) => sum + tabWidth(id), 0) + addWidth;

  const baseRoom = Math.max(0, content - TOGGLE_SPAN);
  let showHint = hintWidth > 0 && total() + hintWidth <= baseRoom;
  const room = Math.max(0, baseRoom - (showHint ? hintWidth : 0));
  if (total() > room) showClose = id => closable && id === state.active;
  if (total() > room) showClose = () => false;
  while (total() > room && limit > 3) {
    const widest = Math.max(...state.open.map(id => id === state.active ? stringWidth(tabTitle(id)) : 1));
    limit = limit === Infinity ? widest - 1 : limit - 1;
  }
  if (showHint && total() + hintWidth > baseRoom) showHint = false;
  const finalRoom = Math.max(0, baseRoom - (showHint ? hintWidth : 0));

  const strip: SideSegment[] = [], rule: SideSegment[] = [], regions: HeaderRegion[] = [];
  let x = 0;
  for (const id of state.open) {
    const active = id === state.active;
    const text = labelFor(id), close = showClose(id);
    const width = 2 + stringWidth(text) + (close ? 2 : 0);
    if (x + width > finalRoom && regions.length) break;
    const tabLevel = level({kind: 'tab', id}), closeLevel = level({kind: 'close', id});
    const shown = active || reveals(id);
    // The strip's own focus (`barFocused`): the `❯` cursor takes the active tab's leading cell, in the window colour; the label keeps its look.
    if (active && options?.barFocused === true) strip.push({text: '❯', color: windowColor, bold: true}, {text, color: palette.strong, bold: true});
    else strip.push({text: ' ' + text, ...(active ? {color: palette.strong, bold: true} : hoverStyle(tabLevel > 0, windowColor, {color: palette.muted}))});
    // The slot is always two cells; its `×` shows on the active tab and while the tab or the slot is hovered. An unrevealed slot of an inactive tab clicks as the tab.
    if (close) strip.push(shown ? {text: ' ' + CLOSE_MARK, ...hoverStyle(closeLevel > 0, windowColor, {color: active ? palette.muted : faintColor()})} : {text: '  ', color: palette.fg});
    strip.push({text: ' ', color: palette.fg});
    const closeRegion = close && shown;
    regions.push({x0: x, x1: x + width - (closeRegion ? 3 : 0), target: {kind: 'tab', id}});
    if (closeRegion) regions.push({x0: x + width - 3, x1: x + width, target: {kind: 'close', id}});
    rule.push({text: (active ? '━' : '─').repeat(width), color: ruleColor(active)});
    x += width;
  }
  if (x + addWidth <= finalRoom) {
    const over = options?.menuOpen ? 1 : level({kind: 'add'});
    strip.push({text: ' ' + ADD_MARK + ' ', color: lerpColor(faintColor(), windowColor, over), ...(over >= 0.5 ? {bold: true} : {})});
    rule.push({text: '─'.repeat(addWidth), color: ruleColor(false)});
    regions.push({x0: x, x1: x + addWidth, target: {kind: 'add'}});
    x += addWidth;
  }
  const rightUsed = TOGGLE_SPAN + (showHint ? hintWidth : 0);
  const gap = Math.max(0, content - rightUsed - x);
  if (gap > 0) strip.push(pad(gap));
  if (showHint && hintText) {
    const hintOver = level({kind: 'hint'});
    const hx0 = x + gap;
    strip.push({text: hintText, color: lerpColor(palette.muted, windowColor, hintOver), ...(hintOver >= 0.5 ? {bold: true} : {})});
    regions.push({x0: hx0, x1: hx0 + hintWidth, target: {kind: 'hint'}});
  }
  const toggleOver = level({kind: 'toggle'});
  strip.push({text: ' ' + TOGGLE_ICON + ' ', color: lerpColor(lerpColor(faintColor(), windowColor, focusLevel ?? (focused ? 1 : 0)), windowColor, toggleOver), ...(toggleOver >= 0.5 ? {bold: true} : {})});
  rule.push({text: '─'.repeat(Math.max(0, content - x)), color: ruleColor(false)});
  regions.push({x0: content - TOGGLE_SPAN, x1: content, target: {kind: 'toggle'}});
  return {strip, rule, regions};
}
/** The strip target at content column `cx`, if any. */
export const headerTargetAt = (header: TabHeader, cx: number): HeaderTarget | undefined => header.regions.find(region => cx >= region.x0 && cx < region.x1)?.target;

// ---------------------------------------------------------------------------------------------------------------------------------- + tab menu
export interface TabMenuState {
  /** Index into `SIDEBAR_TABS` highlighted by keyboard. */
  readonly selected: number;
  /** Index into `SIDEBAR_TABS` under the pointer, if any. */
  readonly hovered?: number | undefined;
}
export interface TabMenuBox {
  /** Content-relative horizontal bounds (`x0` inclusive, `x1` exclusive). */
  readonly x0: number;
  readonly x1: number;
  /** Body-relative vertical bounds (`y0 = 0`, `y1` exclusive; row 0 is immediately below the header rule). */
  readonly y0: number;
  readonly y1: number;
  readonly framed: boolean;
  /** Rows of segments, each exactly `x1 - x0` cells wide. */
  readonly rows: readonly (readonly SideSegment[])[];
  readonly itemAtRow: (bodyY: number) => number | undefined;
}
/** Initial menu selection: the first closed tab, else the active tab. */
export function initialTabMenu(tabs: SidebarTabsState): TabMenuState {
  const closed = SIDEBAR_TABS.findIndex(tab => !tabs.open.includes(tab.id));
  if (closed >= 0) return {selected: closed};
  const active = SIDEBAR_TABS.findIndex(tab => tab.id === tabs.active);
  return {selected: Math.max(0, active)};
}
/**
 * Builds the `+` popup anchored under `addX0` in content coordinates: every sidebar tab with its icon and name, `✓` on open ones, and `❯ ` + `windowColor` on the
 * selected row (never a background). Clamped horizontally inside `content`, drops its frame when `bodyRows` is too short for `SIDEBAR_TABS.length + 2`.
 */
export function buildTabMenu(tabs: SidebarTabsState, menu: TabMenuState, content: number, bodyRows: number, addX0: number, windowColor: string = accentFor(undefined)): TabMenuBox | null {
  if (bodyRows < 1 || content < 10) return null;
  const maxName = Math.max(...SIDEBAR_TABS.map(tab => stringWidth(tab.title)));
  const framed = bodyRows >= SIDEBAR_TABS.length + 2;
  const chrome = framed ? 2 : 0; // left & right `│`
  // Inner row: ` ❯ ◊ Changes  ✓ ` => 1 + 2 + 2 + maxName + 2 + 1 + 1 = maxName + 9
  const width = Math.min(content, maxName + 9 + chrome);
  const inner = Math.max(8, width - chrome);
  const nameRoom = Math.max(1, inner - 8); // 1 lead + 2 cursor + 2 icon + 1 gap + 1 check + 1 trail
  const x0 = Math.max(0, Math.min(content - width, addX0));
  const shown = Math.min(SIDEBAR_TABS.length, framed ? SIDEBAR_TABS.length : bodyRows);
  const start = Math.max(0, Math.min(SIDEBAR_TABS.length - shown, menu.selected - shown + 1));
  const rows: SideSegment[][] = [];
  if (framed) rows.push([{text: '╭' + '─'.repeat(inner) + '╮', color: palette.line}]);
  for (let offset = 0; offset < shown; offset++) {
    const index = start + offset, tab = SIDEBAR_TABS[index]!;
    const selected = index === menu.selected, hovered = index === menu.hovered && !selected;
    const isOpen = tabs.open.includes(tab.id);
    const label = fit(tab.title, nameRoom);
    const fill = Math.max(1, inner - 7 - stringWidth(label));
    const line: SideSegment[] = [];
    if (framed) line.push({text: '│', color: palette.line});
    line.push({text: ' ', color: palette.fg});
    line.push(selected ? {text: '❯ ', color: windowColor, bold: true} : {text: '  ', color: palette.fg});
    line.push({text: tab.icon + ' ', color: selected || hovered ? windowColor : palette.muted, ...(selected ? {bold: true} : {})});
    line.push({text: label, color: selected ? windowColor : hovered ? palette.strong : palette.fg, ...(selected || hovered ? {bold: true} : {})});
    line.push({text: ' '.repeat(fill), color: palette.fg});
    line.push({text: isOpen ? '✓' : ' ', color: isOpen ? palette.success : palette.fg, ...(selected && isOpen ? {bold: true} : {})});
    line.push({text: ' ', color: palette.fg});
    if (framed) line.push({text: '│', color: palette.line});
    rows.push(line);
  }
  if (framed) rows.push([{text: '╰' + '─'.repeat(inner) + '╯', color: palette.line}]);
  const itemAtRow = (bodyY: number): number | undefined => {
    const local = framed ? bodyY - 1 : bodyY;
    return local >= 0 && local < shown ? start + local : undefined;
  };
  return {x0, x1: x0 + width, y0: 0, y1: rows.length, framed, rows, itemAtRow};
}

/** Slices styled segments to display columns `[from, to)` and pads to `to - from` cells; wide characters straddling a cut become spaces so columns never drift. */
function sliceSegments(segments: readonly SideSegment[], from: number, to: number): SideSegment[] {
  const want = Math.max(0, to - from);
  if (want === 0) return [];
  const out: SideSegment[] = [];
  let col = 0, emitted = 0;
  for (const segment of segments) {
    const segWidth = stringWidth(segment.text);
    if (col + segWidth <= from) {col += segWidth; continue;}
    if (col >= to) break;
    if (col >= from && col + segWidth <= to) {
      out.push(segment); col += segWidth; emitted += segWidth; continue;
    }
    const {clock: _clock, ...base} = segment;
    let chunk = '';
    for (const {segment: g} of graphemes.segment(segment.text)) {
      const w = stringWidth(g);
      if (col + w <= from) {col += w; continue;}
      if (col >= to) break;
      if (col < from || col + w > to) {
        const overlap = Math.min(col + w, to) - Math.max(col, from);
        if (overlap > 0) {
          if (chunk) {out.push({...base, text: chunk}); chunk = '';}
          out.push({text: ' '.repeat(overlap), color: palette.fg});
          emitted += overlap;
        }
      } else {
        chunk += g;
        emitted += w;
      }
      col += w;
    }
    if (chunk) out.push({...base, text: chunk});
  }
  if (emitted < want) out.push({text: ' '.repeat(want - emitted), color: palette.fg});
  return out;
}

/** Overlays `box` onto painted sidebar body lines (each `width` cells wide, content starting at `contentX`), keeping border and cells outside the box intact. */
export function overlayTabMenu(lines: readonly (readonly SideSegment[])[], box: TabMenuBox, width: number, contentX: number): SideSegment[][] {
  const start = contentX + box.x0, end = Math.min(width, contentX + box.x1);
  return lines.map((line, y) => {
    if (y < box.y0 || y >= box.y1) return [...line];
    const row = box.rows[y - box.y0]!;
    return [...sliceSegments(line, 0, start), ...sliceSegments(row, 0, end - start), ...sliceSegments(line, end, width)];
  });
}

export interface TabMenuKey {readonly up?: boolean; readonly down?: boolean; readonly home?: boolean; readonly end?: boolean; readonly enter?: boolean; readonly escape?: boolean; readonly toggle?: boolean}
export interface TabMenuPointer {readonly cx: number; readonly bodyY: number; readonly action: 'press' | 'move' | 'wheel_up' | 'wheel_down'}
export interface TabMenuStep {readonly menu: TabMenuState | undefined; readonly choose?: SidebarTabId | undefined; readonly consumed: boolean}

export function stepTabMenuKey(menu: TabMenuState, key: TabMenuKey): TabMenuStep {
  const last = SIDEBAR_TABS.length - 1;
  if (key.escape || key.toggle) return {menu: undefined, consumed: true};
  if (key.up) return {menu: {...menu, selected: Math.max(0, menu.selected - 1), hovered: undefined}, consumed: true};
  if (key.down) return {menu: {...menu, selected: Math.min(last, menu.selected + 1), hovered: undefined}, consumed: true};
  if (key.home) return {menu: {...menu, selected: 0, hovered: undefined}, consumed: true};
  if (key.end) return {menu: {...menu, selected: last, hovered: undefined}, consumed: true};
  if (key.enter) return {menu: undefined, choose: SIDEBAR_TABS[menu.selected]!.id, consumed: true};
  return {menu, consumed: true};
}

export function stepTabMenuMouse(menu: TabMenuState, box: TabMenuBox, pointer: TabMenuPointer): TabMenuStep {
  const last = SIDEBAR_TABS.length - 1;
  if (pointer.action === 'wheel_up' || pointer.action === 'wheel_down') {
    const selected = Math.max(0, Math.min(last, menu.selected + (pointer.action === 'wheel_down' ? 1 : -1)));
    return {menu: selected === menu.selected && menu.hovered === undefined ? menu : {selected, hovered: undefined}, consumed: true};
  }
  const inside = pointer.cx >= box.x0 && pointer.cx < box.x1 && pointer.bodyY >= box.y0 && pointer.bodyY < box.y1;
  const item = inside ? box.itemAtRow(pointer.bodyY) : undefined;
  if (pointer.action === 'move') return {menu: item === menu.hovered ? menu : {...menu, hovered: item}, consumed: true};
  if (!inside) return {menu: undefined, consumed: true};
  if (item === undefined) return {menu, consumed: true};
  return {menu: undefined, choose: SIDEBAR_TABS[item]!.id, consumed: true};
}

