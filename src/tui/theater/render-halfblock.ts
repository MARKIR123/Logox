import stringWidth from 'string-width';
import {contrastRatio, TEXT_CONTRAST} from '../../config/theme-legibility.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, safeText, segmenter as graphemes} from '../terminal/text.js';
import type {PerchCell, SideSegment} from '../terminal/terminal-plane.js';
import {composePlate, plateHeight} from './critter-plate.js';
import {stillSymbol, symbolBitmap} from './critter-symbols.js';
import type {Pose} from './director.js';
import {actorTop, stageEdge, type StageFrame, type StageGeometry, type StageShadow} from './layout.js';

/** The caller binds the desired art size. Frames are in row-major order, with null for transparency. */
export interface PixelGrid {
  readonly width: number; readonly height: number; readonly pixels: readonly (string | null)[];
}
export type SpritePixels = (art: string, pose: Pose, frame: number) => PixelGrid;
/** Pixel coordinates measured from the stage origin, before conversion to the Sixel cursor cell. */
export type PlaceIcon = (id: string, x: number, y: number, icon: PixelGrid) => void;
interface Rect {readonly x: number; readonly y: number; readonly width: number; readonly height: number}
interface PixelIcon extends Rect {readonly id: string; readonly bitmap: PixelGrid}
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
export interface StagePalette {
  readonly stage: string; readonly floor: string; readonly light: string; readonly bubble: string; readonly text: string;
}
export function stagePalette(stage = palette.surface): StagePalette {
  return {stage, floor: palette.line, light: mixHex(palette.strong, stage, 0.16), bubble: palette.fg, text: palette.fg};
}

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
  backgroundAt?: (x: number, y: number) => string | undefined, placeIcon?: PlaceIcon, front = Infinity): SideSegment[][] {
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
  const icons: PixelIcon[] = [];
  const zoom = geometry.pixelScale ?? 1;
  const {width: cellW, height: cellH} = geometry.pixelScale === undefined ? {width: 1, height: 2} : geometry.cell;
  const cellRect = (x: number, y: number): Rect => ({x: x * cellW, y: y * cellH, width: cellW, height: cellH});
  const clearCell = (x: number, y: number) => {
    const cell = rowAt(y)[x];
    return cell?.text === ' ' && cell.color === undefined &&
      !bounds.some(({actor, cols: w, rows: h, top}) => y >= Math.max(1, top) && y < top + h && x >= actor.x && x < actor.x + w);
  };
  const freeCell = (x: number, y: number) => clearCell(x, y) && !icons.some(icon => overlaps(icon, cellRect(x, y)));
  const freePixels = (rect: Rect) => {
    if (rect.y < 0 || rect.y + rect.height > edge * cellH || icons.some(icon => overlaps(icon, rect))) return false;
    for (let row = Math.floor(rect.y / cellH); row < Math.ceil((rect.y + rect.height) / cellH); row++) {
      for (let col = Math.floor(rect.x / cellW); col < Math.ceil((rect.x + rect.width) / cellW); col++) {
        if (!clearCell(col, row)) return false;
      }
    }
    return true;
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
  let plate: PixelIcon | undefined;
  if (hovered && frame.nameplate) {
    const {text} = frame.nameplate;
    const y = Math.max(0, hovered.top - 1);
    const width = stringWidth(text) + (hovered.actor.plateColor ? 2 : 0);
    if (placeIcon && geometry.pixelScale !== undefined) {
      const {actor} = hovered;
      const [name, status = ''] = text.split(' · ', 2);
      const height = plateHeight() * zoom;
      const center = (actor.x + hovered.cols / 2) * cellW;
      for (const top of [hovered.top * cellH - height, hovered.top * cellH - height - cellH]) {
        if (top < 0) continue;
        const free = (x: number) => freePixels({x: x * cellW, y: top, width: cellW, height});
        let bestDistance = Infinity;
        for (let left = 0; left < cols;) {
          if (!free(left)) {left++; continue;}
          let right = left + 1;
          while (right < cols && free(right)) right++;
          const bitmap = composePlate(actor.id, frame.nameplate.name ?? name!, frame.nameplate.status ?? status,
            actor.plateColor ?? actor.color, Math.floor((right - left) * cellW / zoom));
          if (bitmap) {
            const width = bitmap.width * zoom;
            const x = Math.min(right * cellW - width, Math.max(left * cellW, Math.round(center - width / 2)));
            const distance = Math.abs(x + width / 2 - center);
            if (!plate || width > plate.width || width === plate.width && distance < bestDistance) {
              plate = {id: 'plate:' + actor.id, x, y: top, width, height, bitmap};
              bestDistance = distance;
            }
          }
          left = right;
        }
        if (plate) {icons.push(plate); break;}
      }
    }
    if (!plate) freeLabel(text, hovered.actor.x + Math.floor((hovered.cols - width) / 2), y, hovered.actor.color, cols, hovered.actor.plateColor);
  }
  if (frame.caption && frame.caption !== frame.nameplate?.text) freeLabel(frame.caption, 0, 0, colors.text, speaker ? Math.floor(cols / 2) : cols);
  if (speaker?.bubble) freeLabel(speaker.bubble, speaker.x, transparent ? Math.max(0, actorTop(geometry, speaker) - 1) : 0, colors.bubble);
  const symbolBackground = frame.symbolBackground ?? colors.stage;
  for (const {actor, cols: w, top} of bounds) {
    if (actor.x + w <= 0 || actor.x >= cols) continue;
    const icon = actor.symbol;
    const iconArt = icon && 'rows' in icon ? icon : undefined;
    const anchor = actor.x + w - 1;
    const effects = actor.symbolFrames ?? stillSymbol;
    if (!effects.length) continue;
    const animated = actor.symbolFrames !== undefined;
    const before = icons.length;
    if (iconArt && (placeIcon || geometry.pixelScale === undefined && (actor.sprite || pixels))) {
      for (const effect of effects) {
        const bitmap = symbolBitmap(iconArt, symbolBackground, effect.opacity);
        const width = bitmap.width * zoom, height = bitmap.height * zoom;
        const maxX = (cols - Math.ceil(width / cellW)) * cellW;
        if (maxX < 0) continue;
        const right = (anchor + 1) * cellW;
        const dx = Math.round(effect.x * cellW + (effect.lane ?? 0) * width / 2);
        const clearance = !effect.beside && frame.nameplate?.actor === actor.id
          ? plate ? top * cellH - plate.y : animated ? cellH : 0 : 0;
        const y = top * cellH - height - clearance + Math.round(effect.y * cellH);
        const left = Math.min(maxX, Math.max(0, right - Math.ceil(width / cellW) * cellW));
        const candidates = effect.beside ? [right + dx, actor.x * cellW - width - dx]
          : animated ? [left + dx, left + dx - width, left + dx + width] : [left];
        const limit = animated ? cols * cellW - width : maxX;
        const paths = candidates.map(x => Math.min(limit, Math.max(0, x)));
        const id = effect.slot === 0 ? actor.id : actor.id + ':' + effect.slot;
        const spot = [y, y - cellH].flatMap(row => paths.map(x => ({id, x, y: row, width, height, bitmap}))).find(freePixels);
        if (spot) icons.push(spot);
      }
    }
    if (icons.length !== before) {
      // Use the final pixel placement, including animation and plate clearance.
      // Drop an intersecting icon whole, without falling back to a text glyph.
      for (let i = icons.length - 1; i >= before; i--) {
        const icon = icons[i]!;
        if (icon.y + icon.height > front * cellH) icons.splice(i, 1);
      }
      continue;
    }
    if (icon) {
      const opacity = effects.at(-1)!.opacity;
      freeLabel(icon.glyph, anchor, Math.max(0, top - 1), opacity === 1 ? actor.color : mixHex(actor.color, symbolBackground, opacity));
    }
    else if (actor.mark && actor.id !== frame.nameplate?.actor) {
      const glyph = {check: '✓', cross: '×', '!': '!'}[actor.mark];
      freeLabel(glyph, actor.x + Math.floor(w / 2), Math.max(0, top - 1), actor.color);
    }
  }
  if (placeIcon) for (const {id, x, y, bitmap} of icons) placeIcon(id, x, y, bitmap);
  else if (icons.length) {
    const halves = new Map<number, [string | null, string | null]>();
    for (const {x, y, bitmap} of icons) for (const [i, color] of bitmap.pixels.entries()) {
      if (!color) continue;
      const half = y + Math.floor(i / bitmap.width);
      const index = Math.floor(half / 2) * cols + x + i % bitmap.width;
      const pair = halves.get(index) ?? [null, null];
      pair[half % 2] = color;
      halves.set(index, pair);
    }
    for (const [index, [upper, lower]] of halves) {
      const x = index % cols, y = Math.floor(index / cols), line = rowAt(y);
      const cell = transparentHalves(upper, lower, backgroundAt?.(x, y) ?? line[x]?.bg);
      if (cell) line[x] = cell;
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
  backgroundAt: (x: number, row: number) => string | undefined, pixels?: SpritePixels, placeIcon?: PlaceIcon, front = Infinity): PerchCell[] {
  const cells = stageCells(frame, geometry, stagePalette(), pixels, (x, row) => backgroundAt(x, y + row), placeIcon, front - y);
  return cells.flatMap((line, row) => line.flatMap((cell, x) =>
    cell.text && (cell.text !== ' ' || cell.color !== undefined) ? [{...cell, x, y: y + row}] : []));
}

export function renderHalfBlock(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels): (readonly SideSegment[])[] {
  return renderStage(frame, geometry, colors, pixels);
}
