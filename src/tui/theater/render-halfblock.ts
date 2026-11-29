import stringWidth from 'string-width';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, safeText} from '../terminal/text.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import type {Pose} from './director.js';
import type {StageFrame, StageGeometry} from './layout.js';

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

/** Both backends share the cell stage. Without pixels, actor rectangles contain only their stable backing colour. */
export function renderStage(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels?: SpritePixels): SideSegment[][] {
  const {cols, rows} = geometry, light = frame.spotlight;
  const lines = Array.from({length: rows}, (_, y) => Array.from({length: cols}, (_, x): SideSegment => {
    const lit = light && y > 0 && Math.abs(x + 0.5 - light.x - light.width / 2) <= light.width / 2 * y / Math.max(1, rows - 1);
    return {text: ' ', bg: y === rows - 1 ? colors.floor : lit ? colors.light : colors.stage};
  }));
  const label = (value: string, x: number, y: number, color: string, limit = cols) => {
    const line = lines[y];
    if (!line || !cols) return;
    const text = clipLine(safeText(value).replace(/[\t\n]/g, ' '), limit);
    let column = Math.max(0, Math.min(x, cols - stringWidth(text)));
    for (const {segment} of graphemes.segment(text)) {
      const width = stringWidth(segment);
      if (!width) continue;
      line[column] = {...line[column], text: segment, color};
      for (let offset = 1; offset < width; offset++) line[column + offset] = {text: ''};
      column += width;
    }
  };
  const bounds = frame.actors.map(actor => ({actor, ...geometry.spriteCells(actor.art)}));
  for (const {actor, cols: w, rows: h} of bounds) {
    if (actor.x >= cols || actor.x + w <= 0 || h <= 0 || w <= 0) continue;
    const sprite = pixels?.(actor.art, actor.pose, actor.frame);
    for (let y = Math.max(1, rows - h); y < rows; y++) {
      const line = lines[y]!, sy = y - (rows - h);
      for (let x = Math.max(0, actor.x); x < Math.min(cols, actor.x + w); x++) {
        if (!sprite) {line[x] = {text: ' ', bg: colors.stage}; continue;}
        const col = actor.facing === 1 ? x - actor.x : w - 1 - (x - actor.x);
        const px = Math.floor((col + 0.5) * sprite.width / w);
        const sample = (half: number) => sprite.pixels[Math.floor((2 * sy + half + 0.5) * sprite.height / (2 * h)) * sprite.width + px];
        const upper = sample(0), lower = sample(1);
        line[x] = upper || lower ? {text: '▀', color: upper ?? colors.stage, bg: lower ?? colors.stage} : {text: ' ', bg: colors.stage};
      }
    }
  }
  // Props over a full-height actor use the row above its head so a Sixel rectangle cannot cover them.
  for (const prop of frame.props) {
    const glyph = prop.kind === 'card' ? '▤' : prop.kind === 'letter' ? '✉' : '♟';
    const text = glyph + (prop.overflow ? '+' + prop.overflow : '');
    let y = prop.y;
    for (const {actor, cols: w, rows: h} of bounds) {
      if (prop.x < actor.x + w && prop.x + stringWidth(text) > actor.x) y = Math.min(y, rows - h - 1);
    }
    label(text, prop.x, Math.max(0, y), prop.color);
  }
  for (const {actor, cols: w, rows: h} of bounds) {
    if (actor.mark && actor.x + w > 0 && actor.x < cols) {
      label(actor.mark === 'check' ? '✓' : actor.mark === 'cross' ? '×' : '!', actor.x + Math.floor(w / 2), Math.max(0, rows - h - 1), actor.color);
    }
  }
  const speaker = frame.actors.find(actor => actor.bubble);
  // Full-height actors share the header with cards and status marks. Fit text into the nearest free run.
  const header = (text: string, anchor: number, color: string, limit = cols) => {
    const line = lines[0];
    if (!line) return;
    const wanted = Math.min(stringWidth(text), limit);
    let bestWidth = 0, bestX = 0;
    for (let start = 0; start < cols;) {
      if (line[start]?.text !== ' ' || line[start]?.color !== undefined) {start++; continue;}
      let end = start + 1;
      while (end < cols && line[end]?.text === ' ' && line[end]?.color === undefined) end++;
      const width = Math.min(end - start, wanted);
      const x = Math.max(start, Math.min(anchor, end - width));
      if (width > bestWidth || (width === bestWidth && Math.abs(anchor - x) < Math.abs(anchor - bestX))) {
        bestX = x; bestWidth = width;
      }
      start = end;
    }
    if (bestWidth) label(text, bestX, 0, color, bestWidth);
  };
  if (frame.caption) header(frame.caption, 0, colors.text, speaker ? Math.floor(cols / 2) : cols);
  if (speaker?.bubble) header(speaker.bubble, speaker.x, colors.bubble);
  if (frame.hidden) label('+' + frame.hidden, cols, rows - 1, colors.text);
  return lines.map(line => {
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

export function renderHalfBlock(frame: StageFrame, geometry: StageGeometry, colors: StagePalette, pixels: SpritePixels): (readonly SideSegment[])[] {
  return renderStage(frame, geometry, colors, pixels);
}
