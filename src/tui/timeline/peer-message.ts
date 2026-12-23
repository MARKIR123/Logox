import {expanderId, peerBlockId, peerBodyId} from './fold-id.js';
import {cast} from '../../actors/ensemble.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {expandedTint, faintColor, quietRail} from '../appearance/colors.js';
import {hoverStyle} from '../appearance/hover.js';
import {foldMark, FOLD_MARK_COLS} from './fold-mark.js';
import {clipEllipsis, clipLine, displayWidth} from '../terminal/text.js';
import {contentSpan, patchRow, tintHits, SEPARATOR, type createBuilder, type FrameWrap, type SceneAction, type SceneSegment} from './scene.js';
import {pushExpander, TOOL_BODY_LINES} from './tool-card.js';
import {LEAD, pushCornerRow} from './corner-core.js';
import {isWakeBatch, parsePeerEnvelope, parseWakeEnvelope, splitEvents, type PeerEnvelope} from '../../runtime/envelope.js';
import {inputKind} from '../../runtime/provenance.js';
import type {ImageAttachment} from '../../context/images.js';
import {pushImageProse} from './image-links.js';
import type {Message} from '../../runtime/contracts.js';

/** Reply bodies live at arrival. Give each one a stable click target, even when the request card is closed. */
export function pushReplyReferences(builder: ReturnType<typeof createBuilder>, replies: readonly Message[], frame?: FrameWrap): void {
  const room = (frame?.innerWidth ?? builder.contentWidth) - displayWidth(LEAD);
  const color = frame?.surfaceColor ?? builder.surfaceColor;
  replies.forEach((reply, index) => {
    const id = 'reply-link:' + reply.id;
    const number = String(index + 1) + '. ';
    const full = reply.externalReport!.sender;
    const available = room - displayWidth(number + SEPARATOR);
    // The service is already on the request. Preserve the distinct name before spending cells on a jump label.
    const sender = displayWidth(full + '→') > available ? full.split(SEPARATOR).at(-1)! : full;
    const link = available >= displayWidth(sender + 'Go to reply') ? 'Go to reply' : available >= displayWidth(sender + 'Reply →') ? 'Reply →' : '→';
    const pieces = [{text: number + clipEllipsis(sender, available - displayWidth(link))},
      {text: SEPARATOR}, {text: link, color, underline: builder.hoveredFoldId === id}];
    const drawn = pushCornerRow(builder, id, pieces, frame);
    const at = builder.rows.length - 1, row = builder.rows[at]!;
    const span = {startCol: row.gutterCols + displayWidth(LEAD), endCol: row.gutterCols + drawn};
    builder.rows[at] = patchRow(row, {hover: {foldId: id, ...span}, hoverColor: color,
      hits: [{...span, action: {kind: 'jump_message', value: reply.id, openFold: expanderId(reply.id)}}]});
  });
}

/** The incoming text of a message as peer messages: a wake batch (`[Event …]`) yields one peer block per event. Other input yields one block. */
export function incomingEnvelopes(message: Pick<Message, 'id' | 'text' | 'ownerId' | 'source' | 'inputKind'>): {id: string; peer: PeerEnvelope; interrupt: boolean}[] {
  const kind = inputKind(message), wake = (kind === 'actor' || kind === 'collaboration') && isWakeBatch(message.text);
  const envelopes = wake ? splitEvents(message.text) : [message.text];
  return envelopes.map((envelope, index) => ({id: peerBlockId(message.id, index, envelopes.length),
    peer: wake ? parseWakeEnvelope(envelope) : parsePeerEnvelope(envelope), interrupt: kind === 'collaboration_interrupt'}));
}

/** The dim words after the sender and recipient: `report`, `ask` or `reply`, then `interrupt` (a broadcast says so by its recipient, `→ all`). */
export function peerTags(peer: PeerEnvelope, interrupt = false): string[] {
  return [...(peer.report ? ['report'] : peer.ask ? ['ask'] : peer.reply ? ['reply'] : []),
    ...(interrupt || peer.interrupt ? ['interrupt'] : [])];
}

/** Rows a message between actors takes at most to be read whole, never folded (the sender's `SendMessage` row uses the same limit). */
export const SHORT_PEER_ROWS = 2;
export const SHORT_PEER_COLS = 80;
/** Only a single line of plain prose qualifies, even on a wide terminal. */
export function isShortMessage(body: string, width: number): boolean {
  const text = body.trim();
  return !!text && !/[\r\n`]|^(?:~~~|\||#{1,6}\s)/.test(text)
    && displayWidth(text) <= Math.min(SHORT_PEER_COLS, width * SHORT_PEER_ROWS);
}

/**
 * A released report drawn as a delivery, not as chat: `Sender · Report · <task>` with the activity's end state docked right, and one `⎿` row under it with the
 * report's first sentence and what the runtime recorded (files and their line counts, failed calls). Open, the body reads in place and the `⎿` row closes it
 * with the facts and `Go to card`, which scrolls to the card of the activity.
 */
export interface ReportReceipt {
  /** `Done` / `Failed` / `Stopped` and its colour; empty while the activity is unknown. */
  readonly status: {readonly text: string; readonly color: string};
  readonly conclusion: string;
  /** Runtime-measured facts, already joined (`pelican.svg +412 −0 · 1 failed call`); empty when nothing was recorded. */
  readonly facts: string;
  /** The activity id: its card's header row, the target of `Go to card`. */
  readonly card?: string | undefined;
}

export interface PeerBlock {
  /** Message id: the header row's `messageId`; body rows use `<id>-body`. */
  readonly id: string;
  /** Sender actor id. */
  readonly from: string;
  /** Recipient: an actor id, or `all` for a broadcast. Drawn `Sender → Recipient` so a message never relies on which window it is read in. */
  readonly to?: string | undefined;
  /** Dim words after the sender: `ask`, `broadcast`, `interrupt` (joined with ` · `). */
  readonly tags: readonly string[];
  readonly summary?: string | undefined;
  readonly body: string;
  readonly attachments?: readonly ImageAttachment[] | undefined;
  /** Open: the body shows under the header (fold `<id>-more`). Ignored for the person's own words (`speaker`), which always show whole. */
  readonly expanded: boolean;
  readonly frame?: FrameWrap | undefined;
  /** Draw in the nested form (sender glyph beside the header, a sender-coloured `│ ` bar beside the body) on a frame that is not itself nested: the card's header frame, so the block sits at the actor's own level. */
  readonly breakout?: boolean | undefined;
  readonly roles?: ActorStyles | undefined;
  /** Replaces the actor identity of `from` (the person typing to an actor: their name, `❯` and the user colour; an assignment row: `» Assignment` in the sender's colour). */
  readonly speaker?: {readonly name: string; readonly glyph: string; readonly color: string} | undefined;
  /**
   * A `speaker` block that folds like a peer's (fold mark, tint, a click toggles; the title takes the whole header row). An empty `speaker.name` leaves the name out:
   * the glyph on the rail says whose words these are (the user's queued messages in the Inbox list).
   */
  readonly fold?: boolean | undefined;
  /** One row per item (the Inbox list): no lead-in row under a folded header. */
  readonly compact?: boolean | undefined;
  /** Share header space between sender and subject; recover clipped fields when expanded. */
  readonly fitSender?: boolean;
  /** Draw as a report receipt (`ReportReceipt`) instead of a chat block. */
  readonly report?: ReportReceipt | undefined;
}

/**
 * Someone's words drawn like a speaker's turn (the anatomy of the person's own message): the sender's glyph and colour on the rail, `Sender · tags · title` as the
 * header (no recipient: the window it is shown in is the recipient's), then the Markdown body. The person's own words (`speaker`) always show whole. Anyone
 * else's (a peer message, a released report, a wake event) fold to the header alone, its title the summary or else the body's first line; the whole block is one
 * control: a click opens or closes it (fold `<id>-more`). The header ends in the fold mark (`fold-mark.ts`) and hovering lights only its text in the sender colour, never a
 * background; an open block carries the expanded tint (`expandedTint`, which follows the `Tool card tint` setting) and its header pins at the top (`foldHead`).
 */
export function pushPeerMessage(builder: ReturnType<typeof createBuilder>, block: PeerBlock): void {
  const roles = block.roles ?? cast;
  const style = block.speaker ? {name: block.speaker.name, symbol: block.speaker.glyph} : ownerStyle(block.from, roles);
  const color = block.speaker?.color ?? ownerColor(block.from, roles);
  const outer: FrameWrap = block.frame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  // Inside a card (a nested frame) the row gutter belongs to the timeline around the card, so the message draws its own rail within the frame:
  // the sender glyph on the header row, a sender-coloured bar beside the body. At top level (the recipient's own window) the gutter rail is the message's.
  const nested = Boolean(block.frame?.nested || block.breakout) && outer.innerWidth > 4;
  const inset = (text: string, segmentColor: string): FrameWrap => ({...outer, leftSegments: [...outer.leftSegments, {text, color: segmentColor, ...(outer.bg ? {bg: outer.bg} : {})}],
    leftCols: outer.leftCols + 2, innerWidth: outer.innerWidth - 2});
  const glyph = style?.symbol ?? '◇';
  const headerFrame = nested ? inset(displayWidth(glyph) >= 2 ? glyph : glyph + ' ', color) : outer;
  const frame = nested ? inset('│ ', quietRail(color)) : outer;
  const name = style?.name ?? block.from;
  // Long sender labels must leave room for the subject and the fold mark.
  const flexible = block.fitSender;
  const nameRoom = headerFrame.innerWidth - FOLD_MARK_COLS;
  const shown = flexible ? clipLine(name, Math.max(1, nameRoom - (block.summary ? Math.min(10, Math.floor(nameRoom / 2)) : 0))) : name;
  const pieces: SceneSegment[] = block.speaker?.name === '' ? [] : [
    {text: shown, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0},
  ];
  if (block.to && pieces.length) {
    const target = block.to === 'all' ? undefined : ownerStyle(block.to, roles);
    pieces.push({text: ' → ', color: palette.muted}, {text: target?.name ?? block.to, color: block.to === 'all' ? palette.muted : ownerColor(block.to, roles), selectionKey: block.id + ':to', selectionOffset: 0});
  }
  // Count target tags, but don't reserve an arrow to decide whether the full prompt fits.
  // A stale open state after resizing must not paint the same words twice.
  const complete = block.fold && block.speaker?.name === '' && !block.report && block.summary === block.body.trim() &&
    !/[\r\n\t]/.test(block.body) && displayWidth([...block.tags, block.summary].join(SEPARATOR)) <= headerFrame.innerWidth;
  // A short message between actors (it has a recipient) is read where it lands: no fold, no click (`isShortMessage`). A brief, a report and anything longer fold to the header.
  const short = Boolean(block.to) && !block.speaker && !block.tags.includes('report') && isShortMessage(block.body, frame.innerWidth);
  const folding = !complete && (!block.speaker || block.fold === true) && block.body.trim().length > 0 && !short;
  const title = block.summary ?? (folding && (!block.to || block.body.trim().includes('\n')) ? block.body.split('\n').map(line => line.trim()).find(Boolean) : undefined);
  // The block is the sender's own (its rail, bar and band are the sender's colour), so its hover lights in the sender's colour, not the hosting window's.
  const foldId = expanderId(block.id), lit = folding && builder.hoveredFoldId === foldId;
  const push = (text: string) => {
    if (pieces.length) pieces.push({text: SEPARATOR, color: palette.muted, separator: true});
    pieces.push({text, ...hoverStyle(lit, color, {color: palette.muted})});
  };
  if (block.report) pieces.push({text: SEPARATOR, color: palette.muted, separator: true}, {text: 'Report', ...hoverStyle(lit, color, {color: palette.fg}), bold: true});
  block.tags.filter(tag => !(block.report && tag === 'report')).forEach(push);
  const status = block.report?.status.text;
  const overflow = shown !== name ? [name] : [];
  if (title) {
    // Reserve the actual docked status before fitting the report title.
    const taken = pieces.reduce((sum, piece) => sum + displayWidth(piece.text), 0) + (pieces.length ? SEPARATOR.length : 0);
    const room = block.fold || block.report ? frame.innerWidth - taken - FOLD_MARK_COLS - (status ? displayWidth(status) + 1 : 0)
      : Math.max(8, frame.innerWidth - 24 - FOLD_MARK_COLS);
    const fitted = complete ? title : clipLine(title.replace(/\s+/g, ' '), room);
    if (flexible && fitted !== title) overflow.push(title);
    if (fitted) push(fitted);
  }
  if (folding) pieces.push(foldMark(block.expanded, lit, color));
  const headCols = pieces.reduce((sum, piece) => sum + displayWidth(piece.text), 0);
  // A receipt docks the activity's end state at the right edge, like a card's status.
  if (status && headCols + 1 + displayWidth(status) <= headerFrame.innerWidth) pieces.push({text: ' '.repeat(headerFrame.innerWidth - headCols - displayWidth(status))}, {text: status, color: block.report!.status.color});
  const headerAt = builder.rows.length;
  builder.pushFramedLine(block.id, color, pieces, headerFrame);
  if (!nested) builder.rows[headerAt] = patchRow(builder.rows[headerAt]!, {railGlyph: glyph,
    ...(!block.speaker && style && (block.to || block.report) ? {marginTarget: {
      kind: 'peer' as const, id: block.id, owner: block.from, text: block.body,
    }} : {})});
  if (!folding) {
    if (!complete && block.attachments?.length) pushImageProse(builder, peerBodyId(block.id), block.body, block.attachments, color, frame);
    else if (!complete && block.body.trim()) builder.pushMarkdown(peerBodyId(block.id), block.body, color, frame, color, short ? palette.muted : palette.fg);
    return;
  }
  if (block.expanded) {
    if (overflow.length) builder.pushProse(block.id + '-subject', overflow.join(SEPARATOR), color, 'header', frame);
    builder.pushMarkdown(peerBodyId(block.id), block.body, color, frame, color);
  }
  // Folded, a faint lead-in row says how it starts (the first body line the title does not already say), so a message is never just a subject line.
  // A report's is its `⎿` row: the first sentence and the recorded facts.
  const lead = block.expanded || block.speaker || block.report || block.compact ? undefined : block.body.split('\n').map(line => line.trim()).filter(Boolean).find(line => line !== title?.trim());
  let leadAt = builder.rows.length;
  if (lead) {
    // `…` says there is more: the lead-in was clipped, or the body goes on past it.
    const flat = lead.replace(/\s+/g, ' '), room = Math.max(1, frame.innerWidth - 2), clipped = clipLine(flat, room);
    const more = Boolean(block.to) || clipped !== flat || block.body.trim().replace(/\s+/g, ' ') !== flat;
    builder.pushFramedLine(block.id + '-lead', color, [{text: more && !clipped.endsWith("…") ? clipped.trimEnd() + " …" : clipped, color: faintColor()}], frame);
  }
  const receipt = block.report, goto = receipt?.card ? block.id + '-card' : undefined;
  let gotoSpan: {startCol: number; endCol: number} | undefined;
  if (receipt) {
    const sep: SceneSegment = {text: SEPARATOR, color: palette.muted, separator: true};
    // Never leave a jump hit on clipped facts when its label would be off the edge.
    const room = frame.innerWidth - displayWidth(LEAD);
    const link = block.expanded && goto && room >= displayWidth('Go to card') ? 'Go to card' : '';
    const parts = block.expanded ? [link ? clipLine(receipt.facts, room - displayWidth(link + SEPARATOR)) : receipt.facts] : [receipt.conclusion, receipt.facts];
    const pieces = parts.filter(Boolean).flatMap((part, index): SceneSegment[] => [...index ? [sep] : [], {text: part, color: index === 0 && !block.expanded ? palette.fg : palette.muted}]);
    if (link) pieces.push(...pieces.length ? [sep] : [], {text: link, ...hoverStyle(builder.hoveredFoldId === goto, color, {color: palette.muted})});
    if (pieces.length) {
      leadAt = builder.rows.length;
      const drawn = pushCornerRow(builder, block.id + '-receipt', pieces, {...frame, surfaceColor: color}); // the sender's rail, like its body and lead-in rows
      const row = builder.rows[leadAt]!;
      if (link) gotoSpan = {startCol: row.gutterCols + drawn - displayWidth(link), endCol: row.gutterCols + drawn};
    }
  }
  const leadRow = (index: number) => (lead || (receipt && !block.expanded)) && index === leadAt;
  // The band is the block's own columns: inside a card it starts after the card's frame segments and stops before its right edge; at top level it takes the rail cell too.
  // The header highlights up to the fold mark. The open band closes on a click anywhere not claimed by a child.
  const action: SceneAction = {kind: 'toggle_fold', foldId};
  const span = contentSpan(builder.rows[headerAt]!, headCols);
  const band = {color: expandedTint(color, (block.frame?.depth ?? 0) + 1), from: outer.leftCols, to: outer.leftCols + outer.innerWidth, rail: !block.frame, open: block.expanded};
  for (let index = headerAt; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    // The lead-in row is part of the folded header: it lights and opens with it. An open receipt's `Go to card` is its own control.
    const jump = gotoSpan && index === leadAt ? [{...gotoSpan, action: {kind: 'jump_message', value: receipt!.card!} as SceneAction}] : [];
    if (jump.length) {builder.rows[index] = patchRow(row, {hover: {foldId: goto!, ...gotoSpan!}, hits: [...jump, ...tintHits(band.from, band.to, action)], band}); continue;}
    builder.rows[index] = patchRow(row, index === headerAt ? {action, hover: {foldId, ...span}, hits: [{...span, action}, ...block.expanded ? tintHits(band.from, band.to, action) : []], band, ...(block.expanded ? {foldHead: foldId} : {})}
      : leadRow(index) ? {hover: {foldId, ...contentSpan(row)}, hits: [{...contentSpan(row), action}], band}
      : {hits: [...row.hits ?? [], ...block.expanded ? tintHits(band.from, band.to, action) : []], band});
  }
}

/**
 * The actor's own speaker header when it resumes after an incoming block (`pushPeerMessage`): in its own window the round's turn header (`pushTurnHeader`),
 * inside a card the nested form of a peer header (glyph in the rail slot, bold name). The caller decides when one is due.
 */
export function pushSpeakerHeader(builder: ReturnType<typeof createBuilder>, block: {id: string; who: string; frame?: FrameWrap | undefined; breakout?: boolean | undefined; roles?: ActorStyles | undefined}): void {
  if (!block.frame || !(block.frame.nested || block.breakout) || block.frame.innerWidth <= 4) {builder.pushTurnHeader(block.id, block.who); return;}
  const roles = block.roles ?? cast, style = ownerStyle(block.who, roles), color = ownerColor(block.who, roles), glyph = style?.symbol ?? '◇';
  const outer = block.frame;
  const frame: FrameWrap = {...outer, leftSegments: [...outer.leftSegments, {text: displayWidth(glyph) >= 2 ? glyph : glyph + ' ', color, ...(outer.bg ? {bg: outer.bg} : {})}],
    leftCols: outer.leftCols + 2, innerWidth: outer.innerWidth - 2};
  builder.pushFramedLine(block.id, color, [{text: style?.name ?? block.who, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0}], frame);
}

/**
 * The body of a peer message (`pushPeerMessage`) and of an expanded row of the pending list: Markdown capped at `collapsedLines` rows (default 12) with the shared
 * `… N more lines` expander (fold `<id>-more`). Returns whether the body is longer than the cap, so the caller can make its header toggle the fold too.
 */
export function pushPeerBody(builder: ReturnType<typeof createBuilder>, block: {id: string; body: string; expanded: boolean; color: string; frame: FrameWrap; collapsedLines?: number | undefined; less?: boolean}): boolean {
  const cap = block.collapsedLines ?? TOOL_BODY_LINES;
  const bodyAt = builder.rows.length;
  builder.pushMarkdown(peerBodyId(block.id), block.body, block.color, block.frame, block.color);
  const total = builder.rows.length - bodyAt;
  const collapsible = total > cap;
  if (collapsible && !block.expanded) builder.rows.length = bodyAt + cap;
  // `less: false`: an open body ends without a `show less` row (its header folds it).
  if (collapsible && (!block.expanded || block.less !== false)) pushExpander(builder, block.id, block.color, block.frame, total - cap, block.expanded ? 'less' : 'lines');
  return collapsible;
}
