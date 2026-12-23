// The one selection look (docs/DESIGN-PRINCIPLES.md principle 3): a selected row is `❯ ` plus the window colour, never a background; rows that are not selected keep a blank slot of the same width so nothing shifts.
import {familyPart} from './family.js';
import {hoverStyle, type HoverLook} from './hover.js';
import {palette} from './theme.js';

/** Width of the cursor slot every selectable row reserves. */
export const SELECT_LEAD = '❯ ';
export const SELECT_BLANK = '  ';
/**
 * The cursor of a strip of tabs or filters that has the keyboard, two cells like `SELECT_LEAD`. A tab is a place and not a row of a list: Retro Modern puts light under
 * its name instead of the mark, and tells the two apart by the no-break space (`retro/glaze.ts`). Without the glass both look the same.
 */
export const tabLead = familyPart(SELECT_LEAD, '❯\u00a0');

/** Where the pointer is, as far as a row hit-test needs: terminal cell coordinates. */
export interface RowPointer {readonly x: number; readonly y: number}

/**
 * Hit-test of one full-width row: the pointer is on row `y` and inside `[x0, x0 + width)` (`x0` defaults to the left edge). The shared form of the
 * `pointer !== null && pointer.y === y && pointer.x >= 0 && pointer.x < width` pattern; `rows` makes it a block of consecutive rows (a two-line item).
 */
export function pointerOnRow(pointer: RowPointer | null, y: number, width: number, options: {x0?: number; rows?: number} = {}): boolean {
  if (pointer === null) return false;
  const x0 = options.x0 ?? 0;
  return pointer.y >= y && pointer.y < y + (options.rows ?? 1) && pointer.x >= x0 && pointer.x < x0 + width;
}

export interface SelectionLook {
  /** `❯ ` when selected, two blank cells otherwise. */
  lead: string;
  /** Colour of the lead: the window colour when selected (the blank slot takes the label's resting colour). */
  leadColor: string;
  /** Label colour and weight. */
  color: string;
  bold: boolean;
}

/** Classic: the window's colour. Retro Modern: the person's own, wherever they are choosing. */
export const chosenInk = familyPart((windowColor: string | undefined) => hoverStyle(true, windowColor).color, () => palette.user);

/**
 * The look of one selectable row. Selected: lead `❯ ` and the label in `windowColor`, bold. Hovered (and not selected): the label alone takes the hover look
 * (`hoverStyle`: window colour and bold; the lead stays blank). Otherwise the label keeps `rest` (default `palette.fg`). `windowColor` is the actor colour of the
 * window showing the row (`useHoverColor` / the colour `MouseHost` provides); undefined falls back to the theme accent through `hoverStyle`.
 */
export function selectionLook(input: {selected: boolean; hovered?: boolean; windowColor: string | undefined; rest?: HoverLook}): SelectionLook {
  const rest = input.rest ?? {}, restColor = rest.color ?? palette.fg;
  if (input.selected) {
    const color = chosenInk()(input.windowColor) ?? restColor;
    return {lead: SELECT_LEAD, leadColor: color, color, bold: true};
  }
  const look = hoverStyle(input.hovered === true, input.windowColor, rest);
  return {lead: SELECT_BLANK, leadColor: restColor, color: look.color ?? restColor, bold: look.bold === true};
}
