// The pending list above the composer as pure lines: the user's queued messages and the window's mailbox rows (held reports, passive informs) in
// arrival order, each one row that opens inline into its Markdown body, with a `Send all` edge when the mailbox holds two or more items.
// Layout, hit regions and the scroll window live here; `App` owns the expansion state and what a hit does (`pending-rows.tsx` only draws).
import stringWidth from 'string-width';
import type {MailboxItem} from '../../runtime/mailbox.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {clipLine} from '../terminal/text.js';
import {pushPeerBody} from '../timeline/peer-message.js';
import {createBuilder, type SceneRow} from '../timeline/scene.js';
import {expanderId} from '../timeline/tool-card.js';
import {MAILBOX_SPEC, PENDING_VISIBLE_MAX, pendingRowLayout, specRowLayout, type PendingRowLayout} from './input-delivery.js';

/** One entry of the list, oldest first by `time`. */
export type PendingEntry =
  | {readonly kind: 'queued'; readonly id: string; readonly time: number; readonly ownerId: string; readonly text: string; readonly restored: boolean}
  | {readonly kind: 'mailbox'; readonly id: string; readonly time: number; readonly item: MailboxItem};

export type PendingControl = 'send' | 'discard' | 'toggle' | 'sendAll' | 'fold';
/** A clickable x range of a line (screen columns). `id` is the entry id (`fold`: the fold id; `sendAll`: the edge). */
export interface PendingHit {readonly x0: number; readonly x1: number; readonly control: PendingControl; readonly id: string}
export interface PendingSegment {
  readonly text: string; readonly color: string; readonly bold?: boolean; readonly underline?: boolean;
  /** The control this text belongs to, so the hovered one can be recoloured. */
  readonly control?: PendingControl;
}
export interface PendingLine {
  readonly kind: 'edge' | 'row' | 'body';
  /** The entry this line belongs to (`edge`: none). */
  readonly entryId?: string;
  /** Row and edge lines: the text pieces. */
  readonly segments: readonly PendingSegment[];
  /** Body lines: the scene row the timeline would draw. */
  readonly row?: SceneRow;
  readonly hits: readonly PendingHit[];
}

export interface PendingListInput {
  readonly entries: readonly PendingEntry[];
  readonly width: number;
  /** The window being shown; a queued message addressed to another actor says so. */
  readonly currentView: string;
  readonly roles: ActorStyles;
  /** Entry ids shown open. */
  readonly expanded: ReadonlySet<string>;
  /** Fold ids (`foldId(...)`) whose `… N more lines` expander is open. */
  readonly folds: ReadonlySet<string>;
  readonly hover: {readonly id: string; readonly control: PendingControl} | null;
  readonly windowColor: string;
}

/** The expander fold of the `index`-th body of an entry. */
export const pendingFoldId = (entryId: string, index = 0): string => expanderId('pending:' + entryId + ':' + index);

/** Merges the user's queued messages with the mailbox rows, oldest first. */
export function pendingEntries(queued: readonly {id: string; time: number; ownerId: string; text: string; restored?: true | undefined}[], mailbox: readonly MailboxItem[]): PendingEntry[] {
  return [
    ...queued.map((item): PendingEntry => ({kind: 'queued', id: item.id, time: item.time, ownerId: item.ownerId, text: item.text, restored: !!item.restored})),
    ...mailbox.map((item): PendingEntry => ({kind: 'mailbox', id: item.id, time: item.time, item})),
  ].sort((a, b) => a.time - b.time);
}

const TIME = new Intl.DateTimeFormat('en-GB', {hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});

/** The row's lead: the sender's glyph and name, then `report` (`+N`) or `message`, then the title or first line. */
function mailboxHead(item: MailboxItem, roles: ActorStyles): {lead: string; rest: string; color: string} {
  const style = ownerStyle(item.from, roles);
  const lead = (style?.symbol ?? '◇') + ' ' + (style?.name ?? item.from);
  const tags = [item.kind, ...(item.entries.length > 1 ? ['+' + (item.entries.length - 1)] : [])];
  return {lead, rest: [...tags, item.title.replace(/\s+/g, ' ')].filter(Boolean).join(' · '), color: ownerColor(item.from, roles)};
}
const separator = ' · ';

function rowLine(entry: PendingEntry, input: PendingListInput): PendingLine {
  const {width, roles, hover, windowColor} = input;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  let layout: PendingRowLayout, lead = '', leadColor = palette.muted;
  if (entry.kind === 'queued') {
    layout = pendingRowLayout(width, entry.text, entry.ownerId === input.currentView ? undefined : roles[entry.ownerId]?.name ?? entry.ownerId, entry.restored);
  } else {
    const head = mailboxHead(entry.item, roles);
    lead = head.lead; leadColor = head.color;
    layout = specRowLayout(width, head.lead + separator + head.rest, MAILBOX_SPEC);
  }
  const leadWidth = Math.min(stringWidth(lead), stringWidth(layout.left));
  const leadText = clipLine(layout.left, leadWidth), rest = layout.left.slice(leadText.length);
  const segments: PendingSegment[] = [
    ...(leadText ? [{text: leadText, color: leadColor, bold: true, control: 'toggle' as const}] : []),
    {text: rest + ' '.repeat(layout.gap), color: hovered('toggle') ? windowColor : palette.muted, control: 'toggle' as const},
    {text: layout.badge, color: palette.muted},
    ...(layout.send ? [{text: layout.send.text, color: hovered('send') ? windowColor : palette.fg, bold: hovered('send'), underline: hovered('send'), control: 'send' as const}] : []),
    ...(layout.send && layout.discard ? [{text: '  ', color: palette.muted}] : []),
    ...(layout.discard ? [{text: layout.discard.text, color: hovered('discard') ? windowColor : palette.muted, bold: hovered('discard'), control: 'discard' as const}] : []),
  ];
  const badgeStart = stringWidth(layout.left) + layout.gap;
  const hits: PendingHit[] = [
    ...(badgeStart > 0 ? [{x0: 0, x1: badgeStart, control: 'toggle' as const, id: entry.id}] : []),
    ...(layout.send ? [{x0: layout.send.x0, x1: layout.send.x1, control: 'send' as const, id: entry.id}] : []),
    ...(layout.discard ? [{x0: layout.discard.x0, x1: layout.discard.x1, control: 'discard' as const, id: entry.id}] : []),
  ];
  return {kind: 'row', entryId: entry.id, segments, hits};
}

/** The body lines of an open entry: Markdown through the timeline's scene builder, 12 rows per body with the shared expander. */
function bodyLines(entry: PendingEntry, input: PendingListInput): PendingLine[] {
  const {width, roles, windowColor} = input;
  const color = entry.kind === 'mailbox' ? ownerColor(entry.item.from, roles) : windowColor;
  const hoveredFold = input.hover?.control === 'fold' ? input.hover.id : null;
  const builder = createBuilder(width, hoveredFold, roles, color);
  const frame = {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  const bodies = entry.kind === 'queued' ? [{time: entry.time, body: entry.text}] : entry.item.entries;
  bodies.forEach((body, index) => {
    if (bodies.length > 1) {
      const label = `${index + 1}/${bodies.length} · ${TIME.format(body.time)}`;
      builder.pushFramedLine(`pending:${entry.id}:${index}:label`, color, [{text: label, color: palette.muted}], frame);
    }
    pushPeerBody(builder, {id: 'pending:' + entry.id + ':' + index, body: body.body, expanded: input.folds.has(pendingFoldId(entry.id, index)), color, frame});
  });
  return builder.rows.map((row): PendingLine => ({kind: 'body', entryId: entry.id, segments: [], row,
    hits: (row.hits ?? []).flatMap(hit => hit.action.kind === 'toggle_fold' && hit.action.foldId ? [{x0: hit.startCol, x1: hit.endCol, control: 'fold' as const, id: hit.action.foldId}] : [])}));
}

/** The `Send all` edge: the mailbox's size on the left, the control on the right. */
function edgeLine(count: number, input: PendingListInput): PendingLine {
  const hovered = input.hover?.control === 'sendAll';
  const label = 'Send all', left = clipLine(`Held · ${count} items waiting`, Math.max(0, input.width - stringWidth(label) - 2));
  const gap = Math.max(1, input.width - stringWidth(left) - stringWidth(label));
  return {kind: 'edge', segments: [
    {text: left + ' '.repeat(gap), color: palette.muted},
    {text: label, color: hovered ? input.windowColor : palette.fg, bold: hovered, underline: hovered, control: 'sendAll'},
  ], hits: [{x0: stringWidth(left) + gap, x1: stringWidth(left) + gap + stringWidth(label), control: 'sendAll', id: 'sendAll'}]};
}

export interface PendingList {
  /** The top edge (`Send all`), pinned above the scrolling lines; absent with fewer than two mailbox items. */
  readonly edge: PendingLine | undefined;
  /** One row per entry plus the body lines of the open ones, oldest first. */
  readonly lines: readonly PendingLine[];
}
export function pendingList(input: PendingListInput): PendingList {
  const mailbox = input.entries.filter(entry => entry.kind === 'mailbox').length;
  return {
    edge: mailbox >= 2 ? edgeLine(mailbox, input) : undefined,
    lines: input.entries.flatMap(entry => [rowLine(entry, input), ...(input.expanded.has(entry.id) ? bodyLines(entry, input) : [])]),
  };
}

/** How many lines the list takes: three rows collapsed, up to half the screen once anything is open, never more than `room`. */
export function pendingHeight(list: PendingList, screenRows: number, room: number, anyOpen: boolean): number {
  const total = list.lines.length + (list.edge ? 1 : 0);
  const cap = anyOpen ? Math.max(1, Math.floor(screenRows / 2)) : PENDING_VISIBLE_MAX + (list.edge ? 1 : 0);
  return Math.max(0, Math.min(total, cap, room));
}

export interface PendingWindow {
  /** The edge and the visible slice, top to bottom (the edge counts toward `height`). */
  readonly shown: readonly PendingLine[];
  /** The scroll actually used: lines hidden below the window (0 shows the newest). */
  readonly scroll: number;
  readonly maxScroll: number;
}
/** The window of `height` lines showing the list `scroll` lines above its bottom; the edge stays pinned. */
export function pendingWindow(list: PendingList, height: number, scroll: number): PendingWindow {
  const room = Math.max(0, height - (list.edge ? 1 : 0));
  const maxScroll = Math.max(0, list.lines.length - room);
  const used = Math.min(Math.max(0, scroll), maxScroll);
  const end = list.lines.length - used;
  return {shown: [...(list.edge && height > 0 ? [list.edge] : []), ...list.lines.slice(Math.max(0, end - room), end)], scroll: used, maxScroll};
}

/** The control under screen column `x` of `line`. */
export function pendingHitAt(line: PendingLine | undefined, x: number): PendingHit | undefined {
  return line?.hits.find(hit => x >= hit.x0 && x < hit.x1);
}
