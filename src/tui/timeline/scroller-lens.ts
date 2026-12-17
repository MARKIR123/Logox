// Scroller node layout: resting density layout, dense-session magnifier lens state machine, lens thumb and hit-testing.
import {
  SCROLLER_LENS_ROWS, SCROLLER_MIN_THUMB_ROWS, clampInt, currentRoundIndex, rowToTrackY, thumbRange,
  type ScrollerIndex, type ScrollerRound, type ScrollerThumb,
} from './scroller-geometry.js';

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

/** Resting node layout with density enforcement (no two dots on adjacent rows). */
export interface ScrollerRestingLayout {
  readonly nodes: ReadonlyMap<number, ScrollerNode>;
  /** True when at least two rounds merged (or collided/touched) to satisfy the at-least-one-`│` rule. */
  readonly merged: boolean;
  /** Maps every round index `0..rounds.length-1` to its resting screen row `y`. */
  roundToRow(index: number): number | undefined;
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

const restingLayoutCache = new WeakMap<ScrollerIndex, Map<string, ScrollerRestingLayout>>();

/** Maximum number of resting round dots that fit in `height` rows with at least one `│` row between any two dots. */
export function maxRestingDots(height: number): number {
  return height <= 0 ? 0 : Math.floor((height + 1) / 2);
}

/**
 * Compute resting dot stations enforcing the density rule: any two dots keep at least one `│` row between them.
 * - When `rounds.length <= maxRestingDots(height)`, every round gets its own distinct dot (`merged = false`):
 *   if rounds already sit >= 2 rows apart they keep their exact proportional `rowToTrackY` row; otherwise
 *   colliding or adjacent rows spread minimally via bounded isotonic regression (PAVA) so no premature merging
 *   or Fisheye Lens activation occurs.
 * - Only when `rounds.length > maxRestingDots(height)` (physically too many rounds to fit with `>= 1` `│` gap)
 *   do stretches merge into shared dots (`merged = true`), enabling the hover Fisheye Magnifier Lens.
 */
export function restingLayout(index: ScrollerIndex, height: number, currentRound = -1): ScrollerRestingLayout {
  const {rounds, totalRows} = index;
  if (height <= 0 || totalRows <= 0 || rounds.length === 0) {
    return {nodes: new Map(), merged: false, roundToRow: () => undefined};
  }
  const cacheKey = `${height}:${currentRound}:${index.revision ?? 0}`;
  let byKey = restingLayoutCache.get(index);
  const hit = byKey?.get(cacheKey);
  if (hit) return hit;

  const n = rounds.length;
  const nodes = new Map<number, ScrollerNode>();
  const track = (i: number) => rowToTrackY(rounds[i]!.startRow, totalRows, height);

  if (n <= maxRestingDots(height)) {
    const roundToRow = new Array<number>(n);
    const rawYs = rounds.map((_, i) => track(i));
    const hasCollisionOrAdjacent = rawYs.some((y, i) => i > 0 && y - rawYs[i - 1]! < 2);
    if (!hasCollisionOrAdjacent) {
      for (let i = 0; i < n; i++) {
        const y = rawYs[i]!;
        const round = rounds[i]!;
        nodes.set(y, {y, round, startIndex: i, endIndex: i, mergedCount: 1});
        roundToRow[i] = y;
      }
    } else {
      // Bounded isotonic projection (PAVA) on z[i] = y[i] - 2*i in [0, (height - 1) - 2*(n - 1)]:
      // preserves exact proportional rows for non-colliding rounds while minimally spreading colliding clusters.
      const maxZ = (height - 1) - 2 * (n - 1);
      const blocks: Array<{start: number; end: number; sum: number}> = [];
      for (let i = 0; i < n; i++) {
        blocks.push({start: i, end: i, sum: rawYs[i]! - 2 * i});
        while (blocks.length >= 2) {
          const b = blocks[blocks.length - 1]!;
          const a = blocks[blocks.length - 2]!;
          if (a.sum / (a.end - a.start + 1) > b.sum / (b.end - b.start + 1)) {
            a.end = b.end;
            a.sum += b.sum;
            blocks.pop();
          } else {
            break;
          }
        }
      }
      for (const block of blocks) {
        const meanZ = clampInt(Math.round(block.sum / (block.end - block.start + 1)), 0, maxZ);
        for (let i = block.start; i <= block.end; i++) {
          const y = meanZ + 2 * i;
          const round = rounds[i]!;
          nodes.set(y, {y, round, startIndex: i, endIndex: i, mergedCount: 1});
          roundToRow[i] = y;
        }
      }
    }
    const result: ScrollerRestingLayout = {nodes, merged: false, roundToRow: i => roundToRow[i]};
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
  // A stretch contains exactly two possible integer track rows. Count them
  // by their upper bounds so even a cold layout only visits screen stations.
  const upper = (lo: number, y: number) => {
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (track(mid) <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  for (let i = 0; i < n;) {
    const anchorY = track(i);
    const split = upper(i + 1, anchorY);
    const end = upper(split, anchorY + 1);
    stretches.push({startIndex: i, endIndex: end - 1, anchorY, rawSum: anchorY * (end - i) + end - split});
    i = end;
  }

  const stations: number[] = [];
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
    stations.push(y);
  }

  const result: ScrollerRestingLayout = {nodes, merged: true, roundToRow(i) {
    let lo = 0, hi = stretches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (stretches[mid]!.endIndex < i) lo = mid + 1;
      else hi = mid;
    }
    return stations[lo];
  }};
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
export function roundRowInLens(roundIndex: number, lens: ScrollerLens, roundCount: number): number {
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
  let top = clampInt(timelineRowToLensY(index, start, lens), 0, height - 1);
  const bottomRow = Math.min(index.totalRows - 1, start + vp - 1);
  let bottom = clampInt(Math.max(top, timelineRowToLensY(index, bottomRow, lens)), 0, height - 1);
  const minSize = Math.min(height, SCROLLER_MIN_THUMB_ROWS);
  if (bottom - top + 1 < minSize) {
    const mid = Math.floor((top + bottom) / 2);
    top = clampInt(mid - Math.floor(minSize / 2), 0, height - minSize);
    bottom = top + minSize - 1;
  }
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
