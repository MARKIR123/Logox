// The area above the composer as pure lines: the Inbox (a titled rule, the window's mailbox rows: held reports and passive informs), a plain rule,
// the user's own queued messages, and the preview panel that a click on any row opens. Layout, hit regions and scroll windows live here; `App` owns the
// open preview and what a hit does (`pending-rows.tsx` only draws).
import stringWidth from 'string-width';
import type {MailboxItem} from '../../runtime/mailbox.js';
import type {Activity, Message} from '../../runtime/contracts.js';
import {isDirector} from '../../runtime/director-id.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {formatElapsed} from '../appearance/animation.js';
import {palette} from '../appearance/theme.js';
import {clipLine} from '../terminal/text.js';
import {presentedSegments} from '../timeline/row-presentation.js';
import {createBuilder} from '../timeline/scene.js';
import {PENDING_VISIBLE_MAX, pendingRowLayout} from './input-delivery.js';

/** One entry of the list: a queued message of the user or a mailbox row. */
export type PendingEntry =
  | {readonly kind: 'queued'; readonly id: string; readonly time: number; readonly ownerId: string; readonly text: string; readonly restored: boolean}
  | {readonly kind: 'mailbox'; readonly id: string; readonly time: number; readonly item: MailboxItem};

/** `open` is the row's text or `▸` (it opens the preview); the `preview*` controls are the panel's footer buttons. */
export type PendingControl = 'send' | 'discard' | 'open' | 'sendAll' | 'previewSend' | 'previewDiscard' | 'previewClose';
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
  readonly kind: 'edge' | 'row' | 'rule' | 'preview';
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
const OPEN_STATES = ['queued', 'running', 'waiting_input', 'paused'];
/**
 * Why the inbox holds what it holds, in a few words: companions of the held reports' plan still working (their reports release the batch), else the owner
 * running (it reads the items at its next step), else only informs (read when it next works), else it waits for the user.
 */
export function inboxStatus(input: {ownerId: string; items: readonly MailboxItem[]; activities: readonly Pick<Activity, 'activityId' | 'ownerId' | 'status' | 'rootActivityId'>[]; roles: ActorStyles}): string {
  const {ownerId, items, activities, roles} = input, owner = names(ownerId, roles);
  const roots = new Set(items.flatMap(item => item.kind === 'report' && item.root ? [item.root] : []));
  const working = [...new Set(activities.filter(activity => !isDirector(activity.ownerId) && OPEN_STATES.includes(activity.status) &&
    roots.has(activity.rootActivityId ?? activity.activityId)).map(activity => names(activity.ownerId, roles)))];
  if (working.length) {
    const list = working.length === 1 ? working[0]! : working.slice(0, -1).join(', ') + ' and ' + working[working.length - 1]!;
    return 'auto-sends when ' + list + (working.length === 1 ? ' finishes' : ' finish');
  }
  if (activities.some(activity => activity.ownerId === ownerId && (activity.status === 'running' || activity.status === 'waiting_input'))) return `delivered at ${owner}'s next step`;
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
}

const KIND_WIDTH = 7; // `message`
const RULE = '───';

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
      {text: label, color: hovered ? windowColor : palette.fg, bold: hovered, underline: hovered, control: 'sendAll' as const},
      {text: ' ' + RULE, color: windowColor, role: 'rule' as const}] : []),
  ];
  const x0 = width - RULE.length - 1 - stringWidth(label);
  return {kind: 'edge', segments, hits: all ? [{x0, x1: x0 + stringWidth(label), control: 'sendAll', id: 'sendAll'}] : []};
}

const pad = (text: string, cells: number): string => text + ' '.repeat(Math.max(0, cells - stringWidth(text)));

interface InboxColumns {readonly nameWidth: number}
function inboxRow(entry: Extract<PendingEntry, {kind: 'mailbox'}>, columns: InboxColumns, input: PendingListInput): PendingLine {
  const {width, roles, windowColor, hover} = input, item = entry.item;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  const style = ownerStyle(item.from, roles), color = ownerColor(item.from, roles);
  const name = pad(clipLine((style?.symbol ?? '◇') + ' ' + (style?.name ?? names(item.from, roles)), columns.nameWidth), columns.nameWidth);
  const kind = pad(item.kind, KIND_WIDTH);
  const lead = ' ' + name + '  ', kindText = kind + '  ';
  const plus = item.entries.length > 1 ? '  +' + (item.entries.length - 1) : '';
  const summary = input.summaries.get(entry.id) ?? '';
  const SEND = 'Send now', ARROW = '▸';
  // Controls drop out as the terminal narrows: `Send now` first, then the arrow.
  const rights = [{arrow: true, send: true}, {arrow: true, send: false}, {arrow: false, send: false}];
  const fixed = stringWidth(lead) + stringWidth(kindText) + stringWidth(plus);
  const pick = rights.find(variant => width - fixed - ((variant.arrow ? 1 : 0) + (variant.send ? 3 + stringWidth(SEND) : 0)) - 1 >= 6) ?? rights[rights.length - 1]!;
  const rightWidth = (pick.arrow ? 1 : 0) + (pick.send ? 3 + stringWidth(SEND) : 0);
  const room = Math.max(0, width - fixed - rightWidth - (rightWidth ? 1 : 0));
  const flat = item.title.replace(/\s+/g, ' ') + (summary ? ' · ' + summary : '');
  const shown = clipLine(flat, room), titleLength = item.title.replace(/\s+/g, ' ').length;
  const titlePart = shown.slice(0, titleLength), summaryPart = shown.slice(titleLength);
  const gap = Math.max(0, width - fixed - stringWidth(shown) - rightWidth);
  const arrowAt = width - rightWidth, sendAt = arrowAt + 1 + 3;
  const segments: PendingSegment[] = [
    {text: lead, color, bold: true, control: 'open'},
    {text: kindText, color: palette.muted, control: 'open'},
    {text: titlePart, color: hovered('open') ? windowColor : palette.fg, bold: hovered('open'), control: 'open'},
    ...(summaryPart ? [{text: summaryPart, color: palette.muted, control: 'open' as const}] : []),
    ...(plus ? [{text: plus, color: palette.accent, bold: true, control: 'open' as const}] : []),
    {text: ' '.repeat(gap), color: palette.muted, control: 'open'},
    ...(pick.arrow ? [{text: ARROW, color: hovered('open') ? windowColor : palette.muted, bold: hovered('open'), control: 'open' as const}] : []),
    ...(pick.send ? [{text: '   ', color: palette.muted}, {text: SEND, color: hovered('send') ? windowColor : palette.fg, bold: hovered('send'), underline: hovered('send'), control: 'send' as const}] : []),
  ];
  const hits: PendingHit[] = [
    {x0: 0, x1: pick.send ? sendAt - 1 : width, control: 'open', id: entry.id},
    ...(pick.send ? [{x0: sendAt, x1: sendAt + stringWidth(SEND), control: 'send' as const, id: entry.id}] : []),
  ];
  return {kind: 'row', entryId: entry.id, segments, hits};
}

const QUEUED_PREFIX = ' ❯ ';
function queuedRow(entry: Extract<PendingEntry, {kind: 'queued'}>, input: PendingListInput): PendingLine {
  const {width, roles, hover, windowColor} = input;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  const shift = stringWidth(QUEUED_PREFIX);
  const layout = pendingRowLayout(Math.max(1, width - shift), entry.text, entry.ownerId === input.currentView ? undefined : roles[entry.ownerId]?.name ?? entry.ownerId, entry.restored);
  const segments: PendingSegment[] = [
    {text: QUEUED_PREFIX, color: windowColor, bold: true, control: 'open'},
    {text: layout.left + ' '.repeat(layout.gap), color: hovered('open') ? windowColor : palette.muted, control: 'open'},
    {text: layout.badge, color: palette.muted},
    ...(layout.send ? [{text: layout.send.text, color: hovered('send') ? windowColor : palette.fg, bold: hovered('send'), underline: hovered('send'), control: 'send' as const}] : []),
    ...(layout.send && layout.discard ? [{text: '  ', color: palette.muted}] : []),
    ...(layout.discard ? [{text: layout.discard.text, color: hovered('discard') ? windowColor : palette.muted, bold: hovered('discard'), control: 'discard' as const}] : []),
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
  /** The inbox rows, a plain rule when both groups exist, then the user's queued rows (each group oldest first). */
  readonly lines: readonly PendingLine[];
}
export function pendingList(input: PendingListInput): PendingList {
  const inbox = input.entries.filter((entry): entry is Extract<PendingEntry, {kind: 'mailbox'}> => entry.kind === 'mailbox');
  const queued = input.entries.filter((entry): entry is Extract<PendingEntry, {kind: 'queued'}> => entry.kind === 'queued');
  const nameWidth = Math.min(16, Math.max(0, ...inbox.map(entry => {const style = ownerStyle(entry.item.from, input.roles); return stringWidth((style?.symbol ?? '◇') + ' ' + (style?.name ?? entry.item.from));})));
  return {
    edge: inbox.length ? edgeLine(inbox.map(entry => entry.item), input) : undefined,
    lines: [
      ...inbox.map(entry => inboxRow(entry, {nameWidth}, input)),
      ...(inbox.length && queued.length ? [{kind: 'rule' as const, segments: [{text: '─'.repeat(input.width), color: palette.line}], hits: []}] : []),
      ...queued.map(entry => queuedRow(entry, input)),
    ],
  };
}

/** How many lines the list takes: the newest three rows of the user's queued messages alone, with an Inbox the rule plus five lines (rows and the plain rule); never more than `room`. */
export function pendingHeight(list: PendingList, room: number): number {
  const total = list.lines.length + (list.edge ? 1 : 0);
  return Math.max(0, Math.min(total, PENDING_VISIBLE_MAX + (list.edge ? 3 : 0), room));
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

// ---------------------------------------------------------------------------------------------------------------------------------- the preview panel
const TIME = new Intl.DateTimeFormat('en-GB', {hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});

export interface PreviewInput {
  readonly entry: PendingEntry;
  readonly width: number;
  /** The most lines the panel may take (half the screen, less what the list needs). */
  readonly maxHeight: number;
  /** First body row shown. */
  readonly scroll: number;
  readonly roles: ActorStyles;
  readonly windowColor: string;
  readonly hover: {readonly id: string; readonly control: PendingControl} | null;
}
export interface PendingPreview {
  readonly lines: readonly PendingLine[];
  readonly height: number;
  /** The scroll actually used and the most it can be. */
  readonly scroll: number;
  readonly maxScroll: number;
  /** Body rows visible at once. */
  readonly bodyHeight: number;
}

/** The sender's glyph, name and colour, the kind and the title of an entry: the header words of its preview. */
function previewHead(entry: PendingEntry, roles: ActorStyles): {who: string; color: string; rest: string} {
  if (entry.kind === 'queued') return {who: '❯ You', color: palette.fg, rest: ' · queued · ' + (entry.text.split('\n').find(line => line.trim())?.trim() ?? '')};
  const item = entry.item, style = ownerStyle(item.from, roles);
  return {who: (style?.symbol ?? '◇') + ' ' + (style?.name ?? names(item.from, roles)), color: ownerColor(item.from, roles), rest: ` · ${item.kind} · ${item.title.replace(/\s+/g, ' ')}`};
}

/**
 * The panel a click on a row opens: a framed header (`<glyph> <Sender> · <kind> · <title>`), the full Markdown body (several reports of one row in time order under
 * `1/2`, `2/2` headers) scrolled to `scroll`, and a footer with `Send now`, `Discard` (the user's own message only) and `Close`.
 */
export function previewPanel(input: PreviewInput): PendingPreview {
  const {entry, width, roles, windowColor, hover} = input;
  const hovered = (control: PendingControl) => hover?.id === entry.id && hover.control === control;
  const inner = Math.max(1, width - 4);
  const color = entry.kind === 'mailbox' ? ownerColor(entry.item.from, roles) : windowColor;
  const builder = createBuilder(inner, null, roles, color);
  const frame = {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  const bodies = entry.kind === 'queued' ? [{time: entry.time, body: entry.text}] : entry.item.entries;
  bodies.forEach((body, index) => {
    if (bodies.length > 1) {
      if (index) builder.pushFramedLine(`preview:${entry.id}:${index}:gap`, color, [{text: ' ', color: palette.muted}], frame);
      builder.pushFramedLine(`preview:${entry.id}:${index}:label`, color, [{text: `${index + 1}/${bodies.length}`, color: palette.strong, bold: true}, {text: ' · ' + TIME.format(body.time), color: palette.muted}], frame);
    }
    builder.pushMarkdown(`preview:${entry.id}:${index}`, body.body.trim() || '(empty)', color, frame, color);
  });
  const rows = builder.rows;
  const height = Math.max(3, Math.min(input.maxHeight, rows.length + 2));
  const bodyHeight = Math.max(1, height - 2);
  const maxScroll = Math.max(0, rows.length - bodyHeight);
  const scroll = Math.min(Math.max(0, input.scroll), maxScroll);
  const border = (text: string, extra: Partial<PendingSegment> = {}): PendingSegment => ({text, color: windowColor, ...extra});

  // Header: `╭─ ⊞ Techne · report · title ─────╮`
  const head = previewHead(entry, roles);
  const whoText = clipLine(head.who, Math.max(1, width - 6));
  const restText = clipLine(head.rest, Math.max(0, width - 6 - stringWidth(whoText)));
  const headFill = Math.max(0, width - 4 - stringWidth(whoText) - stringWidth(restText) - 1);
  const header: PendingLine = {kind: 'preview', entryId: entry.id, hits: [], segments: [
    border('╭─ '), {text: whoText, color: head.color, bold: true}, {text: restText, color: palette.fg}, border(' ' + '─'.repeat(headFill) + '╮'),
  ]};

  // Body rows between `│ … │`, padded to the inner width.
  const body = rows.slice(scroll, scroll + bodyHeight).map((row, index): PendingLine => {
    // The frame's own border stands where the timeline draws its rail: the gutter keeps the content aligned, blank.
    const rail = row.gutterCols > 0 ? {text: ' '.repeat(Math.min(row.gutterCols, 2)), color: palette.fg} : undefined;
    const pieces = presentedSegments(row, scroll + index, null, false);
    const used = (rail ? stringWidth(rail.text) : 0) + pieces.reduce((sum, piece) => sum + stringWidth(piece.text), 0);
    return {kind: 'preview', entryId: entry.id, hits: [], segments: [
      border('│ '),
      ...(rail ? [{text: rail.text, color: rail.color}] : []),
      ...pieces.map((piece): PendingSegment => ({text: piece.text, color: piece.color ?? palette.fg, ...(piece.bg ?? row.bg ? {bg: piece.bg ?? row.bg!} : {}),
        ...(piece.bold ? {bold: true} : {}), ...(piece.italic ? {italic: true} : {}), ...(piece.underline ? {underline: true} : {})})),
      {text: ' '.repeat(Math.max(0, inner - used)), color: palette.fg},
      border(' │'),
    ]};
  });

  // Footer: `╰─ Send now  Discard  Close ───── Esc closes · ↑↓ scroll ─╯`
  const buttons: Array<{label: string; control: PendingControl}> = [
    {label: 'Send now', control: 'previewSend'}, ...(entry.kind === 'queued' ? [{label: 'Discard', control: 'previewDiscard' as const}] : []), {label: 'Close', control: 'previewClose'},
  ];
  const footerSegments: PendingSegment[] = [border('╰─ ')];
  const footerHits: PendingHit[] = [];
  let x = 3;
  buttons.forEach((button, index) => {
    if (index) {footerSegments.push({text: '  ', color: palette.muted}); x += 2;}
    const on = hovered(button.control);
    footerSegments.push({text: button.label, color: on ? windowColor : palette.fg, bold: true, underline: on, control: button.control});
    footerHits.push({x0: x, x1: x + stringWidth(button.label), control: button.control, id: entry.id});
    x += stringWidth(button.label);
  });
  const hint = maxScroll > 0 ? 'Esc closes · wheel or ↑↓ scrolls' : 'Esc closes';
  const hintRoom = width - x - 1 - 3 - 2;
  const hintText = hintRoom >= stringWidth(hint) ? hint : '';
  const footFill = Math.max(0, width - x - 2 - (hintText ? stringWidth(hintText) + 3 : 0));
  footerSegments.push(border(' ' + '─'.repeat(footFill) + (hintText ? ' ' : '')), ...(hintText ? [{text: hintText, color: palette.muted}, border(' ─')] : []), border('╯'));
  const footer: PendingLine = {kind: 'preview', entryId: entry.id, hits: footerHits, segments: footerSegments};
  return {lines: [header, ...body, footer], height: body.length + 2, scroll, maxScroll, bodyHeight};
}

/** The control under screen column `x` of `line`. */
export function pendingHitAt(line: PendingLine | undefined, x: number): PendingHit | undefined {
  return line?.hits.find(hit => x >= hit.x0 && x < hit.x1);
}

/** True when the inbox just received its first item (it was empty, now is not); `previous` is undefined before the first look, which never counts. */
export const inboxArrived = (previous: number | undefined, count: number): boolean => previous === 0 && count > 0;
