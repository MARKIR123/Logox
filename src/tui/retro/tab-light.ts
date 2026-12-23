/**
 * The open tab of a strip. A list marks the row the person points at, with `❯` and light that trails off to the right; a tab says where they are, so the light
 * lies under its name like the moon on water, the same on both sides, and carries no mark. While the strip has the keyboard the light is full and rises behind
 * the name; otherwise a calmer line stays.
 */
import {mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import type {Ink, Inlay} from './sheet.js';

/** Cells the light reaches past a name on either side. */
const REACH = 3;
const RESTING = 0.6;
const smooth = (value: number) => value <= 0 ? 0 : value >= 1 ? 1 : value * value * (3 - 2 * value);
/** The light over a name in columns `x0` to `x1` (exclusive), 0..1. */
export const lightOver = (x0: number, x1: number) => (x: number): number => smooth(Math.min(x + 1 - (x0 - REACH), x1 + REACH - x) / (REACH + 2));

export interface TabLight {readonly level: (x: number) => number; readonly width: number; /** The window's colour. */ readonly color: string; readonly focused: boolean; /** No line below: the pool has no surface to rise from. */ readonly even?: boolean}
/** `line` goes on the row under the names, `pool` behind the names themselves; a strip without room for the line has only an even pool. */
export function tabLight({level, width, color, focused, even = false}: TabLight): {readonly line: Ink[]; readonly pool: Inlay[]} {
  const shine = isLightTheme() ? color : mixHex(palette.strong, color, 0.3), line: Ink[] = [], pool: Inlay[] = [];
  for (let x = 0; x < width; x++) {
    const at = Math.min(1, level(x));
    if (at < 0.03) continue;
    line.push({x, text: '▔', color: shine, share: at * (focused ? 1 : RESTING)});
    if (focused && even) pool.push({x, width: 1, color: shine, share: 0.2 * at});
    else if (focused) pool.push({x, width: 1, color: shine, share: 0.1 * at, half: 'top'}, {x, width: 1, color: shine, share: 0.24 * at, half: 'bottom'});
  }
  return {line, pool};
}
