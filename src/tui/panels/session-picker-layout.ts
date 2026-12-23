import type {PickerItem, SessionRow, WorkspaceBrowser} from '../../runtime/command-surface.js';
import {selectionLook} from '../appearance/selection.js';
import {palette} from '../appearance/theme.js';
import {planGroupHeader} from '../components/group-header.js';
import type {OverlaySegment as Seg} from '../components/hover-tooltip.js';
import type {Draft} from '../input/editor.js';
import {titleLine} from '../input/title-editor.js';
import {scrollThumb} from '../components/scroll-thumb.js';
import {planSplitPane} from '../components/split-pane.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {dimmed, lerpColor} from './hover-fade.js';

export const scopes = ['All', 'Running', 'Waiting', 'Pinned'] as const;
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
  const counts = {All: 0, Running: 0, Waiting: 0, Pinned: 0};
  const groups: Record<string, PickerItem[]> = {PINNED: [], TODAY: [], YESTERDAY: [], 'THIS WEEK': [], EARLIER: []};
  const today = dayStart(now, 0), yesterday = dayStart(now, 1), monday = dayStart(now, (new Date(now).getDay() + 6) % 7);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let create: PickerItem | undefined;
  for (const item of items) {
    if (!item.session) continue;
    const {state, pinned, updated} = item.session;
    if (state === 'new') {create = item; continue;}
    if (terms.length) {
      const text = [item.label, item.detail, item.session.workspaceName, badge[state]].join(' ').toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
    }
    const running = item.session.running ?? (state === 'running' || needsInput(state));
    counts.All++;
    if (running) counts.Running++;
    if (needsInput(state)) counts.Waiting++;
    if (pinned) counts.Pinned++;
    if (scope !== 'All' && !(scope === 'Running' && running) && !(scope === 'Waiting' && needsInput(state)) && !(scope === 'Pinned' && pinned)) continue;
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
  | {kind: 'workspace'; index: number}
  | {kind: 'search' | 'cycle'}
  | {kind: 'open' | 'pin'; item: PickerItem; index: number}
);

export function sessionLayout({panes, top, height, padding, scope, list, index, current, accent, pointer,
  rightLevel, searchLabel, showSearch, empty, canPin, browser, workspaceIndex = 0, addLabel, columns, rename, stripFocused}: {
  showSearch?: boolean;
  /** The scope strip owns the arrows: its active scope is underlined, with no shift of the hit regions. */
  stripFocused?: boolean | undefined;
  rename?: {id: string; draft: Draft; workspace?: boolean} | undefined;
  browser?: WorkspaceBrowser | undefined; workspaceIndex?: number; addLabel?: string | undefined; columns?: number;
  panes: ReturnType<typeof planSplitPane>; top: number; height: number; padding: number; scope: Scope;
  list: ReturnType<typeof sessionList>; index: number; current: string | undefined; accent: string; pointer: Pointer | null;
  rightLevel: number; searchLabel: string; empty: string; canPin: boolean;
}) {
  const {matches, counts, create, today, showNew} = list;
  const headers = panes.tier === 'compact' ? new Map<number, {label: string; count: number}>() : list.headers;
  const {divider, right, leftDimmed, rightDimmed, tier} = panes;
  const floor = tier === 'floor', compact = tier === 'compact' || floor, split = !!divider;
  const x0 = split ? right!.x0 : padding, x1 = (right?.x1 ?? columns ?? padding) - padding;
  const hits: SessionHit[] = [];
  const rows: Seg[][] = Array.from({length: height}, () => []);
  let caret: Pointer | undefined;
  function titleCell(item: PickerItem, row: number, width: number, look: ReturnType<typeof selectionLook>): Seg {
    if (rename?.workspace || rename?.id !== item.id) return {text: clipEllipsis(item.label, width), color: look.color, bold: look.bold};
    const line = titleLine(rename.draft, width);
    caret = {x: x0 + 4 + line.column, y: top + row};
    return line.selected ? {text: line.text, color: palette.selectionFg, bg: palette.selectionBg} : {text: line.text, color: accent, bold: true};
  }
  function hit(target: SessionHit) {
    hits.push(target);
    return inRegion(pointer, target.region);
  }
  const span = (row: number, x = x0, end = x1) => ({y: top + row, x0: x, x1: end});
  const tone = (color: string, level: number) => level === 1 ? color : lerpColor(dimmed(color), color, level);
  function paint(row: number, parts: Seg[], left = false) {
    const line = rows[row];
    if (!line) return;
    const start = left ? padding : x0;
    const used = line.reduce((n, seg) => n + displayWidth(seg.text), 0);
    if (start > used) line.push({text: ' '.repeat(start - used)});
    for (const part of parts) line.push(!left && browser?.loading && part.color ? {...part, color: dimmed(part.color)} : split && part.color ?
      {...part, color: tone(part.color, left ? 1 - rightLevel : .7 + .3 * rightLevel)} : part);
  }
  const heading = (label: string, active: boolean, width: number) =>
    planGroupHeader({label, active, width, windowColor: accent}).segments;
  const bounds = {x0, x1, y0: top, y1: top + height};
  const workspace = browser?.workspaces.find(w => w.key === browser.selected);
  if (browser && (split || rightDimmed)) {
    const room = (divider ? divider.col - 1 : x1) - padding;
    const first = split ? 2 : 0;
    const capacity = Math.max(1, height - first - 1);
    const start = Math.max(0, Math.min(browser.workspaces.length - capacity, workspaceIndex - Math.floor(capacity / 2)));
    if (split) paint(0, heading('WORKSPACES', !leftDimmed, room), true);
    for (let i = start; i < Math.min(start + capacity, browser.workspaces.length); i++) {
      const entry = browser.workspaces[i]!, at = first + i - start;
      const hovered = hit({kind: 'workspace', index: i, region: span(at, padding, padding + room)});
      const look = selectionLook({selected: !leftDimmed && i === workspaceIndex, hovered, windowColor: accent});
      const muted = entry.state === 'missing' || entry.state === 'history-only';
      const badges: Seg[] = [];
      if (entry.state === 'missing') badges.push({text: ' Missing', color: palette.muted});
      else if (entry.state === 'history-only' && entry.path) badges.push({text: ' History only', color: palette.muted});
      else {
        if (entry.running) badges.push({text: ' ' + entry.running + '▶', color: palette.success});
        if (entry.waiting) badges.push({text: ' ' + entry.waiting + '!', color: palette.warning});
      }
      const prefix = entry.state === 'all' ? '' : (entry.key === browser.current ? '● ' : '○ ') + (entry.pinned ? '★ ' : '');
      const available = room - 2 - displayWidth(prefix) - badges.reduce((n, b) => n + displayWidth(b.text), 0);
      if (rename?.workspace && rename.id === entry.key) {
        const line = titleLine(rename.draft, room - 2 - displayWidth(prefix));
        caret = {x: padding + 2 + displayWidth(prefix) + line.column, y: top + at};
        paint(at, [{text: look.lead, color: look.leadColor}, {text: prefix, color: look.color},
          line.selected ? {text: line.text, color: palette.selectionFg, bg: palette.selectionBg} :
            {text: line.text, color: accent, bold: true}], true);
        continue;
      }
      const label = clipEllipsis(entry.name, Math.max(0, available));
      paint(at, [{text: look.lead, color: look.leadColor},
        {text: prefix + label, color: muted && !hovered ? palette.muted : look.color, bold: look.bold},
        {text: ' '.repeat(Math.max(0, available - displayWidth(label)))}, ...badges], true);
    }
    const i = browser.workspaces.length, at = height - 1;
    const hovered = hit({kind: 'workspace', index: i, region: span(at, padding, padding + room)});
    const look = selectionLook({selected: !leftDimmed && i === workspaceIndex, hovered, windowColor: accent});
    paint(at, [{text: look.lead, color: look.leadColor}, {text: clipEllipsis(addLabel ?? '+ Add workspace…', room - 2), color: accent, bold: look.bold}], true);
    if (!split) return {rows, hits, bounds, caret, searchRow: 0, page: capacity};
  }
  if (divider) {
    for (const line of rows) {
      const cells = line.reduce((n, seg) => n + displayWidth(seg.text), 0);
      line.push({text: ' '.repeat(Math.max(0, divider.col - cells)) + divider.text, color: divider.color});
    }
    paint(0, heading('SESSIONS' + (workspace ? ' · ' + workspace.name : ''), !rightDimmed, x1 - x0));
  }
  const strip = Number(split);
  if (browser && !floor) {
    const labels = scopes.map(name => name + ' ' + counts[name]);
    const focus = {...(stripFocused ? {underline: true} : {})};
    if (compact || displayWidth(labels.join(' | ')) > x1 - x0) {
      const text = scope + '▾ ' + counts[scope];
      const hover = hit({kind: 'cycle', region: span(strip, x0, x0 + displayWidth(text))});
      paint(strip, [{text, color: accent, bold: hover, ...focus}]);
    } else {
      let x = x0;
      const parts: Seg[] = [];
      scopes.forEach((name, i) => {
        if (i) {parts.push({text: ' | ', color: palette.line}); x += 3;}
        const text = labels[i]!, end = x + displayWidth(text);
        const hover = hit({kind: 'scope', scope: name, region: span(strip, x, end)});
        parts.push({text, color: hover || name === scope ? accent : palette.muted, bold: hover || name === scope,
          ...(name === scope ? focus : {})});
        x = end;
      });
      paint(strip, parts);
    }
  }
  const searchRow = floor ? 0 : strip + Number(!!browser);
  if (!floor || showSearch) {
    const hovered = hit({kind: 'search', region: span(searchRow)});
    paint(searchRow, [{text: searchLabel, color: hovered ? accent : palette.muted, bold: hovered}]);
  }
  if (floor) {
    const offset = Number(!!showSearch), capacity = height - offset;
    const start = Math.max(0, Math.min(matches.length - capacity, index - Math.floor(capacity / 2)));
    for (let i = start; i < Math.min(matches.length, start + capacity); i++) {
      const item = matches[i]!, state = item.session!.state;
      const at = i - start + offset;
      const hovered = hit({kind: 'open', item, index: i, region: span(at)});
      const look = selectionLook({selected: index === i, hovered, windowColor: accent});
      paint(at, [{text: look.lead, color: look.leadColor},
        {text: '● ', color: needsInput(state) ? palette.warning : state === 'running' ? palette.success : palette.muted},
        titleCell(item, at, x1 - x0 - 4, look)]);
    }
    if (!matches.length) paint(offset, [{text: clipEllipsis(empty, x1 - x0), color: palette.muted}]);
    return {rows, hits, bounds, caret, searchRow, page: Math.max(1, capacity)};
  }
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
    const pin = !item.disabled && state !== 'new' && canPin && hit({kind: 'pin', item, index: i, region: span(at, x0 + 2, x0 + 3)});
    const title = hit({kind: 'open', item, index: i, region: span(at)});
    const meta = !compact && state !== 'new' && hit({kind: 'open', item, index: i, region: span(at + 1)});
    const look = selectionLook({selected: active, hovered: !pin && (title || meta), windowColor: accent});
    const lead = {text: look.lead, color: look.leadColor};
    if (state === 'new') {
      paint(at, [lead, {text: clipEllipsis(workspace ? '+ New session in ' + workspace.name : '+ New session', width - 2), color: accent, bold: look.bold}]);
      return;
    }
    const highlighted = active || title || meta;
    const star = pinned ? '★' : !item.disabled && canPin && highlighted ? '☆' : ' ';
    const detailColor = !compact && highlighted ? palette.fg : palette.muted;
    const status = item.disabled || needsInput(state) ? palette.warning : state === 'running' ? palette.success : detailColor;
    const fields = [item.id === current && 'Current', updated !== undefined && dateLabel(updated, today), item.detail && sessionIdLabel(item.detail)].filter(Boolean);
    const project = session.workspaceName ? clipEllipsis(session.workspaceName, Math.max(5, Math.floor(width / 3))) : '';
    const suffix = compact ? '  ' + (project ? project + ' · ' : '') + (item.disabled ? 'Unavailable' : badge[state]) : '';
    paint(at, [lead, {text: star + ' ', color: pinned ? accent : palette.muted, bold: pin},
      titleCell(item, at, width - 4 - displayWidth(suffix), look), {text: suffix, color: status}]);
    const prefix = project ? project + ' · ' : '';
    if (item.disabledReason && !compact) {
      paint(at + 1, [{text: '    ' + clipEllipsis(prefix + 'Unavailable: ' + item.disabledReason, width - 4), color: status}]);
      return;
    }
    if (!compact) paint(at + 1, [{text: '    ' + prefix, color: detailColor}, {text: badge[state], color: status},
      {text: fields.length ? ' · ' + clipEllipsis(fields.join(' · '), width - 7 - displayWidth(prefix) - badge[state].length) : '', color: detailColor}]);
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
  return {rows, hits, bounds, caret, searchRow, page: Math.max(1, visible)};
}
