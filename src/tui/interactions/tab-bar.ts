// The tab bar over a multi-question form: one tab per question (its `header`), then Submit, with ← / → at the ends.
// The selected tab takes the window colour (`windowColor`), like every selection; the ☐/☒/✔ markers are answer state and stay. It returns one row of segments plus the column range of every clickable tab; the hosts route clicks to `jump`.
import stringWidth from 'string-width';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import {clipLine, safeText} from '../terminal/text.js';

export interface QuestionTab {readonly header: string; readonly answered: boolean}
/** A clickable range on a row: columns `start` (inclusive) to `end` (exclusive) jump to tab `index` (the question count is Submit). */
export interface RowTarget {readonly start: number; readonly end: number; readonly index: number}
interface Segment {text: string; color: string; bold?: boolean}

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

export function tabBarRow(tabs: readonly QuestionTab[], current: number, width: number, windowColor?: string): {segments: Segment[]; targets: RowTarget[]} {
  const accent = accentFor(windowColor), total = tabs.length, allAnswered = tabs.every(tab => tab.answered);
  const items = [...tabs.map((tab, index) => ({marker: tab.answered ? '☒' : '☐', label: safeText(tab.header), index, done: tab.answered})),
    {marker: '✔', label: SUBMIT, index: total, done: allAnswered}];
  const at = Math.max(0, Math.min(total, current));
  const prev = at > 0, next = at < total;
  // ' ← ' and ' →' frame the tabs; `…` marks tabs cut on either side.
  const room = Math.max(1, width - 6 - 4);
  const widths = items.map(item => stringWidth(item.marker + ' ' + item.label));
  const [lo, hi] = window(widths, at, room);
  const segments: Segment[] = [], targets: RowTarget[] = [];
  let column = 0;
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
    const markerColor = active ? accent : item.done ? palette.success : palette.muted;
    const labelColor = active ? accent : item.done ? palette.fg : palette.muted;
    const start = column;
    push(item.marker + ' ', markerColor, active);
    push(clipLine(item.label, Math.max(1, room)), labelColor, active);
    targets.push({start, end: column, index: item.index});
  }
  if (hi < items.length - 1) push(' …', palette.muted);
  push(' ', palette.muted);
  push('→', next ? palette.fg : palette.line, false, next ? at + 1 : undefined);
  return {segments, targets};
}

/** The tab bar between two hairlines: the three header rows of a tabbed question or review page. */
export function tabHeaderRows(tabs: readonly QuestionTab[], current: number, width: number, windowColor?: string) {
  const bar = tabBarRow(tabs, current, width, windowColor);
  const rule = () => ({segments: [{text: '─'.repeat(Math.max(1, width)), color: palette.line}]});
  return [rule(), {segments: bar.segments, targets: bar.targets}, rule()];
}
