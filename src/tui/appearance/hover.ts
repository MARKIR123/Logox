// The one hover look (docs/DESIGN-PRINCIPLES.md principle 3): hovering a clickable part only changes the colour and weight of that part, never a background and never layout.
import {palette} from './theme.js';

/** Colour and weight a hovered control takes; spread it into a segment (`{text, ...hoverStyle(hovered, color, {color: faint})}`). */
export interface HoverLook {color?: string; bold?: boolean}

/**
 * The hover look of one clickable part: hovered, it takes the window's colour (`windowColor`: the actor colour of the window or card hosting it, the same source cards
 * use) and bold; at rest it keeps `rest` unchanged. No underline (underline marks a link that is clickable at rest), no background, no extra glyph.
 */
export function hoverStyle(hovered: boolean, windowColor: string | undefined, rest: HoverLook = {}): HoverLook {
  if (!hovered) return {...rest};
  return {color: windowColor ?? palette.accent, bold: true};
}

/** An inline attachment is a link, not a fold control. */
export function imageLinkStyle(hovered: boolean) {
  return {color: palette.link, underline: hovered};
}
