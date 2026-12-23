// The area above the composer as pure lines: the Inbox (a titled rule, the window's mailbox rows: held reports and passive informs), a plain rule and
// the user's own queued messages. Both kinds are blocks drawn by `pushPeerMessage`: a mailbox row exactly like its released block in the timeline (`inboxBlock`),
// a queued row in the nameless speaker form (`queuedBlock`, glyph `❯`); a click anywhere on a block folds or unfolds it in place (fold mark, hover and band as in the
// timeline), only the right-docked controls act on their own (`blockLines` is the one conversion to lines). Open rows
// grow the list upward over the timeline, up to a cap, and the list scrolls inside. Layout, hit regions and scroll windows live here; `App` owns which
// rows are open and what a hit does (`pending-rows.tsx` only draws).
import stringWidth from 'string-width';
import type {MailboxItem} from '../../runtime/mailbox.js';
import type {Activity, Message} from '../../runtime/contracts.js';
import {ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {formatElapsed} from '../appearance/animation.js';
import {palette} from '../appearance/theme.js';
import {hoverStyle} from '../appearance/hover.js';
import {RULE_LEAD, ruleRow} from '../components/rule-row.js';
import {scrollThumb} from '../components/scroll-thumb.js';
import {FOLD_MARK_COLS} from '../timeline/fold-mark.js';
import {expanderId} from '../timeline/fold-id.js';
import {bandActive, presentedSegments, railCell} from '../timeline/row-presentation.js';
import {pushPeerMessage} from '../timeline/peer-message.js';
import {createBuilder} from '../timeline/scene.js';
import type {PlanePane} from '../terminal/terminal-plane.js';
import {PENDING_VISIBLE_MAX, pendingRowLayout} from './input-delivery.js';

import {inboxModel, reportStats, type HeldEntry, type InboxInput, type InboxModel, type PendingControl, type QueuedEntry, type ReportStats} from './inbox-model.js';
export {inboxArrived, inboxModel, inboxStatus, pendingEntries, reportStats, type InboxModel, type PendingControl, type PendingEntry} from './inbox-model.js';

/** A clickable x range of a line (screen columns). `id` is the entry id (`sendAll`: the edge). */
export interface PendingHit {readonly x0: number; readonly x1: number; readonly control: PendingControl; readonly id: string}
export interface PendingSegment {
  readonly text: string; readonly color: string; readonly bold?: boolean; readonly italic?: boolean; readonly underline?: boolean; readonly bg?: string;
  /** The control this text belongs to, so the hovered one can be recoloured. */
  readonly control?: PendingControl;
  /** `rule`: drawn in the window accent faded like the composer hairlines; `title`: the Inbox title (it flashes when a report first arrives). */
  readonly role?: 'rule' | 'title';
}
export interface PendingLine {
  /** `body`: a line of an open row's full text. */
  readonly kind: 'edge' | 'row' | 'rule' | 'body';
  /** The entry this line belongs to (`edge` and `rule`: none). */
  readonly entryId?: string;
  readonly segments: readonly PendingSegment[];
  readonly hits: readonly PendingHit[];
  /** Whose words the line holds, and whether the pointer is on them: what a tray needs to light it. */
  readonly tone?: {readonly color: string; readonly lit: boolean};
}
/** Draws the visible lines on a pane of the terminal plane. Such a list lies over the conversation; one without a tray stands in Ink's rows and pushes it up. */
export type InboxTray = (lines: readonly PendingLine[], at: {readonly y: number; readonly width: number; readonly height: number; /** Free rows above the first line. */ readonly head: number; readonly accent: string; readonly flash: boolean}) => PlanePane;

const names = (ownerId: string, roles: ActorStyles): string => ownerStyle(ownerId, roles)?.name ?? ownerId.charAt(0).toUpperCase() + ownerId.slice(1);

function summaryText(stats: ReportStats | undefined): string {
  if (!stats) return '';
  const {uses, elapsed} = stats;
  return [...(uses ? [uses === 1 ? '1 tool use' : uses + ' tool uses'] : []), ...(elapsed ? [formatElapsed(elapsed)] : [])].join(' · ');
}

/** `97 tool uses · 16m56s` of a report row: the tool calls and working time of the tasks behind it (empty when nothing is known). */
export function reportSummary(item: MailboxItem, snapshot: {readonly activities: readonly Activity[]; readonly messages: readonly Message[]}): string {
  return summaryText(reportStats(item, snapshot));
}

export interface InboxPaint {
  readonly width: number;
  readonly roles: ActorStyles;
  readonly hover: {readonly id: string; readonly control: PendingControl} | null;
  readonly windowColor: string;
}
export interface PendingListInput extends InboxInput, InboxPaint {}
/** A shell emits hit regions with its lines. The host owns reveal, scrolling and dispatch. */
export type InboxShell = (model: InboxModel, paint: InboxPaint) => Pick<PendingList, 'edge' | 'lines'>;

/** `hoverStyle` for a `PendingSegment`, whose colour is required: the window colour and bold while hovered, else `color`. */
const look = (hovered: boolean, windowColor: string, color: string): {color: string; bold?: true} => {
  const style = hoverStyle(hovered, windowColor, {color});
  return {color: style.color ?? color, ...(style.bold ? {bold: true as const} : {})};
};

/** The Inbox rule: `─── Inbox · held for Logox · status ──────── Send all ───` (`Send all` from two items). */
function edgeLine(model: InboxModel, input: InboxPaint): PendingLine {
  const {width, windowColor} = input, owner = names(model.ownerId, input.roles);
  const hovered = input.hover?.control === 'sendAll';
  const label = 'Send all', all = model.sendAll && width >= 34;
  // Keep the delivery timing ahead of the redundant owner label when the rule is narrow.
  const head = 'Inbox', detail = ' · ' + model.status, recipient = ' · held for ' + owner;
  const chrome = RULE_LEAD.length + 3 + (all ? stringWidth(label) + 2 + RULE_LEAD.length : 0);
  const rest = stringWidth(head + recipient + detail) + chrome <= width ? recipient + detail : detail;
  const sendAll = look(hovered, windowColor, palette.fg);
  const rule = ruleRow({width, color: windowColor, title: [{text: head, color: palette.fg, bold: true}, ...(rest ? [{text: rest, color: palette.muted}] : [])],
    ...(all ? {right: [{text: label, color: sendAll.color, ...(sendAll.bold ? {bold: true} : {})}]} : {})});
  const segments: PendingSegment[] = rule.segments.map(part => ({text: part.text, color: part.color, ...(part.bold ? {bold: true as const} : {}),
    ...(part.part === 'right' ? {control: 'sendAll' as const} : {role: part.part === 'title' ? 'title' as const : 'rule' as const})}));
  const range = rule.rightRange;
  return {kind: 'edge', segments, hits: range ? [{x0: range.x0, x1: range.x1, control: 'sendAll', id: 'sendAll'}] : []};
}

/** Right-docked controls of a block's header: their segments, hits and the columns they take (body rows pad the same columns). */
interface Dock {readonly cols: number; readonly segments: readonly PendingSegment[]; readonly hits: readonly PendingHit[]}

/**
 * The rows of a block drawn by `pushPeerMessage` as `PendingLine`s: the rail cell, the presented segments (every one the block's `open` control), the expanded
 * tint band to the block's edge, and the header's `dock` at the right. Every column of every line toggles the fold except the dock's own controls.
 */
function blockLines(entryId: string, builder: ReturnType<typeof createBuilder>, width: number, lit: boolean, dock: Dock): PendingLine[] {
  return builder.rows.map((row, index): PendingLine => {
    const band = row.band && bandActive(row, lit) ? row.band : undefined;
    const rail = row.gutterCols > 0 ? [{...railCell(row), ...(band?.rail ? {bg: band.color} : {})}] : [];
    const pieces = [...rail, ...presentedSegments(row, index, null, lit)];
    const used = pieces.reduce((sum, piece) => sum + stringWidth(piece.text), 0);
    const head = index === 0;
    return {kind: head ? 'row' : 'body', entryId, segments: [
      ...pieces.map((piece): PendingSegment => ({text: piece.text, color: piece.color ?? palette.fg, control: 'open', ...(piece.bg ?? row.bg ? {bg: piece.bg ?? row.bg!} : {}),
        ...(piece.bold ? {bold: true} : {}), ...(piece.italic ? {italic: true} : {}), ...(piece.underline ? {underline: true} : {})})),
      {text: ' '.repeat(Math.max(0, width - dock.cols - used)), color: palette.fg, ...(band ? {bg: band.color} : {})},
      ...(head ? dock.segments : dock.cols ? [{text: ' '.repeat(dock.cols), color: palette.fg, ...(band ? {bg: band.color} : {})}] : []),
    ], hits: head ? dock.hits : [{x0: 0, x1: width, control: 'open', id: entryId}]};
  });
}

/**
 * A mailbox row drawn exactly like the released block it becomes in the timeline (`pushPeerMessage`): the sender's glyph on the rail, `Sender · kind · +N ·
 * title · stats` as the header, and, open, the Markdown body. The whole block is one control as there:
 * hovering lights the header text and shows the fold mark (never a background), a click anywhere folds or unfolds it, and open it keeps the expanded tint. Only `Send now` at the header's right end is extra.
 */
function inboxBlock(entry: HeldEntry, input: InboxPaint): PendingLine[] {
  const {width, roles, windowColor, hover} = input;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  const lit = hover?.id === entry.id && hover.control !== 'send';
  const summary = summaryText(entry.stats);
  const SEND = 'Send now', sendCols = width >= 36 ? 3 + stringWidth(SEND) + 1 : 0, sendAt = width - 1 - stringWidth(SEND);
  const builder = createBuilder(width - sendCols, lit ? expanderId(entry.id) : null, roles, windowColor);
  pushPeerMessage(builder, {id: entry.id, from: entry.from, roles, tags: [entry.kind], compact: true,
    summary: entry.title.replace(/\s+/g, ' ') + (summary ? ' · ' + summary : ''), body: entry.body, expanded: entry.expanded});
  return blockLines(entry.id, builder, width, lit, {cols: sendCols,
    segments: sendCols ? [{text: '   ', color: palette.muted}, {text: SEND, ...look(hovered('send'), windowColor, palette.fg), control: 'send'}, {text: ' ', color: palette.muted}] : [],
    hits: [{x0: 0, x1: sendCols ? sendAt - 1 : width, control: 'open', id: entry.id}, ...(sendCols ? [{x0: sendAt, x1: sendAt + stringWidth(SEND), control: 'send' as const, id: entry.id}] : [])]});
}

/**
 * A queued message of the user drawn through `pushPeerMessage` in its speaker form, folding exactly like a mailbox row: `❯ title ▸ … Queued · Send now  Edit`
 * (no name, every queued row is the user's; a message for another actor than the window's leads with `→ Name`). The title is muted and lights on hover; open, the
 * Markdown body stands under the rail with the expanded tint. The controls at the right (badge, `Send now`, `Edit`) drop as the terminal narrows, never the fold mark's cells.
 */
function queuedBlock(entry: QueuedEntry, input: InboxPaint): PendingLine[] {
  const {width, roles, windowColor, hover} = input;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  const lit = hovered('open');
  const target = entry.targetId === undefined ? undefined : roles[entry.targetId]?.name ?? entry.targetId;
  const flat = entry.body.replace(/\s*\n\s*/g, ' ↵ ').trim();
  // The layout picks which controls fit beside the rail (2 cells), the fold mark and a few characters of title.
  const layout = pendingRowLayout(Math.max(1, width - 2 - FOLD_MARK_COLS), entry.body, target, entry.restored);
  const badgeCols = stringWidth(layout.badge), sendCols = layout.send ? stringWidth(layout.send.text) : 0, editCols = layout.edit ? stringWidth(layout.edit.text) : 0;
  const controls = badgeCols + sendCols + (layout.send && layout.edit ? 2 : 0) + editCols, cols = controls ? controls + 1 : 0;
  const builder = createBuilder(width - cols, lit ? expanderId(entry.id) : null, roles, windowColor);
  pushPeerMessage(builder, {id: entry.id, from: entry.ownerId, roles, tags: target ? ['→ ' + target] : [], summary: flat || '(empty)', body: entry.body.trim() ? entry.body : '(empty)',
    expanded: entry.expanded, fold: true, speaker: {name: '', glyph: '❯', color: palette.user}});
  const at = width - controls, sendAt = at + badgeCols, editAt = width - editCols;
  const dock: Dock = {cols, segments: cols ? [
    {text: ' ', color: palette.muted, control: 'open'},
    {text: layout.badge, color: palette.muted, control: 'open'},
    ...(layout.send ? [{text: layout.send.text, ...look(hovered('send'), windowColor, palette.fg), control: 'send' as const}] : []),
    ...(layout.send && layout.edit ? [{text: '  ', color: palette.muted, control: 'open' as const}] : []),
    ...(layout.edit ? [{text: layout.edit.text, ...look(hovered('edit'), windowColor, palette.muted), control: 'edit' as const}] : []),
  ] : [], hits: [
    {x0: 0, x1: layout.send ? sendAt : layout.edit ? editAt : width, control: 'open', id: entry.id},
    ...(layout.send ? [{x0: sendAt, x1: sendAt + sendCols, control: 'send' as const, id: entry.id}] : []),
    ...(layout.send && layout.edit ? [{x0: sendAt + sendCols, x1: editAt, control: 'open' as const, id: entry.id}] : []),
    ...(layout.edit ? [{x0: editAt, x1: width, control: 'edit' as const, id: entry.id}] : []),
  ]};
  return blockLines(entry.id, builder, width, lit, builder.rows[0]?.hover ? dock : {...dock, hits: dock.hits.filter(hit => hit.control !== 'open')});
}

export interface PendingList {
  /** The Inbox rule, pinned above the scrolling lines; absent when the window's mailbox is empty. */
  readonly edge: PendingLine | undefined;
  /** The inbox rows, a plain rule when both groups exist, then the user's queued rows (each group oldest first); an open row's body follows it. */
  readonly lines: readonly PendingLine[];
  /** Some row is open. */
  readonly opened: boolean;
}
export const classicInboxShell: InboxShell = (model, input) => {
  const {inbox, queued} = model;
  return {
    edge: inbox.length ? edgeLine(model, input) : undefined,
    lines: [
      ...inbox.flatMap(entry => inboxBlock(entry, input)),
      ...(inbox.length && queued.length ? [{kind: 'rule' as const, segments: [{text: '─'.repeat(input.width), color: palette.line}], hits: []}] : []),
      ...queued.flatMap(entry => queuedBlock(entry, input)),
    ],
  };
};

function draw(model: InboxModel, paint: InboxPaint, shell: InboxShell): PendingList {
  return {...shell(model, paint), opened: model.opened};
}
export function pendingList({width, roles, hover, windowColor, ...facts}: PendingListInput, shell: InboxShell = classicInboxShell): PendingList {
  return draw(inboxModel(facts), {width, roles, hover, windowColor}, shell);
}

/**
 * How many lines the list takes. Folded: the newest three rows of the user's queued messages alone, with an Inbox the rule plus five lines; this is what the
 * timeline gives up. With a row open the list grows over the timeline up to `cap` (two thirds of the screen). Never more than `room`.
 */
export function pendingHeight(list: PendingList, room: number, cap: number): number {
  const total = list.lines.length + (list.edge ? 1 : 0);
  const folded = Math.min(total, PENDING_VISIBLE_MAX + (list.edge ? 3 : 0));
  return Math.max(0, Math.min(total, list.opened ? Math.max(folded, cap) : folded, room));
}

export interface PendingWindow {
  /** The edge and the visible slice, top to bottom (the edge counts toward `height`). */
  readonly shown: readonly PendingLine[];
  /** The scroll actually used: lines hidden below the window (0 shows the newest). */
  readonly scroll: number;
  readonly maxScroll: number;
}
/**
 * The window of `height` lines showing the list `scroll` lines above its bottom; the edge stays pinned. `reveal` (a row just opened) scrolls so that row
 * heads the window. With `bar` (the list was laid out one column narrower) an overflowing window draws a scroll thumb in the last column.
 */
export function pendingWindow(list: PendingList, height: number, scroll: number, options: {reveal?: string | undefined; bar?: boolean} = {}): PendingWindow {
  const room = Math.max(0, height - (list.edge ? 1 : 0));
  const maxScroll = Math.max(0, list.lines.length - room);
  const head = options.reveal ? list.lines.findIndex(line => line.kind === 'row' && line.entryId === options.reveal) : -1;
  const wanted = head >= 0 ? list.lines.length - (head + room) : scroll;
  const used = Math.min(Math.max(0, wanted), maxScroll);
  const end = list.lines.length - used, start = Math.max(0, end - room);
  let lines = list.lines.slice(start, end);
  let edge = list.edge;
  if (options.bar && maxScroll > 0 && room > 0) {
    const bar = scrollThumb({rows: room, offset: start, total: list.lines.length});
    lines = lines.map((line, index) => ({...line, segments: [...line.segments, {text: bar[index]!.text, color: bar[index]!.color}]}));
    edge = edge && {...edge, segments: [...edge.segments, {text: '─', color: edge.segments[0]?.color ?? palette.line, role: 'rule'}]};
  }
  return {shown: [...(edge && height > 0 ? [edge] : []), ...lines], scroll: used, maxScroll};
}

export interface PendingLayout {
  readonly height: number;
  /** The lines the folded list would take: the timeline yields only these; the rest of `height` covers it. */
  readonly folded: number;
  readonly window: PendingWindow;
}
/** The list, its height and its window; an overflowing list is laid out one column narrower for the scroll thumb. */
export function pendingLayout(input: PendingListInput, room: number, cap: number, scroll: number, reveal?: string, shell: InboxShell = classicInboxShell): PendingLayout {
  const {width, roles, hover, windowColor, ...facts} = input;
  const model = inboxModel(facts), paint = {width, roles, hover, windowColor};
  let list = draw(model, paint, shell);
  const height = pendingHeight(list, room, cap);
  const folded = pendingHeight({...list, lines: list.lines.filter(line => line.kind !== 'body'), opened: false}, room, cap);
  const bar = list.lines.length + (list.edge ? 1 : 0) > height && input.width > 12;
  if (bar) list = draw(model, {...paint, width: width - 1}, shell);
  return {height, folded, window: pendingWindow(list, height, scroll, {reveal, bar})};
}

/** The control under screen column `x` of `line`. */
export function pendingHitAt(line: PendingLine | undefined, x: number): PendingHit | undefined {
  return line?.hits.find(hit => x >= hit.x0 && x < hit.x1);
}