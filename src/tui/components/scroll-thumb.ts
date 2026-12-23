// The one scroll thumb (docs/DESIGN-PRINCIPLES.md principle 1): every list or page that scrolls inside a fixed window and has more content than rows shows a one-column
// `┃` bar at its right edge, quiet (`palette.muted`). Pure: the host reserves SCROLL_BAR_COLS columns when `overflows` says the content does not fit, lays the content out
// that much narrower and appends `scrollThumb(...)[row]` to each row. The timeline's side scroller is a richer design and keeps its own drawing.
import {familyPart} from '../appearance/family.js';
import {palette} from '../appearance/theme.js';

/** Columns an overflowing window gives up to its thumb. */
export const SCROLL_BAR_COLS = 1;
export const THUMB_GLYPH = '┃';

export interface ScrollThumbCell {
  /** `┃` over the thumb, a blank cell elsewhere (so a row keeps its width). */
  readonly text: string;
  readonly color: string;
  readonly thumb: boolean;
}

/** True when `total` lines do not fit `rows` (the host then reserves `SCROLL_BAR_COLS` and draws the thumb). */
export function overflows(rows: number, total: number): boolean {
  return rows > 0 && total > rows;
}

/** The thumb's first row and length within `rows`, or undefined when everything fits. `offset` is the first visible line (0 = top). */
export function thumbSpan(input: {rows: number; offset: number; total: number}): {top: number; size: number} | undefined {
  const {rows, total} = input;
  if (!overflows(rows, total)) return undefined;
  const maxOffset = total - rows;
  const offset = Math.min(Math.max(0, input.offset), maxOffset);
  const size = Math.max(1, Math.min(rows, Math.round(rows * rows / total)));
  return {size, top: Math.round(offset / maxOffset * (rows - size))};
}

const restColor = familyPart(() => palette.muted, () => palette.line);
/** One cell per window row; empty when the content fits. */
export function scrollThumb(input: {rows: number; offset: number; total: number; color?: string}): ScrollThumbCell[] {
  const span = thumbSpan(input), color = input.color ?? restColor()();
  if (!span) return [];
  return Array.from({length: input.rows}, (_, row) => row >= span.top && row < span.top + span.size
    ? {text: THUMB_GLYPH, color, thumb: true} : {text: ' ', color, thumb: false});
}
