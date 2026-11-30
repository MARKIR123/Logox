import stringWidth from 'string-width';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, safeText} from '../terminal/text.js';
import type {PerchCell, SideSegment} from '../terminal/terminal-plane.js';
import type {Pose} from './director.js';
import {actorTop, stageEdge, type StageFrame, type StageGeometry} from './layout.js';

/** The caller binds the desired art size. Frames are in row-major order, with null for transparency. */
export type SpritePixels = (art: string, pose: Pose, frame: number) => {
  readonly width: number; readonly height: number; readonly pixels: readonly (string | null)[];
};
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

/** Both backends share the cell stage. Without pixels, actor rectangles contain only their stable backing colour. */
function stageCells(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels,
  backgroundAt?: (x: number, y: number) => string | undefined): SideSegment[][] {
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
  const label = (value: string, x: number, y: number, color: string, limit = cols) => {
    if (y < 0 || y >= rows || !cols) return;
    const line = rowAt(y);
    const text = clipLine(safeText(value).replace(/[\t\n]/g, ' '), limit);
    let column = Math.max(0, Math.min(x, cols - stringWidth(text)));
    for (const {segment} of graphemes.segment(text)) {
      const width = stringWidth(segment);
      if (!width) continue;
      const bg = backgroundAt?.(column, y);
      line[column] = {...line[column], text: segment, color, ...(bg !== undefined && {bg})};
      for (let offset = 1; offset < width; offset++) line[column + offset] = {text: ''};
      column += width;
    }
  };
  const bounds = [...frame.helpers ?? [], ...frame.actors].map(actor => ({actor, ...geometry.spriteCells(actor.art), top: actorTop(geometry, actor)}));
  for (const {actor, cols: w, rows: h, top} of bounds) {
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
        if (transparent) {
          const cell = transparentHalves(upper, lower, backgroundAt?.(x, y));
          if (cell) line[x] = cell;
          continue;
        }
        line[x] = upper || lower ? {text: '▀', color: upper ?? bg, bg: lower ?? bg} : {text: ' ', bg};
      }
    }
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
  const freeCell = (x: number, y: number) => {
    const cell = rowAt(y)[x];
    return cell?.text === ' ' && cell.color === undefined &&
      !bounds.some(({actor, cols: w, rows: h, top}) => y >= Math.max(1, top) && y < top + h && x >= actor.x && x < actor.x + w);
  };
  // Fit labels around cues and around any taller actor that shares the label's row.
  const freeLabel = (text: string, anchor: number, y: number, color: string, limit = cols) => {
    if (y < 0 || y >= rows) return;
    const wanted = Math.min(stringWidth(text), limit);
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
    if (bestWidth) label(text, bestX, y, color, bestWidth);
  };
  const hovered = bounds.find(({actor}) => actor.id === frame.nameplate?.actor);
  if (hovered && frame.nameplate) {
    const {text} = frame.nameplate;
    const y = Math.max(0, hovered.top - 1);
    freeLabel(text, hovered.actor.x + Math.floor((hovered.cols - stringWidth(text)) / 2), y, hovered.actor.color);
  }
  if (frame.caption && frame.caption !== frame.nameplate?.text) freeLabel(frame.caption, 0, 0, colors.text, speaker ? Math.floor(cols / 2) : cols);
  if (speaker?.bubble) freeLabel(speaker.bubble, speaker.x, transparent ? Math.max(0, actorTop(geometry, speaker) - 1) : 0, colors.bubble);
  for (const {actor, cols: w, top} of bounds) {
    if (actor.x + w <= 0 || actor.x >= cols) continue;
    const icon = actor.symbol;
    const anchor = actor.x + w - 1;
    if (icon && 'rows' in icon && (actor.sprite || pixels)) {
      const glyphs = icon.rows.map(row => [...row]);
      const width = glyphs[0]!.length, height = Math.ceil(glyphs.length / 2);
      const left = Math.max(0, Math.min(anchor - width + 1, cols - width));
      const pad = glyphs.length % 2;
      const start = [top - height, top - height - 1].find(y => y >= 0 && width <= cols && glyphs.every((row, py) =>
        row.every((glyph, px) => glyph === '.' || freeCell(left + px, y + Math.floor((py + pad) / 2)))));
      if (start !== undefined) {
        const colorAt = (px: number, py: number) => icon.palette[glyphs[py]?.[px] ?? '.'];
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

export function renderStage(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels): SideSegment[][] {
  return stageCells(frame, geometry, colors, pixels).map(line => {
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
  backgroundAt: (x: number, row: number) => string | undefined, pixels?: SpritePixels): PerchCell[] {
  const cells = stageCells(frame, geometry, stagePalette(), pixels, (x, row) => backgroundAt(x, y + row));
  return cells.flatMap((line, row) => line.flatMap((cell, x) =>
    cell.text && (cell.text !== ' ' || cell.color !== undefined) ? [{...cell, x, y: y + row}] : []));
}

export function renderHalfBlock(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels): (readonly SideSegment[])[] {
  return renderStage(frame, geometry, colors, pixels);
}
