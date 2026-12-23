/**
 * A sheet of glass with words on it, as terminal cells. A cell without a letter shows both of its halves; a cell with one has a single background, so it takes
 * the middle of the two, and the letter is moved toward the strongest ink until it reads on exactly that cell. So does the empty cell after a symbol: many fonts
 * draw `⛶` or `⬡` wider than its column, and a half block there would cover what reaches over.
 */
import {contrastRatio} from '../../config/theme-legibility.js';
import {mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {displayWidth, segmenter} from '../terminal/text.js';
import {readable} from './block.js';
import {glassPane, type Backdrop, type GlassLook, type GlassMaterial, type GlassStrength} from './glass.js';
import {deep} from './slab.js';

/** Words from column `x` of the sheet. */
export interface Ink {readonly x: number; readonly text: string; readonly color: string; readonly bold?: boolean; readonly italic?: boolean; readonly underline?: boolean; /** A mark made of light, 0..1 of its colour over the glass: never lifted to be read. */ readonly share?: number}
/** A piece of deeper glass laid on the pane, `share` 0..1 of its own colour; `half` limits it to one half of the row. */
export interface Inlay {readonly x: number; readonly width: number; readonly color: string; readonly share: number; readonly half?: 'top' | 'bottom'}
export interface SheetRow {readonly inks: readonly Ink[]; /** 0..1: light lying on the row, for the choice (1) or the pointer. */ readonly light?: number | ((x: number) => number); readonly inlays?: readonly Inlay[]}

export function glassLook(material: GlassMaterial = 'frosted', strength: GlassStrength = 'medium', tint?: string): GlassLook {
  const light = isLightTheme();
  // A person's colour as text is bright; as glass it is deep at night and soft by day, like the bands of their words.
  const stain = tint && (light ? deep(tint, 226, 0.45, 0.62) : deep(tint, 92, 1.9, 0.22));
  return {material, strength, page: palette.bg, frost: light ? '#FFFFFF' : palette.line, shine: light ? '#FFFFFF' : palette.anamnesis, crest: palette.borderMuted, ...(stain ? {tint: stain} : {})};
}

/** `rows` from the top of a sheet that is `width` cells wide and starts at `x`,`y`; `behind` is read in screen coordinates. */
export function glassSheet(behind: Backdrop, at: {readonly x: number; readonly y: number; readonly width: number}, rows: readonly SheetRow[], look: GlassLook): SideSegment[][] {
  return drawSheet(glassPane(behind, {x: at.x, y: at.y * 2, width: at.width, height: rows.length * 2}, look), at.width, rows, look);
}
/** Symbols a font may draw past the right edge of their column. Lines and blocks fill theirs exactly. */
const REACHES_OVER = /^[\u2190-\u24ff\u25a0-\u2bff]/;
/** One row of a sheet, ready to be drawn on any glass: what each column shows once the two halves of the pane behind it are known. */
export interface RowPlan {/** Undefined for the second half of a wide letter. */ cell(x: number, top: string, bottom: string): SideSegment | undefined}
export function planRow(width: number, {inks, light = 0, inlays = []}: SheetRow, look: GlassLook): RowPlan {
  const glow = isLightTheme() ? 0.55 : look.tint ? 0.11 : 0.17, letters: ({readonly text: string; readonly ink: Ink} | null | undefined)[] = new Array(width).fill(undefined);
  let end = 0;
  for (const ink of [...inks].sort((a, b) => a.x - b.x)) {
    if (ink.x >= width) break;
    let x = Math.max(end, ink.x);
    for (const {segment} of segmenter.segment(ink.text)) {
      const size = displayWidth(segment);
      if (!size) continue;
      if (x + size > width) break;
      letters[x] = {text: segment, ink};
      for (let rest = x + 1; rest < x + size; rest++) letters[rest] = null;
      x += size;
    }
    end = x;
  }
  // Light on a pale patch of glass gives way before the words on it do.
  const shine = (color: string, x: number) => {
    const own = typeof light === 'number' ? light : light(x);
    if (own <= 0) return color;
    let share = glow * own, next = mixHex(look.shine, color, share);
    while (share > 0.02 && contrastRatio(palette.strong, next) < 4.6) next = mixHex(look.shine, color, share *= 0.7);
    return next;
  };
  return {cell(x, top, bottom) {
    const letter = letters[x];
    if (letter === null) return undefined;
    for (const inlay of inlays) {
      if (x < inlay.x || x >= inlay.x + inlay.width) continue;
      if (inlay.half !== 'bottom') top = mixHex(inlay.color, top, inlay.share);
      if (inlay.half !== 'top') bottom = mixHex(inlay.color, bottom, inlay.share);
    }
    if (!letter) {
      const before = letters[x - 1];
      if (before && REACHES_OVER.test(before.text)) return {text: ' ', color: before.ink.color, bg: shine(mixHex(top, bottom, 0.5), x)};
      return {text: '▄', color: shine(bottom, x), bg: shine(top, x)};
    }
    const {text, ink} = letter, bg = shine(mixHex(top, bottom, 0.5), x);
    return {text, color: ink.share !== undefined ? mixHex(ink.color, bg, ink.share) : text === ' ' ? ink.color : readable(ink.color, bg), bg,
      ...(ink.bold ? {bold: true} : {}), ...(ink.italic ? {italic: true} : {}), ...(ink.underline ? {underline: true} : {})};
  }};
}
/** The same words on a pane that is already poured. */
export function drawSheet(pane: readonly (readonly string[])[], width: number, rows: readonly SheetRow[], look: GlassLook, plans?: readonly RowPlan[]): SideSegment[][] {
  return rows.map((row, y) => {
    const plan = plans?.[y] ?? planRow(width, row, look), top = pane[y * 2]!, bottom = pane[y * 2 + 1]!, cells: SideSegment[] = [];
    for (let x = 0; x < width; x++) {
      const cell = plan.cell(x, top[x]!, bottom[x]!), last = cells.at(-1);
      if (!cell) continue;
      if (last && last.color === cell.color && last.bg === cell.bg && last.bold === cell.bold && last.underline === cell.underline && last.italic === cell.italic) cells[cells.length - 1] = {...last, text: last.text + cell.text};
      else cells.push(cell);
    }
    return cells;
  });
}
