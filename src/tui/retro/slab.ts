/**
 * The solid piece the person types on: one colour from its upper edge down to the status line. The colour belongs to the owner of the window, so it says at a
 * glance who will read the words. Colours only; `composer.tsx` lays it out.
 */
import {contrastRatio} from '../../config/theme-legibility.js';
import {themeRevision} from '../../config/theme-palette.js';
import {mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {readable} from './block.js';

export interface SlabInk {
  readonly fill: string;
  /** Its upper edge: one breath lighter than the pane, as on every glass. */
  readonly rim: string;
  /** A control on the slab while the pointer is on it. */
  readonly lit: string;
  readonly fg: string; readonly strong: string; readonly soft: string;
  /** The person's own `❯`. */
  readonly mark: string;
  readonly selectionBg: string;
}

/**
 * `color` as a surface of its own hue, its strongest channel at `high`: every owner's slab weighs the same, however bright their name is. `power` moves the
 * weakest channel, so a soft colour stays softer than a strong one; it never gets closer to zero than `least`.
 */
export function deep(color: string, high: number, power: number, least: number): string {
  const c = [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16)), top = Math.max(1, ...c), low = Math.min(...c), span = Math.max(1, top - low);
  const floor = Math.max(least, (low / top) ** power);
  return '#' + c.map(value => Math.round(high * (floor + (1 - floor) * (value - low) / span)).toString(16).padStart(2, '0')).join('');
}

const slabCache = new Map<string, SlabInk>();
let slabTheme = -1;
/** `level` 1: the slab has the keyboard and is solid; toward 0 its colour drains until only the page is left. Words keep their contrast at every level. */
export function slabInk(accent: string, level = 1): SlabInk {
  const rev = themeRevision();
  if (slabTheme !== rev || slabCache.size > 2048) {slabCache.clear(); slabTheme = rev;}
  const key = accent + ':' + Math.round(level * 200);
  const known = slabCache.get(key);
  if (known) return known;
  const light = isLightTheme();
  let fill = mixHex(light ? deep(accent, 224, 0.2, 0.74) : deep(accent, 116, 2.3, 0.18), palette.bg, (light ? 1 : 0.88) * (0.06 + 0.94 * level));
  for (let tries = 0; tries < 12 && contrastRatio(palette.fg, fill) < 7; tries++) fill = mixHex(palette.bg, fill, 0.12);
  const ink: SlabInk = {fill, rim: mixHex(palette.muted, fill, 0.07 + 0.05 * level), lit: mixHex(palette.strong, fill, 0.12), fg: readable(palette.composerFg, fill), strong: palette.strong,
    soft: readable(palette.muted, fill), mark: readable(palette.user, fill), selectionBg: mixHex(palette.strong, fill, light ? 0.22 : 0.26)};
  slabCache.set(key, ink);
  return ink;
}
