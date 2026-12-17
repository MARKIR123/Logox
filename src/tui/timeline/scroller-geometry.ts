// Scroller geometry: layout constants, round/index/thumb types, index builders and track-row math.
import {turnMessageId} from './fold-id.js';
import {safeText} from '../terminal/text.js';
import type {SceneRow} from './scene.js';
import type {Row} from './viewport.js';

/** Blank separation column always kept between timeline content and the scroller so lines/marks never touch content. */
export const SCROLLER_GAP = 1;
/** Width of the scroller column band itself (excluding the 1-col blank gap). */
export const SCROLLER_LADDER_COLS = 3;
/** Fixed horizontal length (in cells) of each round node line while hovered. */
export const SCROLLER_NODE_LEN = 2;
/** Columns reserved on normal terminals (>= 60 cols): 1 blank gap + 3 scroller columns (1 drawn at rest, expanded on hover). */
export const SCROLLER_RESERVE = SCROLLER_GAP + SCROLLER_LADDER_COLS;
/** Columns reserved on narrow terminals (< 60 cols): 1 blank gap + 1 track column only. */
export const SCROLLER_NARROW_RESERVE = SCROLLER_GAP + 1;
/** Timeline width threshold below which the scroller stays in 1-column mode. */
export const SCROLLER_NARROW_THRESHOLD = 60;
/** Number of consecutive 1-round-per-row rows inside the dense-session hover magnifier lens. */
export const SCROLLER_LENS_ROWS = 7;
/** Minimum viewport thumb height in rows so a thumb overlapping a `•` dot always retains visible `┃` rows. */
export const SCROLLER_MIN_THUMB_ROWS = 3;

export const clampInt = (value: number, min: number, max: number): number =>
  max <= min ? min : Math.max(min, Math.min(max, value));

export interface ScrollerRound {
  readonly index: number;
  /** First row index of this round in the full timeline row list. */
  readonly startRow: number;
  /** Last row index (inclusive) of this round in the full timeline row list. */
  readonly endRow: number;
  /** Header row `messageId` for stable jump anchoring (falls back to `__top__` if empty). */
  readonly headerMessageId: string;
  /** Prompt text that initiated the round (user message or Director assignment). */
  readonly prompt: string;
  /** Folded `<synopsis>` summary text written by the model for this round, if any. */
  readonly synopsis?: string | undefined;
  /** Total round work duration in milliseconds (same value as the round footer; 0 when unknown). */
  readonly durationMs: number;
  /** Round completion timestamp in epoch ms (same value as the round footer; undefined when unknown/running). */
  readonly finishedAt?: number | undefined;
}

export interface ScrollerIndex {
  /** Changes as estimated heights are measured in a windowed timeline. */
  readonly revision?: number;
  readonly totalRows: number;
  readonly rounds: readonly ScrollerRound[];
}

export interface ScrollerThumb {
  readonly top: number;
  readonly bottom: number;
  readonly size: number;
}

/** Permanent column reservation: 0 when hidden (content fits), 2 when narrow (< 60 cols: 1 gap + 1 track), 4 otherwise (1 gap + 3 scroller cols). */
export function scrollerReserveWidth(timelineWidth: number, visible: boolean): number {
  if (!visible || timelineWidth < 12) return 0;
  return timelineWidth < SCROLLER_NARROW_THRESHOLD ? SCROLLER_NARROW_RESERVE : SCROLLER_RESERVE;
}

/** Build a `ScrollerIndex` from finalized rounds and total row count. */
export function buildScrollerIndex(rounds: readonly ScrollerRound[], totalRows: number): ScrollerIndex {
  return {totalRows, rounds};
}

/** Fallback index derived purely from rows (used for demo scenes or plain `timelineRows`). */
export function scrollerIndexFromRows(rows: readonly Row[]): ScrollerIndex {
  const rounds: ScrollerRound[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as SceneRow;
    if (row.turnStart) {
      if (rounds.length > 0) {
        const prev = rounds[rounds.length - 1]!;
        rounds[rounds.length - 1] = {...prev, endRow: Math.max(prev.startRow, i - 1)};
      }
      const bodyId = turnMessageId(row.messageId);
      const parts: string[] = [];
      for (let j = i + 1; j < rows.length && rows[j]!.messageId === bodyId && parts.length < 4; j++) {
        parts.push(rows[j]!.text);
      }
      const prompt = safeText(parts.join(' ')).replace(/\s+/g, ' ').trim();
      rounds.push({
        index: rounds.length,
        startRow: i,
        endRow: Math.max(i, rows.length - 1),
        headerMessageId: row.messageId,
        prompt,
        durationMs: 0,
      });
    }
  }
  if (rounds.length > 0) {
    const last = rounds[rounds.length - 1]!;
    rounds[rounds.length - 1] = {...last, endRow: Math.max(last.startRow, rows.length - 1)};
  }
  return buildScrollerIndex(rounds, rows.length);
}

/** Proportional vertical row (0..height-1) on the scroller track for a timeline row index. */
export function rowToTrackY(row: number, totalRows: number, height: number): number {
  if (height <= 1 || totalRows <= 1) return 0;
  const clamped = Math.max(0, Math.min(totalRows - 1, row));
  return Math.round((clamped / (totalRows - 1)) * (height - 1));
}

/** Viewport thumb span `[top, bottom]` (inclusive) on the scroller track (`height` rows, representing `viewportHeight` rows of `totalRows`). */
export function thumbRange(start: number, totalRows: number, height: number, viewportHeight = height): ScrollerThumb {
  if (height <= 0 || totalRows <= 0) return {top: 0, bottom: 0, size: 0};
  const vp = Math.max(1, viewportHeight);
  if (totalRows <= vp) return {top: 0, bottom: height - 1, size: height};
  const minSize = Math.min(height, SCROLLER_MIN_THUMB_ROWS);
  const size = Math.max(minSize, Math.min(height, Math.round((vp / totalRows) * height)));
  const maxStart = Math.max(1, totalRows - vp);
  const maxTop = Math.max(0, height - size);
  const top = Math.round((Math.max(0, Math.min(maxStart, start)) / maxStart) * maxTop);
  return {top, bottom: top + size - 1, size};
}

/** Map a dragged thumb top Y back to a viewport `start` row index. */
export function thumbYToStart(targetTop: number, totalRows: number, height: number, viewportHeight = height): number {
  const vp = Math.max(1, viewportHeight);
  const maxStart = Math.max(0, totalRows - vp);
  if (maxStart <= 0) return 0;
  const {size} = thumbRange(0, totalRows, height, vp);
  const maxTop = Math.max(1, height - size);
  const clamped = Math.max(0, Math.min(maxTop, targetTop));
  return Math.round((clamped / maxTop) * maxStart);
}

/** Map a direct track click Y (0..height-1) to a proportional viewport `start` row index. */
export function trackYToStart(y: number, totalRows: number, height: number, viewportHeight = height): number {
  const vp = Math.max(1, viewportHeight);
  const maxStart = Math.max(0, totalRows - vp);
  if (maxStart <= 0 || height <= 1) return 0;
  const clamped = Math.max(0, Math.min(height - 1, y));
  return Math.round((clamped / (height - 1)) * maxStart);
}

/** Index of the round currently under the viewport (or -1 when there are no rounds). */
export function currentRoundIndex(index: ScrollerIndex, viewStart: number, height: number): number {
  const {rounds, totalRows} = index;
  if (!rounds.length) return -1;
  const maxStart = Math.max(0, totalRows - height);
  if (viewStart >= maxStart) return rounds.length - 1;
  let lo = 0, hi = rounds.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rounds[mid]!.startRow <= viewStart + 1) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}
