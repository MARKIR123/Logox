import {expanderId, peerBlockId, peerBodyId, speakerHeaderId} from './fold-id.js';
import {cast} from '../../actors/ensemble.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {expandedTint, quietRail} from '../appearance/colors.js';
import {hoverStyle} from '../appearance/hover.js';
import {foldMark, FOLD_MARK_COLS} from './fold-mark.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import {patchRow, SEPARATOR, type createBuilder, type FrameWrap, type SceneAction, type SceneSegment} from './scene.js';
import {pushExpander, TOOL_BODY_LINES} from './tool-card.js';
import {isWakeBatch, parsePeerEnvelope, parseWakeEnvelope, splitEvents, type PeerEnvelope} from '../../runtime/envelope.js';
import {inputKind} from '../../runtime/provenance.js';
import type {Message} from '../../runtime/contracts.js';

/** The incoming text of a message as peer messages: a wake batch (`[Event …]`) yields one peer block per event. Other input yields one block. */
export function incomingEnvelopes(message: Pick<Message, 'id' | 'text' | 'ownerId' | 'source' | 'inputKind'>): {id: string; peer: PeerEnvelope; interrupt: boolean}[] {
  const kind = inputKind(message), wake = (kind === 'actor' || kind === 'collaboration') && isWakeBatch(message.text);
  const envelopes = wake ? splitEvents(message.text) : [message.text];
  return envelopes.map((envelope, index) => ({id: peerBlockId(message.id, index, envelopes.length),
    peer: wake ? parseWakeEnvelope(envelope) : parsePeerEnvelope(envelope), interrupt: kind === 'collaboration_interrupt'}));
}

/** The dim words after the sender: `report` (and `+N`), `broadcast` or `ask`, then `interrupt`. */
export function peerTags(peer: PeerEnvelope, interrupt = false): string[] {
  return [...(peer.report ? ['report', ...(peer.supplements ? ['+' + peer.supplements] : [])] : peer.broadcast ? ['broadcast'] : peer.ask ? ['ask'] : []),
    ...(interrupt || peer.interrupt ? ['interrupt'] : [])];
}

export interface PeerBlock {
  /** Message id: the header row's `messageId`; body rows use `<id>-body`. */
  readonly id: string;
  /** Sender actor id. */
  readonly from: string;
  /** Dim words after the sender: `ask`, `broadcast`, `interrupt` (joined with ` · `). */
  readonly tags: readonly string[];
  readonly summary?: string | undefined;
  readonly body: string;
  /** Open: the body shows under the header (fold `<id>-more`). Ignored for the person's own words (`speaker`), which always show whole. */
  readonly expanded: boolean;
  readonly frame?: FrameWrap | undefined;
  /** Draw in the nested form (sender glyph beside the header, a sender-coloured `│ ` bar beside the body) on a frame that is not itself nested: the card's header frame, so the block sits at the actor's own level. */
  readonly breakout?: boolean | undefined;
  readonly roles?: ActorStyles | undefined;
  /** Replaces the actor identity of `from` (the person typing to an actor: their name, `❯` and the user colour). */
  readonly speaker?: {readonly name: string; readonly glyph: string; readonly color: string} | undefined;
  /**
   * A `speaker` block that folds like a peer's (fold mark, tint, a click toggles; the title takes the whole header row). An empty `speaker.name` leaves the name out:
   * the glyph on the rail says whose words these are (the user's queued messages in the Inbox list).
   */
  readonly fold?: boolean | undefined;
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
  const headerFrame = nested ? inset(stringWidth(glyph) >= 2 ? glyph : glyph + ' ', color) : outer;
  const frame = nested ? inset('│ ', quietRail(color)) : outer;
  const pieces: SceneSegment[] = block.speaker?.name === '' ? [] : [
    {text: style?.name ?? block.from, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0},
  ];
  const folding = (!block.speaker || block.fold === true) && block.body.trim().length > 0;
  const title = block.summary ?? (folding ? block.body.split('\n').map(line => line.trim()).find(Boolean) : undefined);
  // The block is the sender's own (its rail, bar and band are the sender's colour), so its hover lights in the sender's colour, not the hosting window's.
  const foldId = expanderId(block.id), lit = folding && builder.hoveredFoldId === foldId;
  const push = (text: string) => {
    if (pieces.length) pieces.push({text: SEPARATOR, color: palette.muted, separator: true});
    pieces.push({text, ...hoverStyle(lit, color, {color: palette.muted})});
  };
  block.tags.forEach(push);
  if (title) {
    // A folding speaker block clips its title to the room the row has left; the others keep a fixed reserve for the stats a peer header carries.
    const taken = pieces.reduce((sum, piece) => sum + stringWidth(piece.text), 0) + (pieces.length ? SEPARATOR.length : 0);
    push(clipLine(title.replace(/\s+/g, ' '), block.fold ? Math.max(1, frame.innerWidth - taken - FOLD_MARK_COLS) : Math.max(8, frame.innerWidth - 24 - FOLD_MARK_COLS)));
  }
  if (folding) pieces.push(foldMark(block.expanded, lit, color));
  const headerAt = builder.rows.length;
  builder.pushFramedLine(block.id, color, pieces, headerFrame);
  if (!nested) builder.rows[headerAt] = patchRow(builder.rows[headerAt]!, {railGlyph: glyph});
  if (!folding) {
    if (block.body.trim()) builder.pushMarkdown(peerBodyId(block.id), block.body, color, frame, color);
    return;
  }
  if (block.expanded) builder.pushMarkdown(peerBodyId(block.id), block.body, color, frame, color);
  // The band is the block's own columns: inside a card it starts after the card's frame segments and stops before its right edge; at top level it takes the rail cell too.
  const action: SceneAction = {kind: 'toggle_fold', foldId};
  const band = {color: expandedTint(color, (block.frame?.depth ?? 0) + 1), from: outer.leftCols, to: outer.leftCols + outer.innerWidth, rail: !block.frame, open: block.expanded};
  for (let index = headerAt; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    builder.rows[index] = patchRow(row, {action, hover: {foldId, startCol: 0, endCol: builder.width}, hits: [{startCol: row.gutterCols, endCol: builder.width, action}], band,
      ...(block.expanded && index === headerAt ? {foldHead: foldId} : {})});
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
  const frame: FrameWrap = {...outer, leftSegments: [...outer.leftSegments, {text: stringWidth(glyph) >= 2 ? glyph : glyph + ' ', color, ...(outer.bg ? {bg: outer.bg} : {})}],
    leftCols: outer.leftCols + 2, innerWidth: outer.innerWidth - 2};
  builder.pushFramedLine(block.id, color, [{text: style?.name ?? block.who, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0}], frame);
}

/**
 * The one rule of a speaker sequence (the timeline and an actor card's transcript): a speaker's rows open with its name whenever another speaker held the
 * stage (`blank` first, where the host spaces blocks apart); an incoming block (the person's or a peer's words, which draw their own header) leaves nobody on
 * stage. `within` spaces rows inside the speaker's own block. A draw that adds nothing leaves no name behind.
 */
export interface SpeakerSequence {
  onStage: string | null;
  speak(who: string, id: string, draw: () => void, within?: () => void): void;
  incoming(draw: () => void): void;
}

export function speakerSequence(builder: ReturnType<typeof createBuilder>, options: {roles?: ActorStyles | undefined; frame?: FrameWrap | undefined; breakout?: boolean; blank?: () => void; onStage?: string | null}): SpeakerSequence {
  const sequence: SpeakerSequence = {
    onStage: options.onStage ?? null,
    speak(who, id, draw, within) {
      if (sequence.onStage === who) {within?.(); draw(); return;}
      const at = builder.rows.length;
      options.blank?.();
      pushSpeakerHeader(builder, {id: speakerHeaderId(id), who, frame: options.frame, breakout: options.breakout, roles: options.roles});
      const after = builder.rows.length;
      draw();
      if (builder.rows.length === after) builder.rows.length = at; else sequence.onStage = who;
    },
    incoming(draw) {
      options.blank?.();
      draw();
      sequence.onStage = null;
    },
  };
  return sequence;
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
