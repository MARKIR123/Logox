// Right-edge timeline side scroller:
// - Always keeps a 1-column blank gap between timeline content and the scroller (`SCROLLER_GAP = 1`).
// - Draws across the full timeline viewport height (`0..timelineHeight-1`, never composer rows), whether theater perch is on or off.
// - Resting (1 col drawn at the right edge of 4 reserved cols: 1 gap + 3 scroller cols):
//   thin vertical line (`│`) with zero end caps (`╷`/`╵`): track is light/faint grey (`restingTrackColor()`),
//   viewport segment is the same `│` glyph in a darker muted grey-blue tinted toward accent
//   (`restingThumbColor()`), and ONE round dot node (`•`, U+2022, 1 cell wide in Consolas and Cascadia Mono)
//   per round on the line (`palette.muted` on track; `restingThumbColor()` inside viewport segment). No full
//   accent, no error marks, no bold at rest, and no `┤`.
// - Hovered (expands smoothly via 150ms hover fade, keeping the 1-col blank gap intact):
//   the viewport segment turns into the heavy accent line (`┃`), ONLY the node under the mouse turns in place
//   into a short fixed-length 2-cell bright accent horizontal line (`━━`), all other nodes stay `•` in place,
//   and no error marks are shown.
// - Preview card (overlay plane to the left of the scroller when hovering a node; uses the page/timeline
//   background via `canvasBg()`, never `palette.surface`, with a muted rounded border; clears its interior to
//   spaces so underlying timeline text never shows through; stays open while pointer moves across the 1-col
//   gap onto it, and clicking anywhere on the card jumps to that round):
//     1. User's prompt (1 line, clipped with `…`);
//     2. Muted horizontal rule (`─` across inner width) + model's folded `<synopsis>` reflowed to card width
//        (CJK-aware paragraph reflow) and clipped to 4 lines with `…` (rule + block omitted when absent);
//     3. Muted round work time & finish timestamp matching the round footer (`3m 12s · 14:32`, date only when not today).
// - Hidden (giving back all reserved columns) when content fits in the viewport; narrow (< 60 cols) reserves 2
//   columns (1 blank gap + 1 track column) and stays in 1-column mode.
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

export interface ScrollerHit {
  readonly y: number;
  readonly onThumb: boolean;
  readonly thumbOffset: number;
  readonly round?: ScrollerRound | undefined;
}

export interface ScrollerPaintInput {
  readonly index: ScrollerIndex;
  readonly start: number;
  /** Vertical extent of the scroller track in rows (`0..height-1`, stopping above any active theater perch). */
  readonly height: number;
  /** Timeline viewport height in rows for scroll/thumb proportionality (defaults to `height`). */
  readonly viewportHeight?: number | undefined;
  /** Width of the scroller reservation (2 in narrow mode, 4 in normal mode: 1 blank gap + 1 or 3 scroller cols). */
  readonly width: number;
  /** X coordinate of the scroller column on screen (equals timeline content width). */
  readonly scrollerX: number;
  /** Hover fade level 0..1 (0 = resting 1-col line, 1 = expanded hover state). */
  readonly level: number;
  /** Row currently under the pointer (0..height-1) while hovered, else null. */
  readonly hoverY: number | null;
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
      const bodyId = row.messageId.replace(/-who$/, '');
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

/**
 * Map rounds onto track rows `y` (ONE node per round at its proportional `startRow` position).
 * When multiple rounds collapse onto the same cell, prefers the current round, then the later round.
 */
export function nodesByRow(index: ScrollerIndex, height: number, currentRound: number): Map<number, ScrollerRound> {
  const map = new Map<number, ScrollerRound>();
  if (height <= 0 || index.totalRows <= 0) return map;
  for (let i = 0; i < index.rounds.length; i++) {
    const round = index.rounds[i]!;
    const y = rowToTrackY(round.startRow, index.totalRows, height);
    const existing = map.get(y);
    if (!existing) {
      map.set(y, round);
      continue;
    }
    if (round.index === currentRound) {map.set(y, round); continue;}
    if (existing.index === currentRound) continue;
    map.set(y, round);
  }
  return map;
}

/** Hit-test one row `y` on the scroller track (works identically for click, drag, and hover preview). */
export function scrollerHitAt(
  index: ScrollerIndex,
  viewStart: number,
  height: number,
  y: number,
  viewportHeight = height,
): ScrollerHit {
  const thumb = thumbRange(viewStart, index.totalRows, height, viewportHeight);
  const onThumb = y >= thumb.top && y <= thumb.bottom;
  const thumbOffset = onThumb ? y - thumb.top : 0;
  const current = currentRoundIndex(index, viewStart, viewportHeight);
  const round = nodesByRow(index, height, current).get(y);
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
  readonly now?: number | undefined;
}): {readonly round: ScrollerRound; readonly overlay: ScrollerOverlay} | undefined {
  const {index, start, height, viewportHeight = height, scrollerX, hoverY, now} = opts;
  if (hoverY === null || hoverY < 0 || hoverY >= height) return undefined;
  const hit = scrollerHitAt(index, start, height, hoverY, viewportHeight);
  if (!hit.round) return undefined;
  const overlay = buildPreviewCard(hit.round, {scrollerX, hoverY, height, now});
  return overlay ? {round: hit.round, overlay} : undefined;
}

/** Paint the scroller columns (1 blank gap + 1 col narrow, or 1 blank gap + 3 cols normal) and optional hover preview card. */
export function paintScroller(input: ScrollerPaintInput): ScrollerPaintResult {
  const {index, start, height, viewportHeight = height, width, scrollerX, level, hoverY, now} = input;
  if (height <= 0 || width <= 0) return {lines: []};

  const canExpand = width >= SCROLLER_RESERVE;
  const clampedLevel = canExpand ? Math.max(0, Math.min(1, level)) : 0;
  const isHovered = hoverY !== null && hoverY >= 0 && hoverY < height;
  const showHover = isHovered || clampedLevel > 0;
  const thumb = thumbRange(start, index.totalRows, height, viewportHeight);
  const current = currentRoundIndex(index, start, viewportHeight);
  const nodes = nodesByRow(index, height, current);

  // Resting colours: light/faint grey track, darker grey-blue viewport segment (zero full accent, zero error, zero bold).
  const trackColor = restingTrackColor();
  const thumbColor = restingThumbColor();

  const lines: SideSegment[][] = new Array(height);
  for (let y = 0; y < height; y++) {
    const inThumb = y >= thumb.top && y <= thumb.bottom;
    const node = nodes.get(y);
    const isNodeHovered = Boolean(node && hoverY === y);

    if (canExpand && clampedLevel > 0 && isNodeHovered) {
      // Hover state: ONLY the node under the mouse turns in place into a fixed 2-cell bright accent horizontal line;
      // all other nodes stay `•` in place and never move. Column 0 stays blank (`SCROLLER_GAP`).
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

  const preview = scrollerPreviewAt({index, start, height, viewportHeight, scrollerX, hoverY, now});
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
}): PlaneScroller {
  const {index, start, height, viewportHeight = height, scrollerX, width, hovered, hoverY} = opts;
  const hoverKey = hovered ? `1:${hoverY ?? -1}` : '0';
  return {
    x: scrollerX,
    width,
    height,
    hovered: hovered && width >= SCROLLER_RESERVE,
    hoverKey,
    paint: (level: number, effectiveHeight = height) => paintScroller({
      index,
      start,
      height: effectiveHeight,
      viewportHeight,
      width,
      scrollerX,
      level,
      hoverY: hovered && hoverY !== null && hoverY < effectiveHeight ? hoverY : null,
    }),
  };
}
