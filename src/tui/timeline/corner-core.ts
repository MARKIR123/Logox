import {faintColor} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import type {createBuilder, FrameWrap, SceneSegment} from './scene.js';

const SEP = ' · ';
type Builder = ReturnType<typeof createBuilder>;

/** The one corner glyph of every row that hangs under another row (Claude Code style): tool annotations, the card result row, a reply under its ask. */
export const CORNER = '⎿';
/** Columns the corner is indented under the row it belongs to. */
export const CORNER_INDENT = 2;

export function hostFrame(builder: Builder, frame: FrameWrap | undefined): FrameWrap {
  return frame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
}

/** A frame narrowed by `cols` blank columns (the body of a corner block sits under the text after the glyph). */
export function indented(frame: FrameWrap, cols: number): FrameWrap {
  const gap = Math.min(cols, Math.max(0, frame.innerWidth - 1));
  return {...frame, leftSegments: [...frame.leftSegments, {text: ' '.repeat(gap), ...(frame.bg ? {bg: frame.bg} : {})}], leftCols: frame.leftCols + gap, innerWidth: frame.innerWidth - gap};
}

export const lead = (railEnd?: string) => (railEnd ? '' : ' '.repeat(CORNER_INDENT)) + CORNER + ' ';

/**
 * One dim corner row: `  ⎿ <text>`; with `railEnd` (the rail's colour) the corner sits in the rail column, unindented, as the end of a card's rail. `pieces` after the lead are drawn as given (default dim), clipped to one row.
 * Used under a tool row (`Auto-approved · reason`) and at the end of an actor card (`Done · 3 tool uses · 12s`).
 * Returns the cells the row draws from its left edge (lead and clipped pieces, fold-mark cells included), so a caller builds the hit region from what was drawn.
 */
export function pushCornerRow(builder: Builder, id: string, pieces: readonly SceneSegment[], frame?: FrameWrap, railEnd?: string): number {
  const f = hostFrame(builder, frame);
  const room = Math.max(1, f.innerWidth - stringWidth(lead(railEnd)));
  let used = 0;
  const fitted: SceneSegment[] = [];
  for (const piece of pieces) {
    const text = clipLine(piece.text.replace(/\s+/g, ' '), Math.max(0, room - used));
    if (!text) break;
    fitted.push({...piece, text}); used += stringWidth(text);
  }
  builder.pushFramedLine(id, f.surfaceColor ?? builder.surfaceColor, [{text: lead(railEnd), color: railEnd ?? faintColor()}, ...fitted.map(piece => ({color: palette.muted, ...piece}))], f);
  return stringWidth(lead(railEnd)) + used;
}

/** `Label · detail · detail` as one dim corner row. */
export function pushCornerText(builder: Builder, id: string, parts: readonly string[], frame?: FrameWrap, color: string = palette.muted): void {
  const pieces: SceneSegment[] = [];
  parts.filter(Boolean).forEach((part, index) => {
    if (index) pieces.push({text: SEP, color: palette.muted, separator: true});
    pieces.push({text: part, color});
  });
  pushCornerRow(builder, id, pieces, frame);
}

