/**
 * The library as one cabinet: a door for every skill, in the colour of its owner, so the size of a colour says how much is whose. Between the doors only a crack
 * is open, where the sea shows: one column across, half a row down, which is the same width to the eye. The doors are
 * the clear glass of the menu with a breath of their owner's colour, and the water moves behind them; the chosen one holds more of its colour.
 * A name stands once, on the first tile of its piece.
 */
import {contrastRatio} from '../../config/theme-legibility.js';
import {ownerColor, ownerHeader, ownerStyle} from '../appearance/actor-style.js';
import {mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import type {GridTile} from '../panels/workbench-grid.js';
import type {Seg} from '../panels/settings-layout.js';
import {clipEllipsis, clipLine, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import {clay} from './sea.js';
import {deep} from './slab.js';

/** `foot`: the last row of a door, whose lower half is the crack. */
interface TileGlass {readonly share: number; readonly foot: boolean}
/** The tiles drawn so far: `glaze.ts` finds them by their colour, whose last bits are turned so that no other fill is one. */
const tiles = new Map<string, TileGlass>();
export const tileGlass = (color: string): TileGlass | undefined => tiles.get(color.toLowerCase());

/** How much of its colour a door holds, at rest and chosen. */
const REST = 0.3, CHOSEN = 0.62;

/** The colour of a tile: at rest, under the pointer (0.5) and chosen (1). */
export function tileColor(owner: string | null | undefined, windowColor: string, level: number, foot = false): string {
  // The member's own colour, not the darker one their words take by day.
  const own = owner === null ? clay() : owner ? ownerStyle(owner)?.color ?? windowColor : windowColor, light = isLightTheme();
  let rest = light ? deep(own, 206, 0.62, 0.3) : deep(own, 134, 2, 0.22);
  const chosen = light ? deep(own, 172, 1, 0.3) : deep(own, 190, 1.8, 0.26);
  // Green is brighter to the eye than blue: pieces weigh the same, and a chosen tile gets no brighter than its words can bear on the glass.
  for (let high = 128; !light && high > 90 && contrastRatio(palette.fg, rest) < 6.4; high -= 4) rest = deep(own, high, 2, 0.22);
  let share = 1;
  while (share > 0.4 && contrastRatio(palette.fg, mixHex(chosen, rest, share)) < (light ? 4.8 : 3.1)) share -= 0.05;
  const color = '#' + (Number.parseInt(mixHex(chosen, rest, share * level).slice(1), 16) ^ (foot ? 257 : 1)).toString(16).padStart(6, '0');
  if (tiles.size > 256) tiles.clear();
  tiles.set(color, {share: REST + (CHOSEN - REST) * level, foot});
  return color;
}

export function cabinetTile({title, description, owner, first, note = '', fresh, selected, hovered, windowColor, width, height}: GridTile): Seg[][] {
  const level = selected ? 1 : hovered ? 0.4 : 0, bg = tileColor(owner, windowColor, level), pad = width < 10 ? 0 : 1;
  // Names are for finding, the rest is for reading: only the chosen tile speaks up.
  const quiet = selected ? palette.fg : mixHex(palette.fg, bg, 0.7);
  const foot: Seg[] = [{text: ' '.repeat(width), color: palette.fg, bg: tileColor(owner, windowColor, level, true)}];
  const row = (text = '', color = palette.fg, bold = false, lead = '  '): Seg[] => {
    const words = clipLine(lead + text, Math.max(1, width - pad * 2));
    return [{text: ' '.repeat(pad), color: palette.fg, bg}, {text: words, color, bold, bg}, {text: ' '.repeat(Math.max(0, width - pad - displayWidth(words))), color: palette.fg, bg}];
  };
  const room = Math.max(1, width - 2 - pad * 2), name = row(clipEllipsis(title, room), palette.strong, true, selected ? '❯ ' : '  ');
  if (height < 3) return [name, ...(height > 1 ? [foot] : [])];
  const label = first && owner !== undefined ? owner ? ownerHeader(owner) : 'Everyone' : '';
  const count = Math.max(1, height - 3), lines = wrapCells(safeText(description).replace(/\s+/g, ' ').trim(), room, {trim: true});
  const words = Array.from({length: count}, (_, i) => i === count - 1 && lines.length > count ? clipLine(lines[i]!, room - 1).trimEnd() + '…' : lines[i] ?? '');
  const top = row(label, owner ? ownerColor(owner) : palette.muted), last = top.at(-1)!, spare = displayWidth(last.text) - displayWidth(note) - pad - 1;
  if (note && spare > 0) top.splice(-1, 1, {...last, text: ' '.repeat(spare)}, {text: note, color: fresh ? palette.strong : quiet, bold: !!fresh, bg}, {...last, text: ' '.repeat(pad + 1)});
  return [...(height > 3 ? [top] : []), name, ...words.map(text => row(text, quiet)), foot];
}
