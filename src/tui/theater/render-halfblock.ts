import stringWidth from 'string-width';
import {contrastRatio, TEXT_CONTRAST} from '../../config/theme-legibility.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, safeText} from '../terminal/text.js';
import type {PerchCell, SideSegment} from '../terminal/terminal-plane.js';
import type {Pose} from './director.js';
import {actorTop, spriteFootprint, stageEdge, type StageFrame, type StageGeometry, type StageShadow} from './layout.js';

/** The caller binds the desired art size. Frames are in row-major order, with null for transparency. */
export interface PixelGrid {
  readonly width: number; readonly height: number; readonly pixels: readonly (string | null)[];
}
export type SpritePixels = (art: string, pose: Pose, frame: number) => PixelGrid;
export type PlaceIcon = (actor: string, x: number, y: number, icon: PixelGrid) => void;
export interface StagePalette {
  readonly stage: string; readonly floor: string; readonly light: string; readonly bubble: string; readonly text: string;
}
export function stagePalette(stage = palette.surface): StagePalette {
  return {stage, floor: palette.line, light: mixHex(palette.strong, stage, 0.16), bubble: palette.fg, text: palette.fg};
}
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

function transparentHalves(upper: string | null | undefined, lower: string | null | undefined, background?: string): SideSegment | undefined {
  if (upper && lower) return {text: '▀', color: upper, bg: lower};
  const color = upper ?? lower;
  if (color) return {text: upper ? '▀' : '▄', color, ...(background !== undefined && {bg: background})};
}

export function spriteBackground(frame: StageFrame, actor: string, colors: StagePalette): string {
  return frame.spotlight?.actor === actor ? colors.light : colors.stage;
}

function plateColors(main: string): {color: string; bg: string} {
  const onDark = contrastRatio(main, palette.fg), onLight = contrastRatio(main, palette.bg);
  const useFg = onDark >= onLight;
  const color = useFg ? palette.fg : palette.bg;
  const backing = useFg ? palette.bg : palette.fg;
  const tint = mixHex(main, backing, 0.5);
  const bg = Math.max(onDark, onLight) >= TEXT_CONTRAST ? main
    : contrastRatio(tint, color) >= TEXT_CONTRAST ? tint : mixHex(main, backing, 0.25);
  return {color, bg};
}

/** Both backends share the cell stage. Without pixels, actor rectangles contain only their stable backing colour. */
function stageCells(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels,
  backgroundAt?: (x: number, y: number) => string | undefined, placeIcon?: PlaceIcon): SideSegment[][] {
  const {cols, rows} = geometry, light = frame.spotlight;
  const transparent = geometry.size === 'perch';
  const edge = stageEdge(geometry);
  const focus = frame.actors.find(actor => actor.id === light?.actor);
  const head = focus ? actorTop(geometry, focus) : edge;
  const makeRow = (y: number) => Array.from({length: cols}, (_, x): SideSegment => {
    if (transparent) return {text: ' '};
    const spread = Math.min(1, y / Math.max(1, head));
    const lit = light && y > 0 && Math.abs(x + 0.5 - light.x - light.width / 2) <= light.width / 2 * spread;
    return {text: ' ', bg: y === edge ? colors.floor : lit ? colors.light : colors.stage};
  });
  // A lifted critter can touch any timeline row. Allocate overlay rows only where the stage paints.
  const lines = transparent ? new Array<SideSegment[]>(rows) : Array.from({length: rows}, (_, y) => makeRow(y));
  const rowAt = (y: number) => lines[y] ??= makeRow(y);
  const label = (value: string, x: number, y: number, color: string, limit = cols, fill?: string): number => {
    if (y < 0 || y >= rows || !cols) return x;
    const line = rowAt(y);
    const text = clipLine(safeText(value).replace(/[\t\n]/g, ' '), limit);
    let column = Math.max(0, Math.min(x, cols - stringWidth(text)));
    for (const {segment} of graphemes.segment(text)) {
      const width = stringWidth(segment);
      if (!width) continue;
      const bg = fill ?? backgroundAt?.(column, y);
      line[column] = {...line[column], text: segment, color, ...(bg !== undefined && {bg})};
      for (let offset = 1; offset < width; offset++) line[column + offset] = {text: ''};
      column += width;
    }
    return column;
  };
  const bounds = [...frame.helpers ?? [], ...frame.actors].map(actor => ({actor, ...geometry.spriteCells(actor.art), top: actorTop(geometry, actor)}));
  const shadowHalves = frame.shadows?.length ? new Map<number, readonly [string | undefined, string | undefined]>() : undefined;
  const paintPixels = (x: number, y: number, upper: string | null | undefined, lower: string | null | undefined, bg?: string) => {
    if (!upper && !lower) return;
    const key = y * cols + x;
    const beneath = shadowHalves?.get(key);
    const top = upper ?? beneath?.[0], bottom = lower ?? beneath?.[1];
    shadowHalves?.set(key, [top, bottom]);
    const line = rowAt(y);
    if (transparent) {
      const cell = transparentHalves(top, bottom, backgroundAt?.(x, y));
      if (cell) line[x] = cell;
    } else line[x] = {text: '▀', color: top ?? bg ?? colors.stage, bg: bottom ?? bg ?? colors.stage};
  };
  const shadow = ({x, y, topPadding, sprite}: StageShadow) => {
    for (let sy = 0; sy < sprite.height; sy++) for (let sx = 0; sx < sprite.width; sx++) {
      const color = sprite.pixels[sy * sprite.width + sx];
      if (!color) continue;
      const half = topPadding + sy;
      const row = y + Math.floor(half / 2);
      paintPixels(x + sx, row, half % 2 ? null : color, half % 2 ? color : null, rowAt(row)[x + sx]?.bg);
    }
  };
  if (geometry.pixelScale === undefined) for (const spot of frame.shadows ?? []) if (!spot.onActor) shadow(spot);
  for (const {actor, cols: w, rows: h, top} of bounds) {
    if (geometry.pixelScale !== undefined) break;
    if (actor.x >= cols || actor.x + w <= 0 || h <= 0 || w <= 0) continue;
    const sprite = actor.sprite ?? pixels?.(actor.art, actor.pose, actor.frame);
    const bg = spriteBackground(frame, actor.id, colors);
    for (let y = Math.max(1, top); y < Math.min(edge, top + h); y++) {
      const line = rowAt(y), sy = y - top;
      for (let x = Math.max(0, actor.x); x < Math.min(cols, actor.x + w); x++) {
        if (!sprite) {if (!transparent) line[x] = {text: ' ', bg}; continue;}
        const col = actor.facing === 1 ? x - actor.x : w - 1 - (x - actor.x);
        const px = Math.floor((col + 0.5) * sprite.width / w);
        const sample = (half: number) => {
          if (actor.sprite && transparent) {
            const py = 2 * sy + half - (2 * h - sprite.height);
            return py < 0 ? null : sprite.pixels[py * sprite.width + px];
          }
          // Align the last half block to the feet even when a large sprite is downsampled.
          const py = half === 1 && sy === h - 1 ? sprite.height - 1 : Math.floor((2 * sy + half + 0.5) * sprite.height / (2 * h));
          return sprite.pixels[py * sprite.width + px];
        };
        const upper = sample(0), lower = sample(1);
        if (upper || lower) paintPixels(x, y, upper, lower, bg);
        else if (!transparent && !shadowHalves?.has(y * cols + x)) line[x] = {text: ' ', bg};
      }
    }
    for (const spot of frame.shadows ?? []) if (spot.onActor === actor.id) shadow(spot);
  }
  // Props over a full-height actor use the row above its head so a Sixel rectangle cannot cover them.
  for (const prop of frame.props) {
    const glyph = prop.kind === 'card' ? '▤' : prop.kind === 'letter' ? '✉' : '♟';
    const text = (prop.kind === 'overflow' ? '' : glyph) + (prop.overflow ? '+' + prop.overflow : '');
    let y = transparent ? Math.min(prop.y, edge - 1) : prop.y;
    for (const {actor, cols: w, rows: h, top} of bounds) {
      if (y >= top && y < top + h && prop.x < actor.x + w && prop.x + stringWidth(text) > actor.x) y = top - 1;
    }
    label(text, prop.x, Math.max(0, y), prop.color);
  }
  const speaker = frame.actors.find(actor => actor.bubble);
  const reservedIcons = new Set<number>();
  const freeCell = (x: number, y: number) => {
    const cell = rowAt(y)[x];
    return cell?.text === ' ' && cell.color === undefined && !reservedIcons.has(y * cols + x) &&
      !bounds.some(({actor, cols: w, rows: h, top}) => y >= Math.max(1, top) && y < top + h && x >= actor.x && x < actor.x + w);
  };
  // Fit labels around cues and around any taller actor that shares the label's row.
  const freeLabel = (text: string, anchor: number, y: number, color: string, limit = cols, plate?: string) => {
    if (y < 0 || y >= rows) return;
    const wanted = Math.min(stringWidth(text) + (plate ? 2 : 0), limit);
    let bestWidth = 0, bestX = 0;
    for (let start = 0; start < cols;) {
      if (!freeCell(start, y)) {start++; continue;}
      let end = start + 1;
      while (end < cols && freeCell(end, y)) end++;
      const width = Math.min(end - start, wanted);
      const x = Math.max(start, Math.min(anchor, end - width));
      if (width > bestWidth || (width === bestWidth && Math.abs(anchor - x) < Math.abs(anchor - bestX))) {
        bestX = x; bestWidth = width;
      }
      start = end;
    }
    if (plate && bestWidth >= 3) {
      const fill = plateColors(plate);
      const end = label(text, bestX + 1, y, fill.color, bestWidth - 2, fill.bg);
      const line = rowAt(y);
      for (const x of [bestX, end]) {
        const bg = backgroundAt?.(x, y) ?? line[x]?.bg;
        line[x] = {text: '▄', color: fill.bg, ...(bg !== undefined && {bg})};
      }
    } else if (bestWidth) label(text, bestX, y, color, bestWidth);
  };
  const hovered = bounds.find(({actor}) => actor.id === frame.nameplate?.actor);
  if (hovered && frame.nameplate) {
    const {text} = frame.nameplate;
    const y = Math.max(0, hovered.top - 1);
    const width = stringWidth(text) + (hovered.actor.plateColor ? 2 : 0);
    freeLabel(text, hovered.actor.x + Math.floor((hovered.cols - width) / 2), y, hovered.actor.color, cols, hovered.actor.plateColor);
  }
  if (frame.caption && frame.caption !== frame.nameplate?.text) freeLabel(frame.caption, 0, 0, colors.text, speaker ? Math.floor(cols / 2) : cols);
  if (speaker?.bubble) freeLabel(speaker.bubble, speaker.x, transparent ? Math.max(0, actorTop(geometry, speaker) - 1) : 0, colors.bubble);
  for (const {actor, cols: w, top} of bounds) {
    if (actor.x + w <= 0 || actor.x >= cols) continue;
    const icon = actor.symbol;
    const iconArt = icon && 'rows' in icon ? icon : undefined;
    const anchor = actor.x + w - 1;
    if (iconArt && placeIcon && geometry.pixelScale !== undefined) {
      const bitmap = {width: [...iconArt.rows[0]!].length, height: iconArt.rows.length,
        pixels: iconArt.rows.flatMap(row => [...row].map(glyph => iconArt.palette[glyph] ?? null))};
      const box = spriteFootprint(bitmap, geometry);
      const left = Math.max(0, Math.min(anchor - box.cols + 1, cols - box.cols));
      const cells = Array.from({length: box.cols * box.rows}, (_, i) => ({x: left + i % box.cols, dy: Math.floor(i / box.cols)}));
      const start = [top - box.rows, top - box.rows - 1].find(y => y >= 0 && box.cols <= cols && cells.every(({x, dy}) => freeCell(x, y + dy)));
      if (start !== undefined) {
        placeIcon(actor.id, left, start, bitmap);
        for (const {x, dy} of cells) reservedIcons.add((start + dy) * cols + x);
        continue;
      }
    } else if (iconArt && (actor.sprite || pixels) && geometry.pixelScale === undefined) {
      const glyphs = iconArt.rows.map(row => [...row]);
      const width = glyphs[0]!.length, height = Math.ceil(glyphs.length / 2);
      const left = Math.max(0, Math.min(anchor - width + 1, cols - width));
      const pad = glyphs.length % 2;
      const start = [top - height, top - height - 1].find(y => y >= 0 && width <= cols && glyphs.every((row, py) =>
        row.every((glyph, px) => glyph === '.' || freeCell(left + px, y + Math.floor((py + pad) / 2)))));
      if (start !== undefined) {
        const colorAt = (px: number, py: number) => iconArt.palette[glyphs[py]?.[px] ?? '.'];
        for (let row = 0; row < height; row++) {
          const y = start + row, line = rowAt(y);
          const py = 2 * row - pad;
          for (let px = 0; px < width; px++) {
            const x = left + px;
            const cell = transparentHalves(colorAt(px, py), colorAt(px, py + 1), backgroundAt?.(x, y) ?? line[x]?.bg);
            if (cell) line[x] = cell;
          }
        }
        continue;
      }
    }
    if (icon) freeLabel(icon.glyph, anchor, Math.max(0, top - 1), actor.color);
    else if (actor.mark && actor.id !== frame.nameplate?.actor) {
      const glyph = {check: '✓', cross: '×', '!': '!'}[actor.mark];
      freeLabel(glyph, actor.x + Math.floor(w / 2), Math.max(0, top - 1), actor.color);
    }
  }
  if (frame.hidden) label('+' + frame.hidden, cols, edge, colors.text);
  return lines;
}

export function renderStage(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels, placeIcon?: PlaceIcon): SideSegment[][] {
  return stageCells(frame, geometry, colors, pixels, undefined, placeIcon).map(line => {
    const runs: SideSegment[] = [];
    for (const cell of line) {
      if (!cell.text) continue;
      const last = runs.at(-1);
      if (last && last.color === cell.color && last.bg === cell.bg) runs[runs.length - 1] = {...last, text: last.text + cell.text};
      else runs.push(cell);
    }
    return runs;
  });
}

export function renderPerch(frame: StageFrame, geometry: StageGeometry, y: number,
  backgroundAt: (x: number, row: number) => string | undefined, pixels?: SpritePixels, placeIcon?: PlaceIcon): PerchCell[] {
  const cells = stageCells(frame, geometry, stagePalette(), pixels, (x, row) => backgroundAt(x, y + row), placeIcon);
  return cells.flatMap((line, row) => line.flatMap((cell, x) =>
    cell.text && (cell.text !== ' ' || cell.color !== undefined) ? [{...cell, x, y: y + row}] : []));
}

export function renderHalfBlock(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels): (readonly SideSegment[])[] {
  return renderStage(frame, geometry, colors, pixels);
}
