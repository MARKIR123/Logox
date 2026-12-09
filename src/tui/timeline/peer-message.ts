import {cast} from '../../actors/ensemble.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import {patchRow, SEPARATOR, type createBuilder, type FrameWrap, type SceneAction, type SceneSegment} from './scene.js';
import {expanderId, pushExpander, TOOL_BODY_LINES} from './tool-card.js';

/** What the runtime's collaboration envelopes (`src/actors/collaboration.ts`, `src/actors/ensemble.ts`) say about an incoming peer message. */
export interface PeerMessage {
  /** The sender's actor id, lower case. */
  readonly from?: string;
  /** The label the sender gave the message. */
  readonly summary?: string;
  readonly broadcast: boolean;
  /** The sender expects an answer (the `[Question for you…]` line). */
  readonly ask: boolean;
  /** The envelope read `[Interrupt from …]`. */
  readonly interrupt: boolean;
  /** The text without its envelope lines. */
  readonly body: string;
}

const HEADER = /^\[(Message|Broadcast|Interrupt) from ([^\]·]+?)(?: · ([^\]]*))?\][ \t]*(?:\r?\n|$)/u;
const QUESTION = /^\[Question for you\.[^\]\n]*\][ \t]*(?:\r?\n|$)/u;

/** The one parser of the model-facing envelope: `[Message|Broadcast|Interrupt from <sender>[ · <summary>]]`, then an optional `[Question for you…]` line, then the text. Presentation only; the stored text never changes. */
export function parsePeerMessage(text: string): PeerMessage {
  let rest = text.replace(/^\s+/, '');
  const header = HEADER.exec(rest);
  if (header) rest = rest.slice(header[0].length);
  const question = QUESTION.exec(rest);
  if (question) rest = rest.slice(question[0].length);
  const from = header?.[2]?.trim().toLowerCase(), summary = header?.[3]?.trim();
  return {
    ...(from ? {from} : {}), ...(summary ? {summary} : {}),
    broadcast: header?.[1] === 'Broadcast', ask: Boolean(question), interrupt: header?.[1] === 'Interrupt',
    body: rest.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd(),
  };
}

/** The label a header shows for an actor id: `⊞ Techne`; `all` stays `all`; an unknown id is shown as written. */
export function peerLabel(id: string, roles: ActorStyles = cast): string {
  if (id === 'all') return 'all';
  const style = ownerStyle(id, roles);
  return style ? `${style.symbol} ${style.name}` : id || 'actor';
}

export interface PeerBlock {
  /** Message id: the header row's `messageId`; body rows use `<id>-body`. */
  readonly id: string;
  /** Sender and recipient actor ids (`all` for a broadcast). */
  readonly from: string;
  readonly to: string;
  /** Dim words after the arrow: `ask`, `broadcast`, `interrupt` (joined with ` · `). */
  readonly tags: readonly string[];
  readonly summary?: string | undefined;
  readonly body: string;
  readonly expanded: boolean;
  readonly frame?: FrameWrap | undefined;
  readonly roles?: ActorStyles | undefined;
}

/**
 * A peer message drawn like a speaker's turn: the sender's glyph and colour on the rail, `Sender → ⊞ Recipient · tags · summary`
 * as the header, then the Markdown body capped at 12 rows with the shared `… N more lines` expander (fold `<id>-more`; the header toggles it too).
 */
export function pushPeerMessage(builder: ReturnType<typeof createBuilder>, block: PeerBlock): void {
  const roles = block.roles ?? cast;
  const style = ownerStyle(block.from, roles);
  const color = ownerColor(block.from, roles);
  const frame: FrameWrap = block.frame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  const pieces: SceneSegment[] = [
    {text: style?.name ?? block.from, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0},
    {text: ' → ', color: palette.muted},
    {text: peerLabel(block.to, roles), color: block.to === 'all' ? palette.muted : ownerColor(block.to, roles), bold: block.to !== 'all'},
  ];
  for (const text of [...block.tags, ...(block.summary ? [clipLine(block.summary.replace(/\s+/g, ' '), Math.max(8, frame.innerWidth - 24))] : [])]) {
    pieces.push({text: SEPARATOR, color: palette.muted, separator: true}, {text, color: palette.muted});
  }
  const headerAt = builder.rows.length;
  builder.pushFramedLine(block.id, color, pieces, frame);
  const headerEnd = builder.rows.length;
  builder.rows[headerAt] = patchRow(builder.rows[headerAt]!, {railGlyph: style?.symbol ?? '◇'});

  const bodyAt = builder.rows.length;
  builder.pushMarkdown(block.id + '-body', block.body, color, block.frame, color);
  const total = builder.rows.length - bodyAt;
  const collapsible = total > TOOL_BODY_LINES;
  if (collapsible && !block.expanded) builder.rows.length = bodyAt + TOOL_BODY_LINES;
  if (!collapsible) return;
  const foldId = expanderId(block.id), action: SceneAction = {kind: 'toggle_fold', foldId};
  for (let index = headerAt; index < headerEnd; index++) {
    const row = builder.rows[index]!, endCol = row.gutterCols + stringWidth(row.text.trimEnd());
    builder.rows[index] = patchRow(row, {action, hover: {foldId, startCol: row.gutterCols, endCol}, hits: [{startCol: row.gutterCols, endCol, action}]});
  }
  pushExpander(builder, block.id, color, frame, total - TOOL_BODY_LINES, block.expanded ? 'less' : 'lines');
}
