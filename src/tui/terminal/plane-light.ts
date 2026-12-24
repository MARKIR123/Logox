/**
 * Light over the conversation. A look says what colour the page has in every half cell (`PlaneLight`); this module lays a row's words on it. Only the page itself
 * takes light, and the one background a row names for it (`LightRow.ground`): a card, a table or code keeps the colour it has.
 */
import type {SceneSegment} from '../timeline/scene.js';
import type {Row} from '../timeline/viewport.js';
import {displayWidth, segmenter} from './text.js';

/** The page's colours on one row, packed RGB: the upper halves of all columns, then the lower ones. */
export interface LightRow {
  readonly ink: Uint32Array;
  /** A background of this row that the light takes the place of. */
  readonly ground?: string | undefined;
}
export interface LightView {
  readonly now: number; readonly motion: boolean; readonly rows: readonly Row[]; readonly height: number;
  /** The end of the conversation is on screen. */
  readonly atEnd: boolean;
  /** This frame brought new words of the window's owner. */
  readonly words: boolean;
  /** As it lies when nobody works, and nothing moves on because of this look: for a conversation behind a page. The rows then only have the light on the stage, over
   * the whole screen; the light from below comes apart from them (`under`). */
  readonly still?: boolean;
}
export interface PlaneLight {
  /** Columns from the left edge that are lit, up to a docked sidebar or the edge of the screen. */
  readonly width: number;
  /** Columns lit below the conversation, where the composer goes on beside it. */
  readonly span?: number;
  /** The row of the composer's edge: its upper half is page, its lower half catches the light. */
  readonly edge?: number | undefined;
  /** Rows without light are left out. `below`: the rows after the conversation, down to where the light comes from. `busy`: ask again after so many ms. */
  readonly paint: (view: LightView) => {readonly rows: readonly (LightRow | undefined)[]; readonly below?: readonly Uint32Array[] | undefined; readonly under?: readonly (Uint32Array | undefined)[] | undefined; readonly busy?: number | undefined};
}
/** One cell. `pair` holds ink and ground as one number while the glyph is a single column without weight or slant. */
export interface LitCell {readonly text: string; readonly style: string; readonly pair?: number}

const reset = '\x1b[0m';
const codes = new Map<number, string>();
function sgr(value: number, base: 38 | 48): string {
  const key = base === 38 ? value : value + 0x1000000;
  let code = codes.get(key);
  if (code === undefined) {
    if (codes.size > 16384) codes.clear();
    codes.set(key, code = `\x1b[${base};2;${value >> 16};${value >> 8 & 255};${value & 255}m`);
  }
  return code;
}
const packed = new Map<string, number>();
function pack(color: string, other = 0): number {
  let value = packed.get(color);
  if (value === undefined) {
    if (packed.size > 4096) packed.clear();
    packed.set(color, value = /^#[\da-f]{6}$/i.test(color) ? Number.parseInt(color.slice(1), 16) : -1);
  }
  return value < 0 ? other : value;
}
export const hexOf = (value: number): string => '#' + value.toString(16).padStart(6, '0');
/** The colour between two halves, for a glyph that needs one ground. */
export const between = (a: number, b: number): number => a === b ? a : ((a >> 16) + (b >> 16) + 1 >> 1) << 16 | ((a >> 8 & 255) + (b >> 8 & 255) + 1 >> 1) << 8 | (a & 255) + (b & 255) + 1 >> 1;

const styles = new Map<number, string>();
function cellOf(text: string, fg: number, bg: number, extra = '', single = true): LitCell {
  const pair = fg * 0x1000000 + bg;
  let style = styles.get(pair);
  if (style === undefined) {
    if (styles.size > 16384) styles.clear();
    styles.set(pair, style = reset + sgr(fg, 38) + sgr(bg, 48));
  }
  return extra || !single ? {text, style: style + extra} : {text, style, pair};
}
const halves = (top: number, bottom: number): LitCell => top === bottom ? cellOf(' ', top, top) : cellOf('▄', bottom, top);

/** Columns without words that count as open page. */
const OPEN = 6;
/** `width` cells from screen column `from` on: the segments, and page behind them to the end. */
export function litCells(segments: readonly SceneSegment[], light: LightRow, from: number, width: number, page: string, ink: string): LitCell[] {
  const {ink: tones} = light, half = tones.length / 2, base = pack(page), ground = light.ground ? pack(light.ground, base) : base, cells: LitCell[] = [];
  const top = (x: number) => x < half ? tones[x]! : base, bottom = (x: number) => x < half ? tones[half + x]! : base;
  let blank = 0;
  row: for (const segment of segments) {
    const bg = segment.bg ? pack(segment.bg, base) : base, own = bg === base || bg === ground ? undefined : bg;
    const fg = pack(segment.color ?? ink, pack(ink)), extra = (segment.bold ? '\x1b[1m' : '') + (segment.italic ? '\x1b[3m' : '') + (segment.underline ? '\x1b[4m' : '');
    const {text} = segment, simple = /^[\x20-\x7e]*$/.test(text);
    for (const part of simple ? text : segmenter.segment(text)) {
      const glyph = typeof part === 'string' ? part : part.segment, columns = simple ? 1 : displayWidth(glyph), x = from + cells.length;
      if (!columns) continue;
      if (cells.length + columns > width) break row;
      // A glyph has one ground, so the page before and between words has one as well; open page beside them shows both halves.
      if (blank && (glyph !== ' ' || own !== undefined)) {
        if (own === undefined && (blank < OPEN || blank === cells.length)) for (let i = cells.length - blank; i < cells.length; i++) {
          const flat = between(top(from + i), bottom(from + i));
          cells[i] = cellOf(' ', flat, flat);
        }
        blank = 0;
      }
      if (own !== undefined) cells.push(cellOf(glyph, fg, own, extra, columns === 1));
      else if (glyph === ' ' && !segment.underline) {
        cells.push(halves(top(x), bottom(x))); blank++;
        continue;
      } else cells.push(cellOf(glyph, fg, between(top(x), bottom(x)), extra, columns === 1));
      for (let i = 1; i < columns; i++) cells.push({text: '', style: cells.at(-1)!.style});
    }
  }
  while (cells.length < width) {const x = from + cells.length; cells.push(halves(top(x), bottom(x)));}
  return cells;
}

/** The cells as terminal text. Only what changes from one cell to the next is said. */
export function encodeCells(cells: readonly LitCell[]): string {
  let out = '', last: LitCell | undefined, fg = -1, bg = -1, plain = true;
  for (const cell of cells) {
    const {text, pair, style} = cell;
    if (!text) continue;
    if (cell !== last && (pair === undefined || pair !== last?.pair || !plain)) {
      if (pair === undefined) {
        // Weight, slant or a wide glyph: the whole style, which starts with a reset.
        if (plain || style !== last?.style) out += style;
        plain = false; fg = bg = -1;
      } else {
        if (!plain) {out += reset; plain = true;}
        const ground = pair % 0x1000000, ink = (pair - ground) / 0x1000000;
        if (ink !== fg && text !== ' ') {out += sgr(ink, 38); fg = ink;}
        if (ground !== bg) {out += sgr(ground, 48); bg = ground;}
      }
    } else if (pair !== undefined && text !== ' ') {
      // A blank before it left its ink unsaid.
      const ink = Math.floor(pair / 0x1000000);
      if (ink !== fg) {out += sgr(ink, 38); fg = ink;}
    }
    out += text; last = cell;
  }
  return out + reset;
}

/** `color` with what the light adds to the page, as on glass that stands before it. */
export function lightened(color: string, light: number, page: number): string {
  const own = pack(color), sum = (shift: number) => Math.max(0, Math.min(255, (own >> shift & 255) + (light >> shift & 255) - (page >> shift & 255)));
  return light === page ? color : hexOf(sum(16) << 16 | sum(8) << 8 | sum(0));
}

/** The cells as segments, for a page that Ink draws. */
export function litPieces(cells: readonly LitCell[]): {text: string; color: string; bg: string; bold: boolean; italic: boolean; underline: boolean}[] {
  const pieces: ReturnType<typeof litPieces> = [];
  let style = '';
  for (const cell of cells) {
    if (!cell.text) continue;
    if (cell.style === style) {pieces.at(-1)!.text += cell.text; continue;}
    const [ink, ground] = [38, 48].map(base => new RegExp(`\\x1b\\[${base};2;(\\d+);(\\d+);(\\d+)m`).exec(cell.style)!).map(match => hexOf(Number(match[1]) << 16 | Number(match[2]) << 8 | Number(match[3])));
    pieces.push({text: cell.text, color: ink!, bg: ground!, bold: cell.style.includes('\x1b[1m'), italic: cell.style.includes('\x1b[3m'), underline: cell.style.includes('\x1b[4m')});
    style = cell.style;
  }
  return pieces;
}
