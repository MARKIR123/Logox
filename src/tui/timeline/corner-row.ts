import {cast} from '../../actors/ensemble.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {faintColor} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import {pushPeerBody} from './peer-message.js';
import type {createBuilder, FrameWrap, SceneSegment} from './scene.js';
import {SEPARATOR} from './scene.js';

/** The one corner glyph of every row that hangs under another row (Claude Code style): tool annotations, the card result row, a reply under its ask. */
export const CORNER = '⎿';
/** Columns the corner is indented under the row it belongs to. */
export const CORNER_INDENT = 2;

type Builder = ReturnType<typeof createBuilder>;

function hostFrame(builder: Builder, frame: FrameWrap | undefined): FrameWrap {
  return frame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
}

/** A frame narrowed by `cols` blank columns (the body of a corner block sits under the text after the glyph). */
function indented(frame: FrameWrap, cols: number): FrameWrap {
  const gap = Math.min(cols, Math.max(0, frame.innerWidth - 1));
  return {...frame, leftSegments: [...frame.leftSegments, {text: ' '.repeat(gap), ...(frame.bg ? {bg: frame.bg} : {})}], leftCols: frame.leftCols + gap, innerWidth: frame.innerWidth - gap};
}

const lead = () => ' '.repeat(CORNER_INDENT) + CORNER + ' ';

/**
 * One dim corner row: `  ⎿ <text>`. `pieces` after the lead are drawn as given (default dim), clipped to one row.
 * Used under a tool row (`Auto-approved · reason`) and at the end of an actor card (`Done · 3 tool uses · 12s`).
 */
export function pushCornerRow(builder: Builder, id: string, pieces: readonly SceneSegment[], frame?: FrameWrap): void {
  const f = hostFrame(builder, frame);
  const room = Math.max(1, f.innerWidth - stringWidth(lead()));
  let used = 0;
  const fitted: SceneSegment[] = [];
  for (const piece of pieces) {
    const text = clipLine(piece.text.replace(/\s+/g, ' '), Math.max(0, room - used));
    if (!text) break;
    fitted.push({...piece, text}); used += stringWidth(text);
  }
  builder.pushFramedLine(id, f.surfaceColor ?? builder.surfaceColor, [{text: lead(), color: faintColor()}, ...fitted.map(piece => ({color: palette.muted, ...piece}))], f);
}

/** `Label · detail · detail` as one dim corner row. */
export function pushCornerText(builder: Builder, id: string, parts: readonly string[], frame?: FrameWrap, color: string = palette.muted): void {
  const pieces: SceneSegment[] = [];
  parts.filter(Boolean).forEach((part, index) => {
    if (index) pieces.push({text: SEPARATOR, color: palette.muted, separator: true});
    pieces.push({text: part, color});
  });
  pushCornerRow(builder, id, pieces, frame);
}

/**
 * A speaker's reply drawn under the row it answers: `  ⎿ <Name> · reply`, then the Markdown body capped at 12 rows with the shared `… N more lines` expander
 * (fold `<id>-more`), indented under the name.
 */
export function pushCornerBlock(builder: Builder, block: {id: string; from: string; tag: string; body: string; expanded: boolean; frame?: FrameWrap | undefined; roles?: ActorStyles | undefined}): void {
  const roles = block.roles ?? cast, f = hostFrame(builder, block.frame);
  const style = ownerStyle(block.from, roles), color = ownerColor(block.from, roles);
  pushCornerRow(builder, block.id, [{text: style ? style.symbol + ' ' + style.name : block.from, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0},
    {text: SEPARATOR, color: palette.muted, separator: true}, {text: block.tag, color: palette.muted}], f);
  pushPeerBody(builder, {id: block.id, body: block.body, expanded: block.expanded, color, frame: indented(f, CORNER_INDENT + 2)});
}
