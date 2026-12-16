import type {PickerItem, SessionRow} from '../../runtime/command-surface.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {planGroupHeader} from '../components/group-header.js';
import type {OverlaySegment as Seg} from '../components/hover-tooltip.js';
import {scrollThumb} from '../components/scroll-thumb.js';
import {planSplitPane} from '../components/split-pane.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {dimmed, lerpColor} from './hover-fade.js';

export const scopes = ['All', 'Open', 'Waiting', 'Pinned', 'History'] as const;
export type Scope = typeof scopes[number];
const badge = {approval: 'Approval', question: 'Question', running: 'Running', open: 'Open', history: 'Saved', new: 'Ctrl+N'};
const needsInput = (state: SessionRow['state']) => state === 'approval' || state === 'question';
export const pinHint = (item: PickerItem) => item.session?.pinned ? 'Unpin · s' : 'Pin to top · s';
export const sessionIdLabel = (detail: string) => 'ID ' + (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(detail) ? detail.slice(0, 8) : detail);

function dayStart(now: number, daysAgo: number) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysAgo).getTime();
}

/** Group by local calendar boundaries (including DST), preserving catalog order within a group. */
export function sessionList(items: readonly PickerItem[], scope: Scope, query: string, now = Date.now()) {
  const counts = {All: 0, Open: 0, Waiting: 0, Pinned: 0, History: 0};
  const groups: Record<string, PickerItem[]> = {PINNED: [], TODAY: [], YESTERDAY: [], 'THIS WEEK': [], EARLIER: []};
  const today = dayStart(now, 0), yesterday = dayStart(now, 1), monday = dayStart(now, (new Date(now).getDay() + 6) % 7);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let create: PickerItem | undefined;
  for (const item of items) {
    if (!item.session) continue;
    const {state, pinned, updated} = item.session;
    if (state === 'new') {create = item; continue;}
    if (terms.length) {
      const text = [item.label, item.detail, badge[state]].join(' ').toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
    }
    const group = state === 'history' ? 'History' : 'Open';
    counts.All++;
    counts[group]++;
    if (needsInput(state)) counts.Waiting++;
    if (pinned) counts.Pinned++;
    if (scope !== 'All' && scope !== group && !(scope === 'Waiting' && needsInput(state)) && !(scope === 'Pinned' && pinned)) continue;
    const time = updated ?? now;
    const name = pinned ? 'PINNED' : time >= today ? 'TODAY' : time >= yesterday ? 'YESTERDAY' : time >= monday ? 'THIS WEEK' : 'EARLIER';
    groups[name]!.push(item);
  }
  const matches: PickerItem[] = [];
  const headers = new Map<number, {label: string; count: number}>();
  for (const [label, rows] of Object.entries(groups)) {
    if (!rows.length) continue;
    headers.set(matches.length, {label, count: rows.length});
    for (const row of rows) matches.push(row);
  }
  return {matches, counts, create, headers, today, showNew: !!create && !terms.length};
}

function dateLabel(value: number, today: number) {
  const d = new Date(value), pad = (n: number) => String(n).padStart(2, '0');
  return value >= today ? pad(d.getHours()) + ':' + pad(d.getMinutes()) :
    d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

export type SessionHit = {region: Region} & (
  | {kind: 'scope'; scope: Scope}
  | {kind: 'search'}
  | {kind: 'open' | 'pin'; item: PickerItem; index: number}
);

export function sessionLayout({panes, top, height, padding, scope, list, index, current, accent, pointer,
  rightLevel, searchLabel, empty, canPin}: {
  panes: ReturnType<typeof planSplitPane>; top: number; height: number; padding: number; scope: Scope;
  list: ReturnType<typeof sessionList>; index: number; current: string | undefined; accent: string; pointer: Pointer | null;
  rightLevel: number; searchLabel: string; empty: string; canPin: boolean;
}) {
  const {matches, counts, headers, create, today, showNew} = list;
  const {divider, right, leftDimmed, rightDimmed, tier} = panes;
  const compact = tier === 'compact', split = !!divider;
  const x0 = split ? right!.x0 : padding, x1 = (right?.x1 ?? padding) - padding;
  const hits: SessionHit[] = [];
  const rows: Seg[][] = Array.from({length: height}, () => []);
  function hit(target: SessionHit) {
    hits.push(target);
    return inRegion(pointer, target.region);
  }
  const span = (row: number, x = x0, end = x1) => ({y: top + row, x0: x, x1: end});
  const tone = (color: string, level: number) => lerpColor(dimmed(color), color, level);
  function paint(row: number, parts: Seg[], left = false) {
    const line = rows[row];
    if (!line) return;
    const start = left ? padding : x0;
    const used = line.reduce((n, seg) => n + displayWidth(seg.text), 0);
    if (start > used) line.push({text: ' '.repeat(start - used)});
    for (const part of parts) line.push(split && part.color ?
      {...part, color: tone(part.color, left ? 1 - rightLevel : rightLevel)} : part);
  }
  const heading = (label: string, active: boolean, width: number) =>
    planGroupHeader({label, active, width, windowColor: accent}).segments;
  if (divider) {
    paint(0, heading('SCOPES', !leftDimmed, divider.col - padding), true);
    scopes.forEach((name, i) => {
      const at = 2 + i, active = name === scope;
      const hovered = hit({kind: 'scope', scope: name, region: span(at, padding, divider.col - 1)});
      const look = selectionLook({selected: active && !leftDimmed, hovered, windowColor: accent});
      const marker = active ? accent : palette.muted;
      paint(at, [{text: look.lead, color: look.leadColor}, {text: active ? '● ' : '○ ', color: marker},
        {text: name, color: look.color, bold: look.bold}, {text: ' ' + counts[name], color: marker}], true);
    });
    for (const line of rows) {
      const cells = line.reduce((n, seg) => n + displayWidth(seg.text), 0);
      line.push({text: ' '.repeat(Math.max(0, divider.col - cells)) + divider.text, color: divider.color});
    }
    paint(0, heading('SESSIONS', !rightDimmed, x1 - x0));
  }
  const searchRow = Number(split);
  const hovered = hit({kind: 'search', region: span(searchRow)});
  paint(searchRow, [{text: searchLabel, color: hovered ? accent : palette.muted, bold: hovered}]);
  const afterNew = searchRow + 1 + Number(showNew);
  const listY = afterNew + Number(showNew && !compact && matches.length > 0 && height - afterNew >= 4);
  const capacity = Math.max(0, height - listY);
  const content = compact ? 1 : 2, card = compact ? 1 : 3;
  // The last card needs no trailing separator, even when it ends exactly at the bottom.
  const total = matches.length ? (matches.length - 1) * card + content + headers.size : 0;
  const starts = [...headers.keys()];
  const selectedRow = index * card + starts.filter(i => i <= index).length;
  const target = Math.max(0, Math.min(total - capacity, selectedRow - Math.floor((capacity - content) / 2)));
  // Jump directly to the group containing the top line, then align to a whole card.
  const group = starts.findLastIndex((i, n) => i * card + n <= target);
  const start = Math.max(starts[group] ?? 0, Math.ceil((target - group - 1) / card));
  const firstRow = start * card + group + 1;
  const offset = starts[group] === start && target < firstRow ? firstRow - 1 : firstRow;
  const thumb = scrollThumb({rows: capacity, offset, total});
  const width = x1 - x0 - Number(!!thumb.length);
  function drawItem(i: number, at: number) {
    const item = i < 0 ? create! : matches[i]!, session = item.session!, {state, pinned, updated} = session;
    const active = !rightDimmed && index === i;
    const pin = state !== 'new' && canPin && hit({kind: 'pin', item, index: i, region: span(at, x0 + 2, x0 + 3)});
    const title = hit({kind: 'open', item, index: i, region: span(at)});
    const meta = !compact && state !== 'new' && hit({kind: 'open', item, index: i, region: span(at + 1)});
    const look = selectionLook({selected: active, hovered: !pin && (title || meta), windowColor: accent});
    const lead = {text: look.lead, color: look.leadColor};
    if (state === 'new') {
      paint(at, [lead, {text: '+ New session', color: accent, bold: look.bold}]);
      return;
    }
    const highlighted = active || title || meta;
    const star = pinned ? '★' : canPin && highlighted ? '☆' : ' ';
    const detailColor = !compact && highlighted ? palette.fg : palette.muted;
    const status = needsInput(state) ? palette.warning : state === 'running' ? palette.success : detailColor;
    const fields = [item.id === current && 'Current', updated !== undefined && dateLabel(updated, today), item.detail && sessionIdLabel(item.detail)].filter(Boolean);
    const suffix = compact ? '  ' + badge[state] : '';
    paint(at, [lead, {text: star + ' ', color: pinned ? accent : palette.muted, bold: pin},
      {text: clipEllipsis(item.label, width - 4 - displayWidth(suffix)), color: look.color, bold: look.bold}, {text: suffix, color: status}]);
    if (!compact) paint(at + 1, [{text: '    ' + badge[state], color: status},
      {text: fields.length ? ' · ' + clipEllipsis(fields.join(' · '), width - 7 - badge[state].length) : '', color: detailColor}]);
  }
  if (showNew) drawItem(-1, searchRow + 1);
  if (!matches.length) paint(listY, [{text: clipEllipsis(empty, width), color: palette.muted}]);
  let at = listY, visible = 0;
  for (let i = start; i < matches.length; i++) {
    const header = headers.get(i);
    const showHeader = !!header && (i !== start || i * card + starts.indexOf(i) >= offset);
    if (at + content + Number(showHeader) > height) break;
    if (showHeader) paint(at++, planGroupHeader({...header, width, windowColor: accent}).segments);
    drawItem(i, at);
    visible++;
    at += card;
  }
  thumb.forEach((cell, i) => {
    const line = rows[listY + i]!;
    const used = line.reduce((n, seg) => n + displayWidth(seg.text), 0);
    line.push({text: ' '.repeat(Math.max(0, x1 - used - 1)) + cell.text, color: cell.color});
  });
  return {rows, hits, bounds: {x0, x1, y0: top, y1: top + height}, searchRow, page: Math.max(1, visible)};
}
