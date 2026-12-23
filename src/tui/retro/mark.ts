/**
 * The name at any size. At its own size it is the hand-set drawing of the emblem; a larger window gets the same letters drawn again, stroke by stroke, so an
 * edge stays one pixel sharp instead of every pixel growing. The badge comes from the 52-pixel master.
 */
import {EMBLEM_MASTER, EMBLEM_WORDMARK_PIXELS} from '../appearance/emblem.js';

/** The name with its badge, the name alone, or only the light over the water. */
export type Mark = 'full' | 'word' | 'light';
export interface MarkArt {
  /** `t` letters, `b` and `w` ring and core of the badge, `.` nothing. The place of the light stays empty. */
  readonly rows: readonly string[]; readonly width: number;
  /** Centre of the light, in pixels from the upper left corner. */
  readonly lightX: number; readonly lightY: number;
  /** 1 is the drawing itself; everything around the light grows with it. */
  readonly scale: number;
}
const BADGE = ['.......bb.......', '......bbbb......', '.....bb..bb.....', '......b..b......', '................', '..ww...bb...ww..', '.ww...b..b...ww.', 'ww...b.ww.b...ww',
  'ww...b.ww.b...ww', '.ww...b..b...ww.', '..ww...bb...ww..', '................', '......b..b......', '.....bb..bb.....', '......bbbb......', '.......bb.......'];
const OWN: Record<Mark, MarkArt> = {
  full: {rows: EMBLEM_WORDMARK_PIXELS.map((row, y) => BADGE[y] + '....' + row), width: 92, lightX: 69.5, lightY: 7.5, scale: 1},
  word: {rows: [...EMBLEM_WORDMARK_PIXELS], width: 72, lightX: 49.5, lightY: 7.5, scale: 1},
  light: {rows: [], width: 16, lightX: 7.5, lightY: 7.5, scale: 1},
};

type Point = readonly [number, number];
/** Middle lines of the strokes in the drawing's own pixels; a stroke is two wide. Ends run past the letter's box and are cut there. */
const LETTERS: readonly {readonly x: number; readonly width: number; readonly lines: readonly (readonly Point[])[]}[] = [
  {x: 0, width: 10, lines: [[[1, -2], [1, 12.8], [2.2, 14], [13, 14]]]},
  {x: 14, width: 10, lines: [[[3.7, 2], [6.3, 2], [9, 4.7], [9, 11.3], [6.3, 14], [3.7, 14], [1, 11.3], [1, 4.7], [3.7, 2]]]},
  {x: 28, width: 10, lines: [[[13, 2], [3.7, 2], [1, 4.7], [1, 11.3], [3.7, 14], [6.3, 14], [9, 11.3], [9, 8.2], [5.6, 8.2]]]},
  {x: 62, width: 10, lines: [[[1, -2], [1, 3.6], [9, 12.4], [9, 18]], [[9, -2], [9, 3.6], [1, 12.4], [1, 18]]]},
];
const LIGHT_X = 50, WORD_X = 20, TOP = 1, BOTTOM = 15;
const away = (x: number, y: number, [ax, ay]: Point, [bx, by]: Point) => {
  const dx = bx - ax, dy = by - ay, k = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - dx * k, y - ay - dy * k);
};
/** The badge's pixel at `x`,`y` of `size`: whichever ink fills most of the master under it. */
function badge(col: number, line: number, size: number): string {
  // Read from one quarter, so that the badge stays the same on all four sides at every size.
  const x = Math.min(col, size - 1 - col), y = Math.min(line, size - 1 - line);
  const from = 2, span = EMBLEM_MASTER.length - from * 2, step = span / size, votes = {b: 0, w: 0}, parts = 6;
  for (let b = 0; b < parts; b++) for (let a = 0; a < parts; a++) {
    const ink = EMBLEM_MASTER[Math.floor(from + (y + (b + 0.5) / parts) * step)]?.[Math.floor(from + (x + (a + 0.5) / parts) * step)];
    if (ink === 'b' || ink === 'w') votes[ink]++;
  }
  return votes.b + votes.w < parts * parts * 0.5 ? '.' : votes.b >= votes.w ? 'b' : 'w';
}
function draw(size: number): MarkArt {
  const scale = size / 16, half = Math.round(92 * scale / 2), width = half * 2, rows: string[] = [];
  for (let y = 0; y < size; y++) {
    let row = '';
    for (let x = 0; x < width; x++) {
      if (x < size) {row += badge(x, y, size); continue;}
      const wx = (x + 0.5) / scale - WORD_X, wy = (y + 0.5) / scale, letter = LETTERS.find(item => wx >= item.x && wx < item.x + item.width);
      row += letter && wy >= TOP && wy < BOTTOM && letter.lines.some(line => line.some((point, i) => i > 0 && away(wx - letter.x, wy, line[i - 1]!, point) <= 1)) ? 't' : '.';
    }
    rows.push(row);
  }
  return {rows, width, lightX: (WORD_X + LIGHT_X) * scale - 0.5, lightY: size / 2 - 0.5, scale};
}
const drawn = new Map<number, MarkArt>();
export const MARK_SIZE = 16, MARK_LARGEST = 48;
/** `size` is the height in pixels, in steps of four: sixteen is the drawing itself, and only the full name grows. */
export function markArt(mark: Mark, size = MARK_SIZE): MarkArt {
  if (mark !== 'full' || size <= MARK_SIZE) return OWN[mark];
  const height = Math.min(MARK_LARGEST, Math.floor(size / 4) * 4), known = drawn.get(height); if (known) return known;
  const art = draw(height); drawn.set(height, art); return art;
}
/** The largest height whose name still fits `width` cells across. */
export const markSizeFor = (width: number): number => Math.max(MARK_SIZE, Math.min(MARK_LARGEST, Math.floor(width / 92 * 16 / 4) * 4));
