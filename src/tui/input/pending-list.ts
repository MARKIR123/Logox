// The area above the composer as pure lines: the Inbox (a titled rule, the window's mailbox rows: held reports and passive informs), a plain rule and
// the user's own queued messages. A click on a row unfolds it in place: a mailbox row exactly like its released block in the timeline (`inboxBlock`), a
// queued row folded (the fold mark `▸` shows on hover) or open (`▾`) with the full body under a rail; open rows
// grow the list upward over the timeline, up to a cap, and the list scrolls inside. Layout, hit regions and scroll windows live here; `App` owns which
// rows are open and what a hit does (`pending-rows.tsx` only draws).
import {isUnfinished, isWorking} from '../../runtime/activity-status.js';
import stringWidth from 'string-width';
import type {MailboxItem} from '../../runtime/mailbox.js';
import type {Activity, Message} from '../../runtime/contracts.js';
import {isDirector} from '../../runtime/director-id.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {formatElapsed} from '../appearance/animation.js';
import {palette} from '../appearance/theme.js';
import {hoverStyle} from '../appearance/hover.js';
import {foldMarkText} from '../timeline/fold-mark.js';
import {expanderId} from '../timeline/fold-id.js';
import {clipLine} from '../terminal/text.js';
import {bandActive, presentedSegments, railCell} from '../timeline/row-presentation.js';
import {pushPeerMessage} from '../timeline/peer-message.js';
import {createBuilder} from '../timeline/scene.js';
import {PENDING_VISIBLE_MAX, pendingRowLayout} from './input-delivery.js';

/** One entry of the list: a queued message of the user or a mailbox row. */
export type PendingEntry =
  | {readonly kind: 'queued'; readonly id: string; readonly time: number; readonly ownerId: string; readonly text: string; readonly restored: boolean}
  | {readonly kind: 'mailbox'; readonly id: string; readonly time: number; readonly item: MailboxItem};

/** `open` is the row's text or its arrow (it folds or unfolds the row). */
export type PendingControl = 'send' | 'discard' | 'open' | 'sendAll';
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
}

const names = (ownerId: string, roles: ActorStyles): string => ownerStyle(ownerId, roles)?.name ?? ownerId.charAt(0).toUpperCase() + ownerId.slice(1);

/** Merges the user's queued messages and the mailbox rows into one list, oldest first (the list itself shows the two groups apart). */
export function pendingEntries(queued: readonly {id: string; time: number; ownerId: string; text: string; restored?: true | undefined}[], mailbox: readonly MailboxItem[]): PendingEntry[] {
  return [
    ...queued.map((item): PendingEntry => ({kind: 'queued', id: item.id, time: item.time, ownerId: item.ownerId, text: item.text, restored: !!item.restored})),
    ...mailbox.map((item): PendingEntry => ({kind: 'mailbox', id: item.id, time: item.time, item})),
  ].sort((a, b) => a.time - b.time);
}

// ---------------------------------------------------------------------------------------------------------------------------------- inbox facts
/**
 * Why the inbox holds what it holds, in a few words: companions of the held reports' plan still working (their reports release the batch), else the owner
 * running (it reads the items at its next step), else only informs (read when it next works), else it waits for the user.
 */
export function inboxStatus(input: {ownerId: string; items: readonly MailboxItem[]; activities: readonly Pick<Activity, 'activityId' | 'ownerId' | 'status' | 'rootActivityId'>[]; roles: ActorStyles}): string {
  const {ownerId, items, activities, roles} = input, owner = names(ownerId, roles);
  const roots = new Set(items.flatMap(item => item.kind === 'report' && item.root ? [item.root] : []));
  const working = [...new Set(activities.filter(activity => !isDirector(activity.ownerId) && isUnfinished(activity.status) &&
    roots.has(activity.rootActivityId ?? activity.activityId)).map(activity => names(activity.ownerId, roles)))];
  if (working.length) {
    const list = working.length === 1 ? working[0]! : working.slice(0, -1).join(', ') + ' and ' + working[working.length - 1]!;
    return 'auto-sends when ' + list + (working.length === 1 ? ' finishes' : ' finish');
  }
  if (activities.some(activity => activity.ownerId === ownerId && isWorking(activity.status))) return `delivered at ${owner}'s next step`;
  if (items.every(item => item.kind === 'message')) return `read when ${owner} next works`;
  return 'waiting for you to send';
}

/** `97 tool uses · 16m56s` of a report row: the tool calls and working time of the tasks behind it (empty when nothing is known). */
export function reportSummary(item: MailboxItem, snapshot: {readonly activities: readonly Activity[]; readonly messages: readonly Message[]}): string {
  if (item.kind !== 'report') return '';
  let uses = 0, elapsed = 0;
  for (const entry of item.entries) {
    const activity = entry.activityId ? snapshot.activities.find(candidate => candidate.activityId === entry.activityId) : undefined;
    if (!activity) continue;
    uses += snapshot.messages.filter(message => message.activityId === activity.activityId && message.ownerId === activity.ownerId && message.step?.call &&
      (message.kind === 'tool' || (message.role as string) === 'tool')).length;
    if (activity.startedAt !== undefined && activity.finishedAt !== undefined) elapsed += activity.finishedAt - activity.startedAt;
  }
  return [...(uses ? [uses === 1 ? '1 tool use' : uses + ' tool uses'] : []), ...(elapsed ? [formatElapsed(elapsed)] : [])].join(' · ');
}

// ---------------------------------------------------------------------------------------------------------------------------------- the list
export interface PendingListInput {
  readonly entries: readonly PendingEntry[];
  readonly width: number;
  /** The window being shown; a queued message addressed to another actor says so. */
  readonly currentView: string;
  readonly roles: ActorStyles;
  readonly hover: {readonly id: string; readonly control: PendingControl} | null;
  readonly windowColor: string;
  /** The inbox rule's status words (`inboxStatus`). */
  readonly status: string;
  /** Row id to the `N tool uses · elapsed` of a report (`reportSummary`). */
  readonly summaries: ReadonlyMap<string, string>;
  /** Ids of the open rows (their full text shows under them). */
  readonly open: ReadonlySet<string>;
}

const KIND_WIDTH = 7; // `message`
const RULE = '───';
/** `hoverStyle` for a `PendingSegment`, whose colour is required: the window colour and bold while hovered, else `color`. */
const look = (hovered: boolean, windowColor: string, color: string): {color: string; bold?: true} => {
  const style = hoverStyle(hovered, windowColor, {color});
  return {color: style.color ?? color, ...(style.bold ? {bold: true as const} : {})};
};

/** The Inbox rule: `─── Inbox · held for Logox · status ──────── Send all ───` (`Send all` from two items). */
function edgeLine(items: readonly MailboxItem[], input: PendingListInput): PendingLine {
  const {width, windowColor} = input, owner = names(items[0]!.ownerId, input.roles);
  const hovered = input.hover?.control === 'sendAll';
  const label = 'Send all', all = items.length >= 2 && width >= 34;
  const tail = all ? 1 + stringWidth(label) + 1 + RULE.length : 0;
  const full = `Inbox · held for ${owner} · ${input.status}`;
  const title = clipLine(full, Math.max(5, width - (RULE.length + 1) - 1 - 3 - tail));
  const fill = Math.max(1, width - (RULE.length + 1) - stringWidth(title) - 1 - tail);
  const head = title.slice(0, 5), rest = title.slice(5);
  const segments: PendingSegment[] = [
    {text: RULE + ' ', color: windowColor, role: 'rule'},
    {text: head, color: palette.fg, bold: true, role: 'title'}, ...(rest ? [{text: rest, color: palette.muted, role: 'title' as const}] : []),
    {text: ' ' + '─'.repeat(fill), color: windowColor, role: 'rule'},
    ...(all ? [{text: ' ', color: windowColor, role: 'rule' as const},
      {text: label, ...look(hovered, windowColor, palette.fg), control: 'sendAll' as const},
      {text: ' ' + RULE, color: windowColor, role: 'rule' as const}] : []),
  ];
  const x0 = width - RULE.length - 1 - stringWidth(label);
  return {kind: 'edge', segments, hits: all ? [{x0, x1: x0 + stringWidth(label), control: 'sendAll', id: 'sendAll'}] : []};
}

const pad = (text: string, cells: number): string => text + ' '.repeat(Math.max(0, cells - stringWidth(text)));

/**
 * A mailbox row drawn exactly like the released block it becomes in the timeline (`pushPeerMessage`): the sender's glyph on the rail, `Sender · kind · +N ·
 * title · stats` as the header, and, open, the Markdown body (several reports of one row under `1/N` labels). The whole block is one control as there:
 * hovering lights the header text and shows the fold mark (never a background), a click anywhere folds or unfolds it, and open it keeps the expanded tint. Only `Send now` at the header's right end is extra.
 */
function inboxBlock(entry: Extract<PendingEntry, {kind: 'mailbox'}>, input: PendingListInput): PendingLine[] {
  const {width, roles, windowColor, hover} = input, item = entry.item;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  const lit = hover?.id === entry.id && hover.control !== 'send';
  const summary = input.summaries.get(entry.id) ?? '';
  const SEND = 'Send now', sendCols = width >= 36 ? 3 + stringWidth(SEND) + 1 : 0;
  const bodies = item.entries.map((one, index) => item.entries.length > 1 ? `**${index + 1}/${item.entries.length}** · ${TIME.format(one.time)}\n\n${one.body.trim() || '(empty)'}` : one.body.trim() || '(empty)');
  const builder = createBuilder(width - sendCols, lit ? expanderId(entry.id) : null, roles, windowColor);
  pushPeerMessage(builder, {id: entry.id, from: item.from, roles, tags: [item.kind, ...(item.entries.length > 1 ? ['+' + (item.entries.length - 1)] : [])],
    summary: item.title.replace(/\s+/g, ' ') + (summary ? ' · ' + summary : ''), body: bodies.join('\n\n'), expanded: input.open.has(entry.id)});
  return builder.rows.map((row, index): PendingLine => {
    const band = row.band && bandActive(row, lit) ? row.band : undefined;
    const rail = row.gutterCols > 0 ? [{...railCell(row), ...(band?.rail ? {bg: band.color} : {})}] : [];
    const pieces = [...rail, ...presentedSegments(row, index, null, lit)];
    const used = pieces.reduce((sum, piece) => sum + stringWidth(piece.text), 0);
    const segments: PendingSegment[] = [
      ...pieces.map((piece): PendingSegment => ({text: piece.text, color: piece.color ?? palette.fg, control: 'open', ...(piece.bg ?? row.bg ? {bg: piece.bg ?? row.bg!} : {}),
        ...(piece.bold ? {bold: true} : {}), ...(piece.italic ? {italic: true} : {}), ...(piece.underline ? {underline: true} : {})})),
      {text: ' '.repeat(Math.max(0, width - sendCols - used)), color: palette.fg, ...(band ? {bg: band.color} : {})},
    ];
    const head = index === 0 && sendCols > 0;
    const sendAt = width - 1 - stringWidth(SEND);
    if (head) segments.push({text: '   ', color: palette.muted}, {text: SEND, ...look(hovered('send'), windowColor, palette.fg), control: 'send'}, {text: ' ', color: palette.muted});
    else if (sendCols) segments.push({text: ' '.repeat(sendCols), color: palette.fg, ...(band ? {bg: band.color} : {})});
    return {kind: index === 0 ? 'row' : 'body', entryId: entry.id, segments, hits: [
      {x0: 0, x1: head ? sendAt - 1 : width, control: 'open', id: entry.id},
      ...(head ? [{x0: sendAt, x1: sendAt + stringWidth(SEND), control: 'send' as const, id: entry.id}] : []),
    ]};
  });
}

const QUEUED_PREFIX = ' ❯ ';
function queuedRow(entry: Extract<PendingEntry, {kind: 'queued'}>, input: PendingListInput): PendingLine {
  const {width, roles, hover, windowColor} = input;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  // `❯ text ▸ … Queued · Send now  ×`: the fold mark follows the text, its two columns are reserved before the controls (dropped in a narrow terminal; the text still unfolds the row).
  const arrow = width >= 40, shift = stringWidth(QUEUED_PREFIX) + (arrow ? 2 : 0);
  const layout = pendingRowLayout(Math.max(1, width - shift), entry.text, entry.ownerId === input.currentView ? undefined : roles[entry.ownerId]?.name ?? entry.ownerId, entry.restored);
  const segments: PendingSegment[] = [
    {text: QUEUED_PREFIX, color: windowColor, bold: true, control: 'open'},
    {text: layout.left, ...look(hovered('open'), windowColor, palette.muted), control: 'open'},
    ...(arrow ? [{text: foldMarkText(input.open.has(entry.id), hovered('open')), ...look(hovered('open'), windowColor, palette.muted), control: 'open' as const}] : []),
    {text: ' '.repeat(layout.gap), color: palette.muted, control: 'open'},
    {text: layout.badge, color: palette.muted},
    ...(layout.send ? [{text: layout.send.text, ...look(hovered('send'), windowColor, palette.fg), control: 'send' as const}] : []),
    ...(layout.send && layout.discard ? [{text: '  ', color: palette.muted}] : []),
    ...(layout.discard ? [{text: layout.discard.text, ...look(hovered('discard'), windowColor, palette.muted), control: 'discard' as const}] : []),
  ];
  const badgeStart = shift + stringWidth(layout.left) + layout.gap;
  const hits: PendingHit[] = [
    {x0: 0, x1: badgeStart, control: 'open', id: entry.id},
    ...(layout.send ? [{x0: shift + layout.send.x0, x1: shift + layout.send.x1, control: 'send' as const, id: entry.id}] : []),
    ...(layout.discard ? [{x0: shift + layout.discard.x0, x1: shift + layout.discard.x1, control: 'discard' as const, id: entry.id}] : []),
  ];
  return {kind: 'row', entryId: entry.id, segments, hits};
}

export interface PendingList {
  /** The Inbox rule, pinned above the scrolling lines; absent when the window's mailbox is empty. */
  readonly edge: PendingLine | undefined;
  /** The inbox rows, a plain rule when both groups exist, then the user's queued rows (each group oldest first); an open row's body follows it. */
  readonly lines: readonly PendingLine[];
  /** Some row is open. */
  readonly opened: boolean;
}
export function pendingList(input: PendingListInput): PendingList {
  const inbox = input.entries.filter((entry): entry is Extract<PendingEntry, {kind: 'mailbox'}> => entry.kind === 'mailbox');
  const queued = input.entries.filter((entry): entry is Extract<PendingEntry, {kind: 'queued'}> => entry.kind === 'queued');
  const withBody = (entry: PendingEntry, row: PendingLine): PendingLine[] => input.open.has(entry.id) ? [row, ...entryBody(entry, input)] : [row];
  return {
    edge: inbox.length ? edgeLine(inbox.map(entry => entry.item), input) : undefined,
    lines: [
      ...inbox.flatMap(entry => inboxBlock(entry, input)),
      ...(inbox.length && queued.length ? [{kind: 'rule' as const, segments: [{text: '─'.repeat(input.width), color: palette.line}], hits: []}] : []),
      ...queued.flatMap(entry => withBody(entry, queuedRow(entry, input))),
    ],
    opened: input.entries.some(entry => input.open.has(entry.id)),
  };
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
    const thumb = Math.max(1, Math.round(room * room / list.lines.length));
    const top = Math.round((start / maxScroll) * (room - thumb));
    lines = lines.map((line, index) => ({...line, segments: [...line.segments,
      index >= top && index < top + thumb ? {text: '┃', color: palette.muted} : {text: ' ', color: palette.muted}]}));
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
export function pendingLayout(input: PendingListInput, room: number, cap: number, scroll: number, reveal?: string): PendingLayout {
  let list = pendingList(input);
  const height = pendingHeight(list, room, cap);
  const folded = pendingHeight({...list, opened: false}, room, cap);
  const bar = list.lines.length + (list.edge ? 1 : 0) > height && input.width > 12;
  if (bar) list = pendingList({...input, width: input.width - 1});
  return {height, folded, window: pendingWindow(list, height, scroll, {reveal, bar})};
}

// ---------------------------------------------------------------------------------------------------------------------------------- an open row's body
const TIME = new Intl.DateTimeFormat('en-GB', {hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});
const BODY_LEAD = 3; // ` │ `

/**
 * The full text of an open row under a rail in the sender's colour: the Markdown body (several reports of one row in time order under `1/2`, `2/2`
 * labels), each line padded to the width so the list stays opaque over the timeline.
 */
function entryBody(entry: PendingEntry, input: PendingListInput): PendingLine[] {
  const {width, roles} = input;
  const color = entry.kind === 'mailbox' ? ownerColor(entry.item.from, roles) : input.windowColor;
  const inner = Math.max(1, width - BODY_LEAD - 1);
  const builder = createBuilder(inner, null, roles, color);
  const frame = {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  const bodies = entry.kind === 'queued' ? [{time: entry.time, body: entry.text}] : entry.item.entries;
  bodies.forEach((body, index) => {
    if (bodies.length > 1) {
      if (index) builder.pushFramedLine(`inbox:${entry.id}:${index}:gap`, color, [{text: ' ', color: palette.muted}], frame);
      builder.pushFramedLine(`inbox:${entry.id}:${index}:label`, color, [{text: `${index + 1}/${bodies.length}`, color: palette.strong, bold: true}, {text: ' · ' + TIME.format(body.time), color: palette.muted}], frame);
    }
    builder.pushMarkdown(`inbox:${entry.id}:${index}`, body.body.trim() || '(empty)', color, frame, color);
  });
  return builder.rows.map((row, index): PendingLine => {
    // The rail stands where the timeline draws its own: the builder's gutter keeps the content aligned, blank.
    const gutter = row.gutterCols > 0 ? ' '.repeat(Math.min(row.gutterCols, 2)) : '';
    const pieces = presentedSegments(row, index, null, false);
    const used = BODY_LEAD + stringWidth(gutter) + pieces.reduce((sum, piece) => sum + stringWidth(piece.text), 0);
    return {kind: 'body', entryId: entry.id, hits: [], segments: [
      {text: ' │ ' + gutter, color},
      ...pieces.map((piece): PendingSegment => ({text: piece.text, color: piece.color ?? palette.fg, ...(piece.bg ?? row.bg ? {bg: piece.bg ?? row.bg!} : {}),
        ...(piece.bold ? {bold: true} : {}), ...(piece.italic ? {italic: true} : {}), ...(piece.underline ? {underline: true} : {})})),
      {text: ' '.repeat(Math.max(0, width - used)), color: palette.fg},
    ]};
  });
}

/** The control under screen column `x` of `line`. */
export function pendingHitAt(line: PendingLine | undefined, x: number): PendingHit | undefined {
  return line?.hits.find(hit => x >= hit.x0 && x < hit.x1);
}

/** True when the inbox just received its first item (it was empty, now is not); `previous` is undefined before the first look, which never counts. */
export const inboxArrived = (previous: number | undefined, count: number): boolean => previous === 0 && count > 0;
