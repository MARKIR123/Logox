import type {Backdrop, BackdropCell} from '../retro/glass.js';
import type {Placed, SideSegment} from './terminal-plane.js';
import {InkShadow} from './ink-shadow.js';
import {imageGraphics} from './image-graphics.js';
import {parseHex, toHex} from './image-raster.js';

/** Absolute cell coordinates, over history and optionally the Ink inbox, ending before the composer. The painter supplies complete, already laid out rows. */
export interface PlanePane {
  readonly x: number; readonly y: number; readonly width: number; readonly height: number;
  /** `level` 0..1 is where its `light` stands; 0 without one. */
  readonly paint: (behind: Backdrop, level?: number) => readonly (readonly SideSegment[])[];
  /** Light that rises while `on` and falls after it. A pane that replaces another with the same `id` goes on from there. */
  readonly light?: {readonly id: string; readonly on: boolean; readonly ms: number};
}

type Glyph = {readonly text: string; readonly style: string};
function sample(cell: Glyph | undefined, page: string | undefined): BackdropCell {
  if (!cell) return {top: page, bottom: page};
  let fg: string | undefined, bg = page;
  for (const m of cell.style.matchAll(/\x1b\[(38|48);2;(\d+);(\d+);(\d+)m/g)) {
    const color = toHex(Number(m[2]), Number(m[3]), Number(m[4]));
    if (m[1] === '38') fg = color; else bg = color;
  }
  switch (cell.text) {
    case '▀': return {top: fg, bottom: bg};
    case '▄': return {top: bg, bottom: fg};
    case '█': return {top: fg, bottom: fg};
    case ' ': return {top: bg, bottom: bg};
    default: return {top: bg, bottom: bg, ink: fg};
  }
}

/** Ready theater sprites use integer zoom, whole rasters and 1-bit alpha, just like encodeTransparentSixel.
 * Average only the requested half cell, not a second raster of the entire sprite. */
function spriteLight(spot: Placed, x: number, y: number, base: BackdropCell): BackdropCell {
  const {image, crop, outWidth, outHeight, transparent, topPadding = 0, leftPadding = 0, bg} = spot.spec;
  const {width, height, data} = image.raster;
  if (!transparent || crop.x || crop.y || crop.width !== width || crop.height !== height || outWidth % width || outHeight % height) return base;
  const cell = imageGraphics.cell, left = (x - spot.x) * cell.width - leftPadding, top = (y - spot.y) * cell.height - topPadding;
  const scaleX = outWidth / width, scaleY = outHeight / height;
  let covered = 0;
  function half(lower: number, under: string | undefined) {
    const start = top + Math.floor(cell.height * lower / 2), end = top + Math.floor(cell.height * (lower + 1) / 2);
    let r = 0, g = 0, b = 0, count = 0;
    for (let j = Math.max(0, start); j < Math.min(end, outHeight); j++) {
      const row = Math.floor(j / scaleY) * width;
      for (let i = Math.max(0, left); i < Math.min(left + cell.width, outWidth); i++) {
        const k = (row + Math.floor(i / scaleX)) * 4;
        if (data[k + 3]! < 128) continue;
        count++; r += data[k]!; g += data[k + 1]!; b += data[k + 2]!;
      }
    }
    if (!count) return under;
    covered += count;
    const total = (end - start) * cell.width, rest = total - count, fill = parseHex(under ?? bg);
    return toHex(Math.round((r + fill.r * rest) / total), Math.round((g + fill.g * rest) / total), Math.round((b + fill.b * rest) / total));
  }
  const upper = half(0, base.top), lower = half(1, base.bottom);
  return covered ? {top: upper, bottom: lower} : base;
}

/** Remember exactly which cells the material read, including its own blur margin. Source rows are the plane's
 * independent timeline and rail runs, then Ink’s own cells, never composed terminal output. */
export class PlaneBackdrop {
  private rows = new Map<number, {line: string; cells: InkShadow}>();
  private colors = new WeakMap<Glyph, BackdropCell>();
  private reads: {x: number; y: number; color: BackdropCell}[] = [];
  private lines: readonly string[] = [];
  private pane?: PlanePane;
  private level = 0;
  constructor(private readonly width: number, private readonly height: number) {}

  /** `under`: rows of the conversation that go on beneath Ink's empty cells, from row `height` on. */
  render(pane: PlanePane, level: number, under: readonly string[], lines: readonly string[], ink: InkShadow, rail: {x: number; lines: readonly string[]}, page: string | undefined, perch: ReadonlyMap<string, Glyph>, sprites: readonly Placed[], encode: (row: readonly SideSegment[]) => string) {
    const source = (x: number, y: number) => {
      const over = y >= this.height ? ink.cellAt(x, y) : undefined, beneath = under[y - this.height];
      if (y >= this.height && (over && over.text !== ' ' || beneath === undefined)) return over;
      const onRail = y < this.height && x >= rail.x, key = onRail ? ~y : y;
      const line = beneath ?? (onRail ? rail.lines : lines)[y] ?? '';
      let row = this.rows.get(key);
      if (!row || row.line !== line) {
        const cells = new InkShadow();
        cells.write(line);
        this.rows.set(key, row = {line, cells});
      }
      return row.cells.cellAt(onRail ? x - rail.x : x, 0);
    };
    const read = (x: number, y: number) => {
      const glyph = (perch.size ? perch.get(y + ':' + x) : undefined) ?? source(x, y);
      let color = glyph && this.colors.get(glyph);
      if (!color) {
        color = sample(glyph, page);
        if (glyph) this.colors.set(glyph, color);
      }
      for (const spot of sprites) {
        if (x >= spot.x && x < spot.x + spot.cols && y >= spot.y && y < spot.y + spot.rows) color = spriteLight(spot, x, y, color);
      }
      return color;
    };
    if (pane === this.pane && level === this.level && this.reads.every(({x, y, color}) => {
      const next = read(x, y);
      return next.top === color.top && next.bottom === color.bottom && next.ink === color.ink;
    })) return this.lines;
    this.reads = [];
    const seen = new Map<number, BackdropCell>();
    const painted = pane.paint((x, y) => {
      if (x < 0 || y < 0 || x >= this.width || y >= Math.max(this.height, pane.y + pane.height)) return;
      const key = y * this.width + x, known = seen.get(key);
      if (known) return known;
      const color = read(x, y);
      this.reads.push({x, y, color}); seen.set(key, color); return color;
    }, level);
    this.pane = pane; this.level = level;
    this.lines = Array.from({length: pane.height}, (_, y) => encode(painted[y] ?? []));
    return this.lines;
  }
}

/** The screen a page of glass was laid over: the critters as they stood at that moment, before a conversation that goes on. The composer is what became the
 * page, and other panes are glass themselves: two sheets on top of each other only turn grey. Beyond its sides the screen is mirrored, or the glass would darken there. */
export class CoveredScreen {
  private last: {readonly talk: Backdrop; readonly screen: Backdrop} | undefined;
  /** `height`: rows of the conversation. */
  constructor(readonly height: number, private readonly width: number, private readonly perch: ReadonlyMap<string, Glyph>, private readonly sprites: readonly Placed[], private readonly page: string | undefined, private readonly rows: number) {}
  /** The same screen in another window size or theme. The composer keeps its height and the critters their distance from the lower right corner. */
  resized(width: number, rows: number, page: string | undefined): CoveredScreen {
    const right = width - this.width, down = rows - this.rows;
    if (!right && !down && page === this.page) return this;
    const perch = right || down ? new Map([...this.perch].map(([at, glyph]) => {const [y, x] = at.split(':').map(Number) as [number, number]; return [y + down + ':' + (x + right), glyph] as const;})) : this.perch;
    return new CoveredScreen(Math.max(1, this.height + down), width, perch, this.sprites.map(spot => ({...spot, x: spot.x + right, y: spot.y + down})), page, rows);
  }
  over(talk: Backdrop): Backdrop {
    if (this.last?.talk === talk) return this.last.screen;
    const {width, perch, sprites, page} = this;
    const screen: Backdrop = (x, y) => {
      const glyph = perch.get(y + ':' + x);
      let color = glyph ? sample(glyph, page) : talk(x < 0 ? -1 - x : x >= width ? 2 * width - 1 - x : x, Math.max(0, y));
      for (const spot of sprites) if (x >= spot.x && x < spot.x + spot.cols && y >= spot.y && y < spot.y + spot.rows) color = spriteLight(spot, x, y, color ?? {top: page, bottom: page});
      return color;
    };
    this.last = {talk, screen}; return screen;
  }
}

/** Finished rows of the conversation as light for glass that lies over them. Only rows the glass reads are taken apart, and a row is taken apart once. */
export class BelowBackdrop {
  private rows = new Map<string, InkShadow>();
  private colors = new WeakMap<Glyph, BackdropCell>();
  private last: {readonly lines: readonly string[]; readonly width: number; readonly page: string | undefined; readonly backdrop: Backdrop} | undefined;
  /** The same rows give the same backdrop, so glass over it can tell at once that nothing moved. */
  over(lines: readonly string[], width: number, page: string | undefined): Backdrop {
    const last = this.last;
    if (last && last.width === width && last.page === page && last.lines.length === lines.length && last.lines.every((line, y) => line === lines[y])) return last.backdrop;
    const backdrop = this.read(lines, width, page);
    this.last = {lines, width, page, backdrop}; return backdrop;
  }
  private read(lines: readonly string[], width: number, page: string | undefined): Backdrop {
    const known = this.rows, used = this.rows = new Map<string, InkShadow>(), empty: BackdropCell = {top: page, bottom: page};
    return (x, y) => {
      const line = x >= 0 && x < width ? lines[y] : undefined;
      if (!line) return undefined;
      let cells = used.get(line);
      if (!cells) {
        cells = known.get(line);
        if (!cells) {cells = new InkShadow(); cells.write(line);}
        used.set(line, cells);
      }
      const glyph = cells.cellAt(x, 0);
      if (!glyph) return empty;
      let color = this.colors.get(glyph);
      if (!color) this.colors.set(glyph, color = sample(glyph, page));
      return color;
    };
  }
}
