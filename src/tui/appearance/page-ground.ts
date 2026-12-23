import {themeBackgroundEnabled} from '../../config/ui-settings.js';
import {activeTheme} from '../../config/theme-palette.js';
import {familyPart} from './family.js';
import {palette} from './theme.js';

/** The page's own colour with its last bit turned: nobody sees the difference, and nothing else uses it. */
export function pageGlass(): string {return '#' + (Number.parseInt(palette.bg.slice(1), 16) ^ 1).toString(16).padStart(6, '0');}

/** A colour lying over the glass, `share` 0..1 of it: a pane on its way between clear and solid. */
export interface Veil {readonly color: string; readonly share: number; /** Its share on the first row of the glass, when it thins out upward. */ readonly top?: number; /** A sheet to write on: frosted deeper, so that only colour comes through, and its `❯` chooses nothing. */ readonly writing?: boolean}
const CLEAR: Veil = {color: '', share: 0};
const veils = new Map<string, Veil>();
/** Marks `ground` as glass under a veil. A terminal without the glass shows `ground` itself, so pass the colour it should have there. */
export function veiledGlass(ground: string, veil: Veil): string {
  // Only the pane on screen counts. A mark kept for longer could meet the same colour on something solid.
  const mark = ground.toLowerCase(); veils.delete(mark); veils.set(mark, veil);
  if (veils.size > 4) veils.delete(veils.keys().next().value!);
  return ground;
}
/** How the glass at a cell with background `bg` is veiled; undefined where there is none. */
export function glassAt(bg: string | undefined): Veil | undefined {return bg === undefined ? undefined : bg === pageGlass() ? CLEAR : veils.get(bg);}
const sgr = (color: string): string => {const n = Number.parseInt(color.slice(1), 16); return `48;2;${n >> 16};${n >> 8 & 255};${n & 255}`;};
/** Whether an Ink frame draws any glass. */
export function drawsGlass(text: string): boolean {
  if (text.includes(sgr(pageGlass()))) return true;
  for (const ground of veils.keys()) if (text.includes(sgr(ground))) return true;
  return false;
}

/**
 * What a page or a panel stands on, spread into its root `<Box>`. Classic: nothing, the canvas shows. Retro Modern: the mark `retro/page.ts:PageGlass` turns into
 * frosted glass. A terminal without the glass still gets its ordinary page colour.
 */
export const pageGround = familyPart((): {backgroundColor?: string} => ({}),
  (): {backgroundColor?: string} => themeBackgroundEnabled(activeTheme(), palette.bg) ? {backgroundColor: pageGlass()} : {});
