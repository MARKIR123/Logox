// The one fold mark (docs/DESIGN-PRINCIPLES.md principle 3): every foldable row ends its meaningful content with ` ▸` (folded) or ` ▾` (open) and nothing else says "folds".
// Placement: right after the last piece of the row's own content (title, summary, status, inline time) and before anything docked to the right edge (`■ Stop`, `Send now`, a clock slot).
// Folded rows show the mark only while the control is hovered; open rows always show `▾`. The two cells are always reserved, so the mark appearing or going never moves other content.
import {palette} from '../appearance/theme.js';
import {hoverStyle} from '../appearance/hover.js';

/** Cells the mark takes, hidden or shown: a space and the glyph. */
export const FOLD_MARK_COLS = 2;

/** The mark's text: ` ▾` open, ` ▸` folded and hovered, otherwise two blank cells. */
export function foldMarkText(open: boolean, hovered: boolean): string {
  return open ? ' ▾' : hovered ? ' ▸' : ' '.repeat(FOLD_MARK_COLS);
}

export interface FoldMark {
  readonly text: string;
  readonly color?: string;
  readonly bold?: boolean;
}

/** The mark as a segment: quiet at rest, hover look (`hoverStyle`, the window colour) while the row's control is hovered. */
export function foldMark(open: boolean, hovered: boolean, windowColor?: string): FoldMark {
  return {text: foldMarkText(open, hovered), ...hoverStyle(hovered, windowColor, {color: palette.muted})};
}
