// The tab bar over a multi-question form: one tab per question (its `header`), then Submit, with ← / → at the ends.
// The selected tab takes the window colour (`windowColor`), like every selection; the ☐/☒/✔ markers are answer state and stay. It returns one row of segments plus the column range of every clickable tab; the hosts route clicks to `jump`.
import stringWidth from 'string-width';
import {accentFor} from '../appearance/accent.js';
import {litRuleSegments, TAB_HOVER_INTENSITY, TAB_SPECULAR_SPREAD, type RuleLight} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {clipLine, safeText} from '../terminal/text.js';
import {tabNavigation} from '../components/tab-row.js';

export interface QuestionTab {readonly header: string; readonly answered: boolean}
/** What the tab bar does with the key: enter it from the content's top row, leave it, or step through its tabs. */
export type QuestionTabStep = ReturnType<typeof tabNavigation>;
interface NavigationKey {
  upArrow?: boolean; downArrow?: boolean; leftArrow?: boolean; rightArrow?: boolean; return?: boolean;
  ctrl?: boolean; meta?: boolean; shift?: boolean;
}
/**
 * Which tab the question page's bar owns, using the shared `tabNavigation` contract: ↑ on the content's first row
 * reaches the bar, ↓ or Enter returns to the content, and ← / → change question only while the bar has the keyboard.
 * A bar that is not drawn is never focused, and a modified key stays with the content (body scroll, newline, word jump).
 */
export function questionTabNavigation(key: NavigationKey, focused: boolean, atTop: boolean): QuestionTabStep {
  if (key.ctrl || key.meta || key.shift) return undefined;
  return tabNavigation(key, focused, atTop);
}
/** A clickable range on a row: columns `start` (inclusive) to `end` (exclusive) jump to tab `index` (the question count is Submit). */
export interface RowTarget {readonly start: number; readonly end: number; readonly index: number}
interface Segment {text: string; color: string; bold?: boolean}
export interface TabSpan {readonly x0: number; readonly x1: number}

const SUBMIT = 'Submit', GAP = '   ';

/** Tabs that fit `width`, widening around `current` one side at a time; cut tabs become `…` at that end. */
function window(widths: readonly number[], current: number, room: number): [number, number] {
  let lo = current, hi = current, used = widths[current] ?? 0;
  for (let grew = true; grew;) {
    grew = false;
    for (const side of [1, -1] as const) {
      const next = side > 0 ? hi + 1 : lo - 1;
      if (next < 0 || next >= widths.length) continue;
      const cost = widths[next]! + GAP.length;
      if (used + cost > room) continue;
      used += cost; grew = true;
      if (side > 0) hi = next; else lo = next;
    }
  }
  return [lo, hi];
}

/** `focused` marks the active tab with the `❯ ` cursor of the shared strip; the row recalculates its hits together with the marker. */
export function tabBarRow(tabs: readonly QuestionTab[], current: number, width: number, windowColor?: string, hoveredX?: number, focused = false): {
  segments: Segment[];
  targets: RowTarget[];
  activeSpan?: TabSpan | undefined;
  hoveredSpan?: TabSpan | undefined;
  lights: readonly RuleLight[];
} {
  const accent = accentFor(windowColor), total = tabs.length, allAnswered = tabs.every(tab => tab.answered);
  const items = [...tabs.map((tab, index) => ({marker: tab.answered ? '☒' : '☐', label: safeText(tab.header), index, done: tab.answered})),
    {marker: '✔', label: SUBMIT, index: total, done: allAnswered}];
  const at = Math.max(0, Math.min(total, current));
  const prev = at > 0, next = at < total;
  // ' ← ' and ' →' frame the tabs; `…` marks tabs cut on either side. The cursor of a focused bar takes two more cells.
  const room = Math.max(1, width - 6 - 4 - (focused ? 2 : 0));
  const widths = items.map(item => stringWidth(item.marker + ' ' + item.label));
  const [lo, hi] = window(widths, at, room);
  const segments: Segment[] = [], targets: RowTarget[] = [];
  let column = 0;
  let activeSpan: TabSpan | undefined;
  let hoveredSpan: TabSpan | undefined;
  const push = (text: string, color: string, bold = false, index?: number) => {
    if (index !== undefined) targets.push({start: column, end: column + stringWidth(text), index});
    segments.push({text, color, ...bold ? {bold} : {}}); column += stringWidth(text);
  };
  push(' ', palette.muted);
  push('←', prev ? palette.fg : palette.line, false, prev ? at - 1 : undefined);
  push(' ', palette.muted);
  if (lo > 0) push('… ', palette.muted);
  for (let index = lo; index <= hi; index++) {
    const item = items[index]!, active = index === at;
    if (index > lo) push(GAP, palette.muted);
    const start = column;
    if (active && focused) push('❯ ', accent, true);
    const labelText = clipLine(item.label, Math.max(1, room));
    const end = column + stringWidth(item.marker + ' ') + stringWidth(labelText);
    const hovered = !active && hoveredX !== undefined && hoveredX >= start && hoveredX < end;
    const markerColor = active ? accent : item.done ? palette.success : palette.muted;
    const labelColor = active || hovered ? accent : item.done ? palette.fg : palette.muted;
    push(item.marker + ' ', markerColor, active);
    push(labelText, labelColor, active || hovered);
    targets.push({start, end: column, index: item.index});
    if (active && column > start) activeSpan = {x0: start, x1: column};
    else if (hovered && column > start) hoveredSpan = {x0: start, x1: column};
  }
  if (hi < items.length - 1) push(' …', palette.muted);
  push(' ', palette.muted);
  push('→', next ? palette.fg : palette.line, false, next ? at + 1 : undefined);
  const lights: RuleLight[] = [];
  if (activeSpan) lights.push({x0: activeSpan.x0, x1: activeSpan.x1, intensity: 1});
  if (hoveredSpan) lights.push({x0: hoveredSpan.x0, x1: hoveredSpan.x1, intensity: TAB_HOVER_INTENSITY});
  return {segments, targets, ...(activeSpan ? {activeSpan} : {}), ...(hoveredSpan ? {hoveredSpan} : {}), lights};
}

/** The tab bar between two hairlines: the three header rows of a tabbed question or review page, with a tactile specular bottom rail. */
export function tabHeaderRows(tabs: readonly QuestionTab[], current: number, width: number, windowColor?: string, hoveredX?: number, focused = false) {
  const bar = tabBarRow(tabs, current, width, windowColor, hoveredX, focused);
  const span = Math.max(1, width);
  const topRule = {segments: [{text: '─'.repeat(span), color: palette.line}]};
  const bottomRule = {
    segments: litRuleSegments({width: span, color: accentFor(windowColor), baseColor: palette.line, lights: bar.lights, spread: TAB_SPECULAR_SPREAD}),
    tabLights: bar.lights,
  };
  return [topRule, {segments: bar.segments, targets: bar.targets}, bottomRule];
}
