import {expanderId, peerBlockId, peerBodyId, speakerHeaderId} from './fold-id.js';
import {cast} from '../../actors/ensemble.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {quietRail} from '../appearance/colors.js';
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
/** A released report shows its header and this many body rows until opened. */
export const REPORT_COLLAPSED_LINES = 3;

export interface PeerBlock {
  /** Message id: the header row's `messageId`; body rows use `<id>-body`. */
  readonly id: string;
  /** Sender actor id. */
  readonly from: string;
  /** Dim words after the sender: `ask`, `broadcast`, `interrupt` (joined with ` · `). */
  readonly tags: readonly string[];
  readonly summary?: string | undefined;
  readonly body: string;
  readonly expanded: boolean;
  /** Body rows shown before the `… N more lines` expander (default `TOOL_BODY_LINES`, 12). */
  readonly collapsedLines?: number | undefined;
  readonly frame?: FrameWrap | undefined;
  /** Draw in the nested form (sender glyph beside the header, a sender-coloured `│ ` bar beside the body) on a frame that is not itself nested: the card's header frame, so the block sits at the actor's own level. */
  readonly breakout?: boolean | undefined;
  readonly roles?: ActorStyles | undefined;
  /** Replaces the actor identity of `from` (the person typing to an actor: their name, `❯` and the user colour). */
  readonly speaker?: {readonly name: string; readonly glyph: string; readonly color: string} | undefined;
}

/**
 * A peer message drawn like a speaker's turn (the same anatomy as the person's own message): the sender's glyph and colour on the rail, `Sender · tags · summary`
 * (no recipient: the window it is shown in is the recipient's; a broadcast carries the `broadcast` tag) as the header, then the Markdown body. A body longer than
 * its cap (12 rows; a report 3) folds: the header ends in `▸`/`▾` and the whole header row toggles fold `<id>-more`, folded the `… N more lines` row toggles it too;
 * open there is no `show less` row, and the header pins at the top while the body is read (`foldHead`).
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
  const pieces: SceneSegment[] = [
    {text: style?.name ?? block.from, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0},
  ];
  for (const text of [...block.tags, ...(block.summary ? [clipLine(block.summary.replace(/\s+/g, ' '), Math.max(8, frame.innerWidth - 24))] : [])]) {
    pieces.push({text: SEPARATOR, color: palette.muted, separator: true}, {text, color: palette.muted});
  }
  const foldId = expanderId(block.id), action: SceneAction = {kind: 'toggle_fold', foldId};
  const headerAt = builder.rows.length;
  // The header, then the body; a body longer than its cap redraws the header with the arrow at its far right, like a card's.
  const draw = (arrow?: string): {end: number; collapsible: boolean} => {
    const used = pieces.reduce((sum, piece) => sum + stringWidth(piece.text), 0), room = headerFrame.innerWidth - used - 1;
    const line = arrow && room >= 2 ? [...pieces, {text: ' '.repeat(room), color: palette.muted}, {text: arrow, color: palette.muted}] : pieces;
    builder.pushFramedLine(block.id, color, line, headerFrame);
    const end = builder.rows.length;
    if (!nested) builder.rows[headerAt] = patchRow(builder.rows[headerAt]!, {railGlyph: glyph});
    return {end, collapsible: pushPeerBody(builder, {id: block.id, body: block.body, expanded: block.expanded, color, frame, collapsedLines: block.collapsedLines, less: false})};
  };
  if (!draw().collapsible) return;
  builder.rows.length = headerAt;
  const {end} = draw(block.expanded ? '▾' : '▸');
  for (let index = headerAt; index < end; index++) {
    const row = builder.rows[index]!;
    builder.rows[index] = patchRow(row, {action, hover: {foldId, startCol: row.gutterCols, endCol: builder.width}, hits: [{startCol: row.gutterCols, endCol: builder.width, action}],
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
