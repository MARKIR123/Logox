import {useEffect, useState} from 'react';
import {palette} from '../appearance/theme.js';
import {clipEllipsis, displayWidth, segmenter} from '../terminal/text.js';

export interface OverlaySegment {
  readonly text: string;
  readonly color?: string;
  readonly bg?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
}

/** Slice styled runs before ANSI encoding. A bisected wide glyph leaves a space on the visible side. */
export function sliceCells<T extends OverlaySegment>(segments: readonly T[], from: number, to: number): T[] {
  const out: T[] = [];
  let column = 0;
  for (const segment of segments) {
    if (column >= to) break;
    let text = '';
    for (const {segment: glyph} of segmenter.segment(segment.text)) {
      const end = column + displayWidth(glyph);
      if (column >= from && end <= to) text += glyph;
      else if (end > from && column < to) text += ' '.repeat(Math.min(end, to) - Math.max(column, from));
      column = end;
      if (column >= to) break;
    }
    if (text) out.push({...segment, text});
  }
  return out;
}

export interface TooltipInput {
  anchorRow: number;
  anchorCol: number;
  text: string;
  /** Half-open, in the same display cells as the anchor and the rows being painted. */
  bounds: {x0: number; x1: number; y0: number; y1: number};
  borderTone?: string;
  textTone?: string;
}

export function planHoverTooltip({anchorRow, anchorCol, text, bounds, borderTone = palette.borderMuted, textTone = palette.fg}: TooltipInput) {
  const {x0, x1, y0, y1} = bounds;
  if (anchorCol < x0 || anchorCol >= x1 || anchorRow < y0 || anchorRow >= y1) return;
  const y = anchorRow - 3 >= y0 ? anchorRow - 3 : anchorRow + 1;
  const label = clipEllipsis(text, x1 - x0 - 4);
  if (!label || y + 3 > y1) return;
  const width = displayWidth(label) + 4;
  const x = Math.max(x0, Math.min(anchorCol - Math.floor(width / 2), x1 - width));
  const rule = '─'.repeat(width - 2);
  const edge = (text: string) => ({text, color: borderTone, bg: palette.bg});
  const rows = [
    [edge('╭' + rule + '╮')],
    [edge('│'), {text: ' ' + label + ' ', color: textTone, bg: palette.bg}, edge('│')],
    [edge('╰' + rule + '╯')],
  ];
  return {x, y, width, rows};
}

export function paintTooltipRow(under: readonly OverlaySegment[], row: number, plan: ReturnType<typeof planHoverTooltip>) {
  if (!plan) return under;
  const overlay = plan.rows[row - plan.y];
  if (!overlay) return under;
  const left = sliceCells(under, 0, plan.x);
  const gap = plan.x - left.reduce((sum, part) => sum + displayWidth(part.text), 0);
  if (gap > 0) left.push({text: ' '.repeat(gap)});
  return [...left, ...overlay, ...sliceCells(under, plan.x + plan.width, Infinity)];
}

export const TOOLTIP_DWELL_MS = 400;

/** One pointer target per host. Pass null on leave, keyboard input or scroll. */
export function useHoverTooltip(target: string | null, motion: boolean): boolean {
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    setShown(null);
    if (!motion || target === null) return;
    const timer = setTimeout(() => setShown(target), TOOLTIP_DWELL_MS);
    return () => clearTimeout(timer);
  }, [target, motion]);
  return target !== null && (!motion || shown === target);
}
