// Right-edge timeline side scroller:
// - Always keeps a 1-column blank gap between timeline content and the scroller (`SCROLLER_GAP = 1`).
// - Draws across the full timeline viewport height (`0..timelineHeight-1`, never composer rows), whether theater perch is on or off.
// - Resting (1 col drawn at the right edge of 4 reserved cols: 1 gap + 3 scroller cols):
//   thin vertical line (`│`) with zero end caps (`╷`/`╵`): track is light/faint grey (`restingTrackColor()`),
//   viewport segment is the same `│` glyph in a darker muted grey-blue tinted toward accent
//   (`restingThumbColor()`), and round dot nodes (`•`, U+2022, 1 cell wide in Consolas and Cascadia Mono)
//   on the line (`palette.muted` on track; `restingThumbColor()` inside viewport segment).
//   Density rule: any two resting dots keep at least one `│` between them; rounds that map into the same
//   stretch merge into one dot at that stretch's proportional position so the line always reads as a line
//   with stations. When all rounds already fit with >= 1 `│` between them, nothing merges. No full accent,
//   no error marks, no bold at rest, and no `┤`.
// - Hovered (expands smoothly over ~150 ms via `TerminalPlane`, keeping the 1-col blank gap intact):
//   - Few rounds (no merging): no lens; viewport segment turns into `┃` (accent), ONLY the node under the
//     mouse turns in place into a fixed 2-cell bold accent short line (`━━`), all other nodes stay `•` in place.
//   - Dense rounds (rounds were merged at rest): a fisheye magnifier lens of `SCROLLER_LENS_ROWS` (7) rows
//     opens around the pointer, giving consecutive rounds 1 row each (no `│` between them) while compressing
//     rounds outside the lens with the at-least-one-`│` rule where space allows (total height unchanged).
//     Moving inside the lens moves focus 1 round per row; reaching a lens edge slides the lens smoothly with
//     the pointer so all rounds can be scrubbed continuously without jumps. ONLY the hovered round becomes
//     `━━` (accent, bold); every other node inside and outside the lens stays a plain `•`. The viewport
//     segment (`┃`) is recomputed in lens coordinates, and opening/closing/sliding glide over ~150 ms.
// - Preview card (overlay plane to the left of the scroller when hovering a node; uses the page/timeline
//   background via `canvasBg()`, never `palette.surface`, with a muted rounded border; clears its interior to
//   spaces so underlying timeline text never shows through; stays open while pointer moves across the 1-col
//   gap onto it, and clicking anywhere on the card jumps to the focused round):
//     1. User's prompt (1 line, clipped with `…`);
//     2. Muted horizontal rule (`─` across inner width) + model's folded `<synopsis>` reflowed to card width
//        (CJK-aware paragraph reflow) and clipped to 4 lines with `…` (rule + block omitted when absent);
//     3. Muted round work time & finish timestamp matching the round footer (`3m 12s · 14:32`, date only when not today).
// - Hidden (giving back all reserved columns) when content fits in the viewport; narrow (< 60 cols) reserves 2
//   columns (1 blank gap + 1 track column) and stays in 1-column mode.
import {turnMessageId} from './fold-id.js';
import {formatElapsed, formatFinishTime} from '../appearance/animation.js';
import {canvasBg, mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {lerpColor} from '../panels/hover-fade.js';
import type {PlaneScroller, ScrollerOverlay, SideSegment} from '../terminal/terminal-plane.js';
import {clipLine, displayWidth as stringWidth, safeText} from '../terminal/text.js';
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
/** Continuous vertical line glyph used at rest (track and viewport segment). */
export const SCROLLER_TRACK_GLYPH = '│';
/** Round dot node glyph (`•`, U+2022, width 1 in both Consolas and Cascadia Mono and in `displayWidth`). */
export const SCROLLER_NODE_GLYPH = '•';

/** Resting track colour: faint/light grey. */
export function restingTrackColor(): string {
  return palette.borderMuted;
}

/** Resting viewport segment colour: grey-blue tinted toward accent (clearly visible against track, quieter than hover accent). */
export function restingThumbColor(): string {
  return mixHex(palette.accent, palette.muted, 0.4);
}

/** Resting round node colour (muted grey on track; tinted grey-blue inside the viewport segment). */
export function restingNodeColor(inThumb: boolean): string {
  return inThumb ? restingThumbColor() : palette.muted;
}

const graphemes = new Intl.Segmenter('zh', {granularity: 'grapheme'});

const clampInt = (value: number, min: number, max: number): number =>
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
  readonly totalRows: number;
  readonly rounds: readonly ScrollerRound[];
}

export interface ScrollerThumb {
  readonly top: number;
  readonly bottom: number;
  readonly size: number;
}

/** One rendered station dot (either a single round or a merged stretch of consecutive rounds). */
export interface ScrollerNode {
  readonly y: number;
  /** Representative round for this node (the exact round inside a lens or unmerged layout). */
  readonly round: ScrollerRound;
  /** Inclusive start round index covered by this dot (`0..rounds.length-1`). */
  readonly startIndex: number;
  /** Inclusive end round index covered by this dot (`0..rounds.length-1`). */
  readonly endIndex: number;
  /** Number of rounds represented by this dot (`endIndex - startIndex + 1`). */
  readonly mergedCount: number;
}

/** Resting node layout with density enforcement (no two dots on adjacent rows) and O(1) round->row lookup. */
export interface ScrollerRestingLayout {
  readonly nodes: ReadonlyMap<number, ScrollerNode>;
  /** True when at least two rounds merged (or collided/touched) to satisfy the at-least-one-`│` rule. */
  readonly merged: boolean;
  /** Maps every round index `0..rounds.length-1` to its resting screen row `y`. */
  readonly roundToRow: readonly number[];
}

/** Active dense-session hover magnifier state. */
export interface ScrollerLens {
  /** First screen row of the 1-round-per-row lens (`0..height-lensSize`). */
  readonly lensTop: number;
  /** Height of the lens window in rows (`min(SCROLLER_LENS_ROWS, height, roundCount)`). */
  readonly lensSize: number;
  /** Round index displayed at screen row `lensTop` (`0..roundCount-lensSize`). */
  readonly lensFirstRound: number;
  /** Pointer row `0..height-1` currently focused in the lens. */
  readonly focusY: number;
  /** Round index currently focused under the pointer (`lensFirstRound + (focusY - lensTop)`). */
  readonly focusRound: number;
  readonly height: number;
  readonly roundCount: number;
}

/** Live hover + magnifier ref state shared between `mouse-router`, `use-reading`, and `app`. */
export interface ScrollerHoverState {
  readonly hovered: boolean;
  readonly y: number | null;
  readonly lens?: ScrollerLens | undefined;
  readonly prevLens?: ScrollerLens | undefined;
  readonly lastLens?: ScrollerLens | undefined;
}

export interface ScrollerHit {
  readonly y: number;
  readonly onThumb: boolean;
  readonly thumbOffset: number;
  readonly round?: ScrollerRound | undefined;
}

export interface ScrollerPaintInput {
  readonly index: ScrollerIndex;
  readonly start: number;
  /** Vertical extent of the scroller track in rows (`0..height-1`). */
  readonly height: number;
  /** Timeline viewport height in rows for scroll/thumb proportionality (defaults to `height`). */
  readonly viewportHeight?: number | undefined;
  /** Width of the scroller reservation (2 in narrow mode, 4 in normal mode: 1 blank gap + 1 or 3 scroller cols). */
  readonly width: number;
  /** X coordinate of the scroller column on screen (equals timeline content width). */
  readonly scrollerX: number;
  /** Hover fade level 0..1 (0 = resting 1-col line, 1 = expanded hover/lens state). */
  readonly level: number;
  /** Row currently under the pointer (0..height-1) while hovered, else null. */
  readonly hoverY: number | null;
  /** Active magnifier lens while hovered over a dense session (if omitted when dense & hovered, derived from `hoverY`). */
  readonly lens?: ScrollerLens | undefined;
  /** Previous lens layout used to animate smooth ~150 ms sliding when the lens shifts. */
  readonly prevLens?: ScrollerLens | undefined;
  /** Last open lens retained during hover exit so nodes glide smoothly back to resting rows as `level` fades 1 -> 0. */
  readonly lastLens?: ScrollerLens | undefined;
  /** Slide animation progress 0..1 between `prevLens` and `lens` (defaults to 1). */
  readonly slideLevel?: number | undefined;
  /** Reference epoch time (ms) for deciding whether to show date in `formatFinishTime`. */
  readonly now?: number | undefined;
}

export interface ScrollerPaintResult {
  readonly lines: readonly (readonly SideSegment[])[];
  readonly overlay?: ScrollerOverlay | undefined;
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
  const size = Math.max(1, Math.min(height, Math.round((vp / totalRows) * height)));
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
  let active = 0;
  for (let i = 0; i < rounds.length; i++) {
    if (rounds[i]!.startRow <= viewStart + 1) active = i;
    else break;
  }
  return active;
}

const restingLayoutCache = new WeakMap<ScrollerIndex, Map<string, ScrollerRestingLayout>>();

/**
 * Compute resting dot stations enforcing the density rule: any two dots keep at least one `│` row between them.
 * - When every round already maps to a row with gap >= 2 from its neighbors, nothing merges (`merged = false`)
 *   and every round keeps its exact proportional `rowToTrackY` row.
 * - When rounds collide or sit on adjacent rows, stretches that map within 1 row merge into a single dot placed
 *   at the stretch's proportional position (clamped to keep >= 1 `│` between adjacent dots).
 */
export function restingLayout(index: ScrollerIndex, height: number, currentRound = -1): ScrollerRestingLayout {
  const {rounds, totalRows} = index;
  if (height <= 0 || totalRows <= 0 || rounds.length === 0) {
    return {nodes: new Map(), merged: false, roundToRow: []};
  }
  const cacheKey = `${height}:${currentRound}`;
  let byKey = restingLayoutCache.get(index);
  const hit = byKey?.get(cacheKey);
  if (hit) return hit;

  const n = rounds.length;
  const rawYs = new Array<number>(n);
  let hasCollisionOrAdjacent = false;
  for (let i = 0; i < n; i++) {
    const ry = rowToTrackY(rounds[i]!.startRow, totalRows, height);
    rawYs[i] = ry;
    if (i > 0 && ry - rawYs[i - 1]! < 2) hasCollisionOrAdjacent = true;
  }

  const nodes = new Map<number, ScrollerNode>();
  const roundToRow = new Array<number>(n);

  if (!hasCollisionOrAdjacent) {
    for (let i = 0; i < n; i++) {
      const y = rawYs[i]!;
      const round = rounds[i]!;
      nodes.set(y, {y, round, startIndex: i, endIndex: i, mergedCount: 1});
      roundToRow[i] = y;
    }
    const result: ScrollerRestingLayout = {nodes, merged: false, roundToRow};
    if (!byKey) {byKey = new Map(); restingLayoutCache.set(index, byKey);}
    if (byKey.size >= 16) byKey.clear();
    byKey.set(cacheKey, result);
    return result;
  }

  // Group rounds into stretches whose raw rows fall within < 2 rows of the stretch's starting row.
  // Because each next stretch starts at rawY >= prevAnchor + 2, every emitted dot is guaranteed >= 2 rows apart.
  interface Stretch {
    startIndex: number;
    endIndex: number;
    anchorY: number;
    rawSum: number;
  }
  const stretches: Stretch[] = [];
  for (let i = 0; i < n; i++) {
    const ry = rawYs[i]!;
    const last = stretches[stretches.length - 1];
    if (!last || ry - last.anchorY >= 2) {
      stretches.push({startIndex: i, endIndex: i, anchorY: ry, rawSum: ry});
    } else {
      last.endIndex = i;
      last.rawSum += ry;
    }
  }

  let prevY = -2;
  for (let g = 0; g < stretches.length; g++) {
    const s = stretches[g]!;
    const count = s.endIndex - s.startIndex + 1;
    const meanY = Math.round(s.rawSum / count);
    const minY = Math.max(0, prevY + 2);
    const nextAnchor = g + 1 < stretches.length ? stretches[g + 1]!.anchorY : height + 1;
    const maxY = Math.min(height - 1, nextAnchor - 2);
    const y = clampInt(meanY, minY, Math.max(minY, maxY));
    prevY = y;
    const repIdx = currentRound >= s.startIndex && currentRound <= s.endIndex
      ? currentRound
      : Math.floor((s.startIndex + s.endIndex) / 2);
    nodes.set(y, {
      y,
      round: rounds[repIdx]!,
      startIndex: s.startIndex,
      endIndex: s.endIndex,
      mergedCount: count,
    });
    for (let i = s.startIndex; i <= s.endIndex; i++) roundToRow[i] = y;
  }

  const result: ScrollerRestingLayout = {nodes, merged: true, roundToRow};
  if (!byKey) {byKey = new Map(); restingLayoutCache.set(index, byKey);}
  if (byKey.size >= 16) byKey.clear();
  byKey.set(cacheKey, result);
  return result;
}

/**
 * Map resting rounds onto track rows `y` (respecting the density rule: at least one `│` between any two dots).
 * When every round already fits with a gap, every round maps to its exact `rowToTrackY` row.
 */
export function nodesByRow(index: ScrollerIndex, height: number, currentRound: number): Map<number, ScrollerRound> {
  const layout = restingLayout(index, height, currentRound);
  const map = new Map<number, ScrollerRound>();
  for (const [y, node] of layout.nodes) map.set(y, node.round);
  return map;
}

/** True when `index` requires resting dot merging at `height` (and therefore opens the hover magnifier lens). */
export function scrollerNeedsLens(index: ScrollerIndex, height: number): boolean {
  return restingLayout(index, height, -1).merged;
}

/** Open a fresh fisheye magnifier lens centered around `hoverY` for a dense session (undefined when no merging occurs). */
export function openScrollerLens(index: ScrollerIndex, height: number, hoverY: number): ScrollerLens | undefined {
  const n = index.rounds.length;
  if (height <= 0 || n <= 0 || !restingLayout(index, height, -1).merged) return undefined;
  const lensSize = Math.min(SCROLLER_LENS_ROWS, height, n);
  const y = clampInt(hoverY, 0, height - 1);
  const targetRound = height <= 1 || n <= 1 ? 0 : Math.round((y / (height - 1)) * (n - 1));
  const half = Math.floor(lensSize / 2);
  const lensTop = clampInt(y - half, 0, height - lensSize);
  const lensFirstRound = clampInt(targetRound - (y - lensTop), 0, n - lensSize);
  const focusRound = clampInt(lensFirstRound + (y - lensTop), 0, n - 1);
  return {lensTop, lensSize, lensFirstRound, focusY: y, focusRound, height, roundCount: n};
}

/**
 * Advance the magnifier lens as the pointer moves to `hoverY`:
 * - Inside the lens (`lensTop <= y <= lensTop + lensSize - 1`, including both edge rows), the lens stays put
 *   and focus steps strictly 1 round per row.
 * - Going PAST a lens edge (`y >= lensTop + lensSize` or `y < lensTop`) slides the lens 1 row per step and
 *   advances focus by `max(1, proportional)` rounds per row (distributing remaining rounds over remaining rows
 *   so the bottom row always reaches the last round and the top row always reaches the first round, monotonically).
 * - Steps 1 row at a time from `prev.focusY` to `hoverY` so coalesced mouse jumps stay path-consistent.
 */
export function stepScrollerLens(
  prev: ScrollerLens | undefined,
  index: ScrollerIndex,
  height: number,
  hoverY: number,
): ScrollerLens | undefined {
  const n = index.rounds.length;
  if (height <= 0 || n <= 0 || !restingLayout(index, height, -1).merged) return undefined;
  if (!prev || prev.height !== height || prev.roundCount !== n) {
    return openScrollerLens(index, height, hoverY);
  }
  const targetY = clampInt(hoverY, 0, height - 1);
  if (targetY === prev.focusY) return prev;

  let lensTop = prev.lensTop;
  const lensSize = prev.lensSize;
  let lensFirstRound = prev.lensFirstRound;
  let focusY = prev.focusY;
  let focusRound = prev.focusRound;
  const dir = targetY > focusY ? 1 : -1;

  while (focusY !== targetY) {
    const nextY = focusY + dir;
    if (dir === 1) {
      if (nextY <= lensTop + lensSize - 1) {
        // Still inside the lens (including its bottom row): lens stays still, focus advances +1 round.
        focusY = nextY;
        focusRound = clampInt(lensFirstRound + (focusY - lensTop), 0, n - 1);
      } else {
        // Past the bottom edge: slide lens 1 row down and distribute remaining rounds over remaining rows
        // (dynamic remaining ratio accumulates rounding remainders cleanly so bottom row hits n - 1 monotonically).
        const remRows = Math.max(1, (height - 1) - focusY);
        const remRounds = Math.max(0, (n - 1) - focusRound);
        const step = remRounds === 0 ? 0 : Math.max(1, Math.min(remRounds, Math.round(remRounds / remRows)));
        const nextFocus = Math.min(n - 1, focusRound + step);
        lensTop = clampInt(nextY - (lensSize - 1), 0, height - lensSize);
        lensFirstRound = clampInt(nextFocus - (nextY - lensTop), 0, n - lensSize);
        focusY = nextY;
        focusRound = clampInt(lensFirstRound + (focusY - lensTop), 0, n - 1);
      }
    } else {
      if (nextY >= lensTop) {
        // Still inside the lens (including its top row): lens stays still, focus steps -1 round.
        focusY = nextY;
        focusRound = clampInt(lensFirstRound + (focusY - lensTop), 0, n - 1);
      } else {
        // Past the top edge: slide lens 1 row up and distribute remaining rounds over remaining rows
        // so row 0 always reaches round 0 monotonically.
        const remRows = Math.max(1, focusY);
        const remRounds = Math.max(0, focusRound);
        const step = remRounds === 0 ? 0 : Math.max(1, Math.min(remRounds, Math.round(remRounds / remRows)));
        const nextFocus = Math.max(0, focusRound - step);
        lensTop = clampInt(nextY, 0, height - lensSize);
        lensFirstRound = clampInt(nextFocus - (nextY - lensTop), 0, n - lensSize);
        focusY = nextY;
        focusRound = clampInt(lensFirstRound + (focusY - lensTop), 0, n - 1);
      }
    }
  }

  return {lensTop, lensSize, lensFirstRound, focusY, focusRound, height, roundCount: n};
}

/**
 * Step the magnifier focus by strictly 1 round per mouse-wheel notch (`delta`: -1 up, +1 down), sliding the lens
 * under the pointer as needed so every round `0..N-1` is reachable one by one even in very long sessions.
 * Returns `undefined` when rounds are not merged (caller keeps normal timeline wheel scrolling).
 */
export function wheelScrollerLens(
  prev: ScrollerLens | undefined,
  index: ScrollerIndex,
  height: number,
  hoverY: number,
  delta: -1 | 1,
): ScrollerLens | undefined {
  const n = index.rounds.length;
  if (height <= 0 || n <= 0 || !restingLayout(index, height, -1).merged) return undefined;
  const base = prev && prev.height === height && prev.roundCount === n
    ? prev
    : openScrollerLens(index, height, hoverY);
  if (!base) return undefined;
  const nextFocus = clampInt(base.focusRound + delta, 0, n - 1);
  if (nextFocus === base.focusRound) return base;

  const {lensSize} = base;
  const maxFirst = Math.max(0, n - lensSize);
  const desiredFirst = nextFocus - (base.focusY - base.lensTop);
  if (desiredFirst >= 0 && desiredFirst <= maxFirst) {
    return {
      ...base,
      lensFirstRound: desiredFirst,
      focusRound: nextFocus,
    };
  }
  const lensFirstRound = clampInt(desiredFirst, 0, maxFirst);
  const offset = nextFocus - lensFirstRound;
  const lensTop = clampInt(base.focusY - offset, 0, height - lensSize);
  const focusY = clampInt(lensTop + offset, 0, height - 1);
  return {
    lensTop,
    lensSize,
    lensFirstRound,
    focusY,
    focusRound: nextFocus,
    height,
    roundCount: n,
  };
}

/** Pack a compressed outside-lens slice of rounds `[fromIdx..toIdx]` into rows `[rangeStart..rangeEnd]` with >= 1 `│` between dots. */
function packCompressedBand(
  rounds: readonly ScrollerRound[],
  fromIdx: number,
  toIdx: number,
  rangeStart: number,
  rangeEnd: number,
  alignBottom: boolean,
  currentRound: number,
  out: Map<number, ScrollerNode>,
): void {
  const count = toIdx - fromIdx + 1;
  const span = rangeEnd - rangeStart + 1;
  if (count <= 0 || span <= 0) return;

  const maxDots = Math.ceil(span / 2);
  const dotCount = Math.min(count, maxDots);
  for (let d = 0; d < dotCount; d++) {
    const startOffset = Math.floor((d * count) / dotCount);
    const endOffset = Math.max(startOffset, Math.floor(((d + 1) * count) / dotCount) - 1);
    const startIndex = fromIdx + startOffset;
    const endIndex = fromIdx + endOffset;
    let y: number;
    if (dotCount === 1) {
      y = alignBottom ? rangeEnd : rangeStart;
    } else if (alignBottom) {
      // Place from bottom up (`rangeEnd`, `rangeEnd - 2`, ...) so the bottom-most dot anchors at `height - 1`.
      const fromEnd = dotCount - 1 - d;
      const stride = Math.max(2, Math.floor((span - 1) / (dotCount - 1)));
      y = Math.max(rangeStart, rangeEnd - fromEnd * stride);
    } else {
      const stride = Math.max(2, Math.floor((span - 1) / (dotCount - 1)));
      y = Math.min(rangeEnd, rangeStart + d * stride);
    }
    const repIdx = currentRound >= startIndex && currentRound <= endIndex
      ? currentRound
      : Math.floor((startIndex + endIndex) / 2);
    out.set(y, {
      y,
      round: rounds[repIdx]!,
      startIndex,
      endIndex,
      mergedCount: endIndex - startIndex + 1,
    });
  }
}

/**
 * Build the complete dense-session hover layout for `lens`:
 * - Inside `[lensTop .. lensTop + lensSize - 1]`: 1 consecutive round per row (`mergedCount = 1`, no `│` between them).
 * - Outside the lens: compressed merged dots keeping at least one `│` between adjacent dots (and a `│` gap next to the lens whenever >= 2 rows exist outside it).
 */
export function lensLayout(index: ScrollerIndex, lens: ScrollerLens, currentRound = -1): Map<number, ScrollerNode> {
  const out = new Map<number, ScrollerNode>();
  const {rounds} = index;
  if (!rounds.length || lens.height <= 0 || lens.lensSize <= 0) return out;

  const lensBottom = lens.lensTop + lens.lensSize - 1;
  const lensLastRound = Math.min(rounds.length - 1, lens.lensFirstRound + lens.lensSize - 1);

  // Above the lens: leave row `lensTop - 1` as `│` when >= 2 rows exist above the lens.
  if (lens.lensTop > 0 && lens.lensFirstRound > 0) {
    const aboveEnd = lens.lensTop >= 2 ? lens.lensTop - 2 : 0;
    packCompressedBand(rounds, 0, lens.lensFirstRound - 1, 0, aboveEnd, false, currentRound, out);
  }

  // Inside the lens: strictly 1 round per row.
  for (let k = 0; k < lens.lensSize; k++) {
    const idx = lens.lensFirstRound + k;
    if (idx >= rounds.length) break;
    const y = lens.lensTop + k;
    out.set(y, {y, round: rounds[idx]!, startIndex: idx, endIndex: idx, mergedCount: 1});
  }

  // Below the lens: leave row `lensBottom + 1` as `│` when >= 2 rows exist below the lens.
  const belowRows = lens.height - 1 - lensBottom;
  if (belowRows > 0 && lensLastRound < rounds.length - 1) {
    const belowStart = belowRows >= 2 ? lensBottom + 2 : lens.height - 1;
    packCompressedBand(rounds, lensLastRound + 1, rounds.length - 1, belowStart, lens.height - 1, true, currentRound, out);
  }

  return out;
}

/** Map a round index `0..rounds.length-1` to its screen row in `lens` coordinates (O(1) for animation interpolation). */
function roundRowInLens(roundIndex: number, lens: ScrollerLens, roundCount: number): number {
  const lensBottom = lens.lensTop + lens.lensSize - 1;
  const lensLastRound = Math.min(roundCount - 1, lens.lensFirstRound + lens.lensSize - 1);
  if (roundIndex >= lens.lensFirstRound && roundIndex <= lensLastRound) {
    return lens.lensTop + (roundIndex - lens.lensFirstRound);
  }
  if (roundIndex < lens.lensFirstRound) {
    if (lens.lensTop <= 1 || lens.lensFirstRound <= 1) return 0;
    const aboveEnd = lens.lensTop - 2;
    return Math.round((roundIndex / (lens.lensFirstRound - 1)) * aboveEnd);
  }
  const belowRows = lens.height - 1 - lensBottom;
  if (belowRows <= 1 || roundCount - 1 <= lensLastRound + 1) return lens.height - 1;
  const belowStart = lensBottom + 2;
  const denom = Math.max(1, (roundCount - 1) - (lensLastRound + 1));
  return belowStart + Math.round(((roundIndex - (lensLastRound + 1)) / denom) * ((lens.height - 1) - belowStart));
}

/** Map a timeline row index into lens screen coordinates (`0..lens.height-1`). */
function timelineRowToLensY(index: ScrollerIndex, row: number, lens: ScrollerLens): number {
  const {rounds, totalRows} = index;
  if (!rounds.length || lens.height <= 1 || totalRows <= 1) return 0;
  const clamped = clampInt(row, 0, totalRows - 1);
  const lensBottom = lens.lensTop + lens.lensSize - 1;
  const lensLastRound = Math.min(rounds.length - 1, lens.lensFirstRound + lens.lensSize - 1);
  const lensStartRow = rounds[lens.lensFirstRound]!.startRow;
  const lensEndRow = rounds[lensLastRound]!.endRow;

  if (clamped >= lensStartRow && clamped <= lensEndRow) {
    for (let k = 0; k < lens.lensSize; k++) {
      const idx = lens.lensFirstRound + k;
      if (idx > lensLastRound) break;
      if (clamped <= rounds[idx]!.endRow) return lens.lensTop + k;
    }
    return lensBottom;
  }
  if (clamped < lensStartRow) {
    if (lens.lensTop <= 0 || lensStartRow <= 0) return 0;
    return Math.round((clamped / lensStartRow) * (lens.lensTop - 1));
  }
  if (lensBottom >= lens.height - 1 || totalRows - 1 <= lensEndRow) return lens.height - 1;
  return lensBottom + 1 + Math.round(((clamped - lensEndRow) / Math.max(1, totalRows - 1 - lensEndRow)) * (lens.height - 1 - (lensBottom + 1)));
}

/** Recompute the viewport segment `[top, bottom]` in lens coordinates so it marks the rounds currently on screen. */
export function lensThumbRange(
  index: ScrollerIndex,
  start: number,
  height: number,
  viewportHeight: number,
  lens: ScrollerLens,
): ScrollerThumb {
  if (height <= 0 || index.totalRows <= 0) return {top: 0, bottom: 0, size: 0};
  const vp = Math.max(1, viewportHeight);
  if (index.totalRows <= vp) return {top: 0, bottom: height - 1, size: height};
  const top = clampInt(timelineRowToLensY(index, start, lens), 0, height - 1);
  const bottomRow = Math.min(index.totalRows - 1, start + vp - 1);
  const bottom = clampInt(Math.max(top, timelineRowToLensY(index, bottomRow, lens)), 0, height - 1);
  return {top, bottom, size: bottom - top + 1};
}

/** Hit-test one row `y` on the scroller track (works identically for click, drag, and hover preview, with optional active lens). */
export function scrollerHitAt(
  index: ScrollerIndex,
  viewStart: number,
  height: number,
  y: number,
  viewportHeight = height,
  lens?: ScrollerLens,
): ScrollerHit {
  const activeLens = lens && lens.height === height && lens.roundCount === index.rounds.length ? lens : undefined;
  const thumb = activeLens
    ? lensThumbRange(index, viewStart, height, viewportHeight, activeLens)
    : thumbRange(viewStart, index.totalRows, height, viewportHeight);
  const onThumb = y >= thumb.top && y <= thumb.bottom;
  const thumbOffset = onThumb ? y - thumb.top : 0;
  const current = currentRoundIndex(index, viewStart, viewportHeight);
  const round = activeLens
    ? lensLayout(index, activeLens, current).get(y)?.round
    : restingLayout(index, height, current).nodes.get(y)?.round;
  return {
    y,
    onThumb,
    thumbOffset,
    ...(round ? {round} : {}),
  };
}

const CJK_OR_FULLWIDTH = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

/** Join single hard line breaks within a paragraph (no stray space between CJK/fullwidth characters). */
function joinParagraphLines(rawParagraph: string): string {
  const parts = rawParagraph.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let joined = '';
  for (const part of parts) {
    if (!joined) {joined = part; continue;}
    const lastChar = [...joined].at(-1) ?? '';
    const firstChar = [...part][0] ?? '';
    const needSpace = !(CJK_OR_FULLWIDTH.test(lastChar) || CJK_OR_FULLWIDTH.test(firstChar));
    joined += (needSpace ? ' ' : '') + part;
  }
  return joined.replace(/[ \t]+/g, ' ').trim();
}

/** Split a paragraph into CJK-aware wrap tokens (ASCII word runs stay atomic; CJK/wide graphemes break cleanly at display width). */
function wrapTokens(paragraph: string): string[] {
  const tokens: string[] = [];
  let run = '';
  const flush = () => {if (run) {tokens.push(run); run = '';}};
  for (const {segment} of graphemes.segment(paragraph)) {
    if (segment === ' ' || segment === '\t') {
      flush();
      if (tokens.length > 0 && tokens[tokens.length - 1] !== ' ') tokens.push(' ');
    } else if (CJK_OR_FULLWIDTH.test(segment) || stringWidth(segment) > 1) {
      flush();
      tokens.push(segment);
    } else {
      run += segment;
    }
  }
  flush();
  return tokens;
}

/**
 * Reflow multi-line text into paragraphs (joining single source line breaks, preserving blank-line paragraph breaks),
 * wrap by display width with CJK awareness, and clip to at most `maxLines` lines with an ellipsis when truncated.
 */
export function reflowSynopsis(text: string, maxWidth: number, maxLines: number): string[] {
  if (maxWidth <= 0 || maxLines <= 0) return [];
  const paragraphs = safeText(text)
    .split(/\r?\n[ \t]*\r?\n+/)
    .map(joinParagraphLines)
    .filter(Boolean);
  if (!paragraphs.length) return [];

  const lines: string[] = [];
  let truncated = false;

  for (let p = 0; p < paragraphs.length; p++) {
    if (lines.length >= maxLines) {truncated = true; break;}
    const tokens = wrapTokens(paragraphs[p]!);
    let line = '';
    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t]!;
      if (tok === ' ' && !line) continue;
      const candidate = line + tok;
      if (stringWidth(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (tok === ' ') {
        if (lines.length + 1 >= maxLines) {
          truncated = t + 1 < tokens.length || p + 1 < paragraphs.length;
          break;
        }
        lines.push(line.trimEnd());
        line = '';
        continue;
      }
      if (line) {
        if (lines.length + 1 >= maxLines) {
          truncated = true;
          const rest = tokens.slice(t).join('');
          line = clipLine((line + rest).trimEnd(), maxWidth);
          break;
        }
        lines.push(line.trimEnd());
        line = '';
      }
      if (stringWidth(tok) > maxWidth) {
        if (lines.length + 1 >= maxLines) {
          truncated = true;
          line = clipLine(tokens.slice(t).join(''), maxWidth);
          break;
        }
        let chunk = '';
        let remainder = '';
        let cutting = false;
        for (const {segment} of graphemes.segment(tok)) {
          if (!cutting && stringWidth(chunk + segment) <= maxWidth) chunk += segment;
          else {cutting = true; remainder += segment;}
        }
        lines.push(chunk || clipLine(tok, maxWidth));
        if (remainder) {
          tokens[t] = remainder;
          t--;
        }
      } else {
        line = tok;
      }
    }
    if (line.trimEnd()) lines.push(line.trimEnd());
    if (truncated) break;
  }

  if (truncated && lines.length > 0 && !lines[lines.length - 1]!.endsWith('…')) {
    lines[lines.length - 1] = clipLine(lines[lines.length - 1]!, Math.max(1, maxWidth - 1)).trimEnd() + '…';
  }
  return lines.slice(0, maxLines);
}

/** Wrap `text` to at most `maxLines` lines of display width `maxWidth`, clipping the last line with `…`. */
export function clipLines(text: string, maxWidth: number, maxLines: number): string[] {
  return reflowSynopsis(text, maxWidth, maxLines);
}

/** Clip `text` to `width` display columns, appending `…` if truncated. */
function clipEllipsis(text: string, width: number): string {
  const clean = safeText(text).replace(/\s+/g, ' ').trim();
  if (width <= 0) return '';
  if (stringWidth(clean) <= width) return clean;
  if (width === 1) return '…';
  return clipLine(clean, width - 1).trimEnd() + '…';
}

/**
 * Format the muted footer line of a preview card: round work time and completion timestamp,
 * using the exact same values and format as the round footer (`3m 12s · 14:32`, date only when not today).
 */
export function roundMetaLine(round: ScrollerRound, now = Date.now()): string {
  if (round.finishedAt && round.finishedAt > 0) {
    return `${formatElapsed(round.durationMs, 'spaced')} · ${formatFinishTime(round.finishedAt, now)}`;
  }
  if (round.durationMs > 0) return formatElapsed(round.durationMs, 'spaced');
  return '';
}

/** Build the floating preview card rendered in the overlay plane to the left of the scroller. */
export function buildPreviewCard(
  round: ScrollerRound,
  opts: {readonly scrollerX: number; readonly hoverY: number; readonly height: number; readonly now?: number | undefined},
): ScrollerOverlay | undefined {
  const {scrollerX, hoverY, height, now = Date.now()} = opts;
  if (height < 4 || scrollerX < 20) return undefined;
  const maxCardWidth = Math.min(48, scrollerX - 2);
  if (maxCardWidth < 18) return undefined;
  const innerWidth = maxCardWidth - 4; // `│ ` + inner + ` │`

  // 1. User's prompt: strictly ONE line, clipped with an ellipsis.
  const promptLine = clipEllipsis(round.prompt || '(No prompt)', innerWidth);
  // 3. Muted line: work time and timestamp matching the round footer.
  const metaText = roundMetaLine(round, now);
  // 2. Model's round synopsis (preceded by a thin muted rule when present): reflowed to card width, CJK-aware, up to 4 lines.
  const maxSynopsisBudget = Math.max(0, Math.min(4, height - 4 - (metaText ? 1 : 0)));
  const synopsisLines = round.synopsis?.trim() && maxSynopsisBudget > 0
    ? reflowSynopsis(round.synopsis, innerWidth, maxSynopsisBudget)
    : [];

  // Size card tightly to its content (minimum 22 cols, capped at `maxCardWidth`).
  const titleTag = ` Round ${round.index + 1} `;
  const widest = Math.max(
    stringWidth(titleTag) + 2,
    stringWidth(promptLine),
    ...synopsisLines.map(line => stringWidth(line)),
    metaText ? stringWidth(metaText) : 0,
  );
  const cardWidth = Math.min(maxCardWidth, Math.max(22, widest + 4));
  const contentWidth = cardWidth - 4;
  // Re-reflow synopsis at final `contentWidth` if tighter than `innerWidth` so lines fill cleanly without extra raggedness.
  const fittedSynopsis = synopsisLines.length > 0 && contentWidth < innerWidth
    ? reflowSynopsis(round.synopsis!, contentWidth, maxSynopsisBudget)
    : synopsisLines;
  // No surface fill: card cells carry the page/timeline background (`canvasBg()`), never `palette.surface`,
  // while still writing explicit spaces across the whole card rectangle so timeline text underneath never shows through.
  const bg = canvasBg();
  const bgOpt = bg ? {bg} : {};
  const borderColor = palette.borderMuted;
  const titleColor = palette.accent;

  const padRow = (segs: readonly SideSegment[]): SideSegment[] => {
    const used = segs.reduce((sum, s) => sum + stringWidth(s.text), 0);
    const pad = Math.max(0, contentWidth - used);
    return [
      {text: '│ ', color: borderColor, ...bgOpt},
      ...segs.map(s => ({...bgOpt, ...s})),
      ...(pad > 0 ? [{text: ' '.repeat(pad), ...bgOpt}] : []),
      {text: ' │', color: borderColor, ...bgOpt},
    ];
  };

  const titleDashes = Math.max(0, cardWidth - 3 - stringWidth(titleTag));
  const lines: SideSegment[][] = [
    [
      {text: '╭─', color: borderColor, ...bgOpt},
      {text: titleTag, color: titleColor, ...bgOpt, bold: true},
      {text: '─'.repeat(titleDashes) + '╮', color: borderColor, ...bgOpt},
    ],
    padRow([{text: clipEllipsis(promptLine, contentWidth), color: palette.fg, ...bgOpt, bold: true}]),
  ];
  if (fittedSynopsis.length > 0) {
    lines.push(padRow([{text: '─'.repeat(contentWidth), color: palette.muted, ...bgOpt}]));
    for (const sl of fittedSynopsis) {
      lines.push(padRow([{text: clipEllipsis(sl, contentWidth), color: palette.fg, ...bgOpt}]));
    }
  }
  if (metaText) {
    lines.push(padRow([{text: clipEllipsis(metaText, contentWidth), color: palette.muted, ...bgOpt}]));
  }
  lines.push([{text: '╰' + '─'.repeat(Math.max(0, cardWidth - 2)) + '╯', color: borderColor, ...bgOpt}]);

  if (lines.length > height) return undefined;

  const x = Math.max(2, scrollerX - cardWidth);
  const y = Math.max(0, Math.min(height - lines.length, hoverY - Math.floor(lines.length / 2)));
  return {x, y, width: cardWidth, lines};
}

/** Resolve the active preview card and target round for a hovered scroller row (shared by paint and card hit-testing). */
export function scrollerPreviewAt(opts: {
  readonly index: ScrollerIndex;
  readonly start: number;
  readonly height: number;
  readonly viewportHeight?: number | undefined;
  readonly scrollerX: number;
  readonly hoverY: number | null;
  readonly lens?: ScrollerLens | undefined;
  readonly now?: number | undefined;
}): {readonly round: ScrollerRound; readonly overlay: ScrollerOverlay} | undefined {
  const {index, start, height, viewportHeight = height, scrollerX, hoverY, lens, now} = opts;
  if (hoverY === null || hoverY < 0 || hoverY >= height) return undefined;
  const resolvedLens = lens && lens.height === height && lens.roundCount === index.rounds.length
    ? lens
    : openScrollerLens(index, height, hoverY);
  const hit = scrollerHitAt(index, start, height, hoverY, viewportHeight, resolvedLens);
  if (!hit.round) return undefined;
  const overlay = buildPreviewCard(hit.round, {scrollerX, hoverY, height, now});
  return overlay ? {round: hit.round, overlay} : undefined;
}

/** Interpolate node row positions smoothly during open/close (`level < 1`) or slide (`slideLevel < 1`) animations. */
function morphNodes(
  targetNodes: ReadonlyMap<number, ScrollerNode>,
  height: number,
  sourceRowOf: (node: ScrollerNode) => number,
  t: number,
  pinY: number | null,
): Map<number, ScrollerNode> {
  if (t >= 1) return new Map(targetNodes);
  const morphed = new Map<number, ScrollerNode>();
  if (pinY !== null) {
    const pinned = targetNodes.get(pinY);
    if (pinned) morphed.set(pinY, pinned);
  }
  for (const node of targetNodes.values()) {
    if (pinY !== null && node.y === pinY) continue;
    const fromY = sourceRowOf(node);
    const y = clampInt(Math.round(fromY + (node.y - fromY) * t), 0, height - 1);
    if (!morphed.has(y)) morphed.set(y, {...node, y});
  }
  return morphed;
}

/** Paint the scroller columns (1 blank gap + 1 col narrow, or 1 blank gap + 3 cols normal) and optional hover preview card. */
export function paintScroller(input: ScrollerPaintInput): ScrollerPaintResult {
  const {
    index, start, height, viewportHeight = height, width, scrollerX, level, hoverY,
    lens: inputLens, prevLens: inputPrevLens, lastLens: inputLastLens, slideLevel = 1, now,
  } = input;
  if (height <= 0 || width <= 0) return {lines: []};

  const canExpand = width >= SCROLLER_RESERVE;
  const clampedLevel = canExpand ? Math.max(0, Math.min(1, level)) : (hoverY !== null && hoverY >= 0 && hoverY < height ? 1 : 0);
  const clampedSlide = Math.max(0, Math.min(1, slideLevel));
  const isHovered = hoverY !== null && hoverY >= 0 && hoverY < height;
  const showHover = isHovered || clampedLevel > 0;
  const restThumb = thumbRange(start, index.totalRows, height, viewportHeight);
  const current = currentRoundIndex(index, start, viewportHeight);
  const resting = restingLayout(index, height, current);

  // Dense-session magnifier: ONLY activates when rounds were merged at rest.
  const validLens = (l: ScrollerLens | undefined): ScrollerLens | undefined =>
    l && l.height === height && l.roundCount === index.rounds.length ? l : undefined;
  const activeLens = resting.merged && isHovered
    ? (validLens(inputLens) ?? openScrollerLens(index, height, hoverY!))
    : undefined;
  const closingLens = !activeLens && resting.merged && clampedLevel > 0 ? validLens(inputLastLens) : undefined;
  const morphLens = activeLens ?? closingLens;

  let nodes: ReadonlyMap<number, ScrollerNode> = resting.nodes;
  let thumb: ScrollerThumb = restThumb;

  if (morphLens && clampedLevel > 0) {
    const targetNodes = lensLayout(index, morphLens, current);
    const targetThumb = lensThumbRange(index, start, height, viewportHeight, morphLens);
    const prevValid = activeLens && clampedLevel >= 1 && clampedSlide < 1 ? validLens(inputPrevLens) : undefined;

    if (clampedLevel < 1) {
      nodes = morphNodes(
        targetNodes,
        height,
        node => resting.roundToRow[node.round.index] ?? node.y,
        clampedLevel,
        isHovered ? hoverY : null,
      );
      const top = clampInt(Math.round(restThumb.top + (targetThumb.top - restThumb.top) * clampedLevel), 0, height - 1);
      const bottom = clampInt(Math.max(top, Math.round(restThumb.bottom + (targetThumb.bottom - restThumb.bottom) * clampedLevel)), 0, height - 1);
      thumb = {top, bottom, size: bottom - top + 1};
    } else if (prevValid) {
      const prevThumb = lensThumbRange(index, start, height, viewportHeight, prevValid);
      nodes = morphNodes(
        targetNodes,
        height,
        node => roundRowInLens(node.round.index, prevValid, index.rounds.length),
        clampedSlide,
        isHovered ? hoverY : null,
      );
      const top = clampInt(Math.round(prevThumb.top + (targetThumb.top - prevThumb.top) * clampedSlide), 0, height - 1);
      const bottom = clampInt(Math.max(top, Math.round(prevThumb.bottom + (targetThumb.bottom - prevThumb.bottom) * clampedSlide)), 0, height - 1);
      thumb = {top, bottom, size: bottom - top + 1};
    } else {
      nodes = targetNodes;
      thumb = targetThumb;
    }
  }

  // Resting colours: light/faint grey track, darker grey-blue viewport segment (zero full accent, zero error, zero bold).
  const trackColor = restingTrackColor();
  const thumbColor = restingThumbColor();

  const lines: SideSegment[][] = new Array(height);
  for (let y = 0; y < height; y++) {
    const inThumb = y >= thumb.top && y <= thumb.bottom;
    const node = nodes.get(y);
    const isNodeHovered = Boolean(node && isHovered && hoverY === y);

    if (canExpand && clampedLevel > 0 && isNodeHovered) {
      // Hover state: ONLY the node under the mouse turns in place into a fixed 2-cell bright accent horizontal line;
      // every other node (inside and outside any magnifier lens) stays a plain `•`. Column 0 stays blank (`SCROLLER_GAP`).
      const targetColor = palette.accent;
      const fadedLeft = lerpColor(palette.bg, targetColor, clampedLevel);
      const len = Math.min(SCROLLER_NODE_LEN, Math.max(1, width - SCROLLER_GAP));
      const pad = Math.max(SCROLLER_GAP, width - len);
      const fullBar = '━'.repeat(len);
      const leftPart = fullBar.slice(0, Math.max(0, len - 1));
      const rightChar = fullBar.slice(-1);
      const segs: SideSegment[] = [{text: ' '.repeat(pad)}];
      if (leftPart) segs.push({text: leftPart, color: fadedLeft, bold: true});
      segs.push({text: rightChar, color: targetColor, bold: true});
      lines[y] = segs;
      continue;
    }

    // 1-column continuous line at col `width - 1` (cols `0..width-2` always blank — including the 1-col gap).
    let glyph: string;
    let color: string;
    let bold = false;
    if (node) {
      glyph = SCROLLER_NODE_GLYPH;
      color = isNodeHovered ? palette.accent : restingNodeColor(inThumb);
      bold = isNodeHovered;
    } else if (inThumb) {
      if (showHover) {
        // Hover state: viewport segment turns into heavy accent `┃` (fading smoothly during hover-fade transitions).
        glyph = '┃';
        const fade = canExpand ? clampedLevel : 1;
        color = fade >= 1 ? palette.accent : lerpColor(thumbColor, palette.accent, fade);
      } else {
        // Resting state: same continuous `│` glyph in darker grey-blue tinted toward accent.
        glyph = SCROLLER_TRACK_GLYPH;
        color = thumbColor;
      }
    } else {
      glyph = SCROLLER_TRACK_GLYPH;
      color = trackColor;
    }

    const prefix = width > 1 ? ' '.repeat(width - 1) : '';
    lines[y] = prefix
      ? [{text: prefix}, {text: glyph, color, ...(bold ? {bold: true} : {})}]
      : [{text: glyph, color, ...(bold ? {bold: true} : {})}];
  }

  const preview = scrollerPreviewAt({index, start, height, viewportHeight, scrollerX, hoverY, lens: activeLens, now});
  return {lines, ...(preview ? {overlay: preview.overlay} : {})};
}

/** Build a `PlaneScroller` object for `TerminalPlane.present()`. */
export function createPlaneScroller(opts: {
  readonly index: ScrollerIndex;
  readonly start: number;
  readonly height: number;
  readonly viewportHeight?: number | undefined;
  readonly scrollerX: number;
  readonly width: number;
  readonly hovered: boolean;
  readonly hoverY: number | null;
  readonly lens?: ScrollerLens | undefined;
  readonly prevLens?: ScrollerLens | undefined;
  readonly lastLens?: ScrollerLens | undefined;
}): PlaneScroller {
  const {index, start, height, viewportHeight = height, scrollerX, width, hovered, hoverY, lens, prevLens, lastLens} = opts;
  const lensKey = hovered && lens ? `${lens.lensTop}:${lens.lensFirstRound}` : undefined;
  const hoverKey = hovered ? `1:${hoverY ?? -1}:${lensKey ?? ''}` : '0';
  return {
    x: scrollerX,
    width,
    height,
    hovered: hovered && width >= SCROLLER_RESERVE,
    hoverKey,
    ...(lensKey ? {lensKey} : {}),
    paint: (level: number, effectiveHeight = height, slideLevel = 1) => paintScroller({
      index,
      start,
      height: effectiveHeight,
      viewportHeight,
      width,
      scrollerX,
      level,
      hoverY: hovered && hoverY !== null && hoverY < effectiveHeight ? hoverY : null,
      lens,
      prevLens,
      lastLens,
      slideLevel,
    }),
  };
}
