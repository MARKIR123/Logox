// Scroller painting: resting/hover colours and glyphs, node morph animation, `paintScroller` and the `PlaneScroller` factory.
import {mixHex} from '../appearance/colors.js';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import {lerpColor} from '../panels/hover-fade.js';
import type {PlaneScroller, ScrollerOverlay, SideSegment} from '../terminal/terminal-plane.js';
import {
  SCROLLER_GAP, SCROLLER_NODE_LEN, SCROLLER_RESERVE, clampInt, currentRoundIndex, thumbRange,
  type ScrollerIndex, type ScrollerThumb,
} from './scroller-geometry.js';
import {
  lensLayout, lensThumbRange, openScrollerLens, restingLayout, roundRowInLens,
  type ScrollerLens, type ScrollerNode,
} from './scroller-lens.js';
import {scrollerPreviewAt} from './scroller-preview.js';

/** Continuous vertical line glyph used at rest (track and viewport segment). */
export const SCROLLER_TRACK_GLYPH = '│';
/** Round dot node glyph (`•`, U+2022, width 1 in both Consolas and Cascadia Mono and in `displayWidth`). */
export const SCROLLER_NODE_GLYPH = '•';

/** Resting track colour: faint/light grey. */
export function restingTrackColor(): string {
  return palette.borderMuted;
}

/** Resting viewport segment colour: grey-blue tinted toward accent (clearly visible against track, quieter than hover accent). */
export function restingThumbColor(windowColor?: string): string {
  return mixHex(accentFor(windowColor), palette.muted, 0.4);
}

/** Resting round node colour (muted grey on track; tinted grey-blue inside the viewport segment). */
export function restingNodeColor(inThumb: boolean): string {
  return inThumb ? restingThumbColor() : palette.muted;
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
  /** The window colour the thumb, the hovered node and the preview title take (default the theme accent). */
  readonly windowColor?: string | undefined;
}

export interface ScrollerPaintResult {
  readonly lines: readonly (readonly SideSegment[])[];
  readonly overlay?: ScrollerOverlay | undefined;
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
  const accent = accentFor(input.windowColor);
  const thumbColor = restingThumbColor(input.windowColor);

  const lines: SideSegment[][] = new Array(height);
  for (let y = 0; y < height; y++) {
    const inThumb = y >= thumb.top && y <= thumb.bottom;
    const node = nodes.get(y);
    const isNodeHovered = Boolean(node && isHovered && hoverY === y);

    if (canExpand && clampedLevel > 0 && isNodeHovered) {
      // Hover state: ONLY the node under the mouse turns in place into a fixed 2-cell bright accent horizontal line;
      // every other node (inside and outside any magnifier lens) stays a plain `•`. Column 0 stays blank (`SCROLLER_GAP`).
      const targetColor = accent;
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
      color = isNodeHovered ? accent : restingNodeColor(inThumb);
      bold = isNodeHovered;
    } else if (inThumb) {
      if (showHover) {
        // Hover state: viewport segment turns into heavy accent `┃` (fading smoothly during hover-fade transitions).
        glyph = '┃';
        const fade = canExpand ? clampedLevel : 1;
        color = fade >= 1 ? accent : lerpColor(thumbColor, accent, fade);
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

  const preview = scrollerPreviewAt({index, start, height, viewportHeight, scrollerX, hoverY, lens: activeLens, now, windowColor: input.windowColor});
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
  readonly windowColor?: string | undefined;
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
      windowColor: opts.windowColor,
    }),
  };
}
