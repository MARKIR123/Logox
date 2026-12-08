// Right-edge timeline side scroller (design "D"):
// - Always keeps a 1-column blank gap between timeline content and the scroller (`SCROLLER_GAP = 1`).
// - Draws strictly inside timeline viewport rows above any active theater perch (never in theater or composer rows).
// - Quiet resting state (1 col drawn at the right edge of 4 reserved cols: 1 gap + 3 scroller cols, muted greys only):
//   faint track (`╷ │ ╵` in `palette.borderMuted`), thin viewport thumb (`▕`, one muted-grey step brighter than track,
//   length proportional to viewport/content, min 1 cell), and ONE small mark per round (`·` in muted grey, replaced by
//   `×` in a dimmed error tone when the round failed; zero accent or bright-error colours at rest; actor deliveries stay
//   off the resting track).
// - Hovered (expands smoothly into the 3 scroller columns via hover fade, keeping the 1-col blank gap intact; accent and
//   highlight colours appear ONLY while hovered): right-aligned round ladder with 1–3 cell horizontal bars proportional
//   to each round's work time (`━` bold in accent for current round, bright highlight for hovered rung, normal error red
//   for failed rungs with no extra cross glyph, `─` muted for others; actor delivery dots `•` in actor colour on non-rung
//   rows).
// - Preview card (overlay plane next to the scroller on mark/rung hover): user prompt clipped to 2 lines, muted
//   summary line (`3m 12s · $0.42 · Techne, Kalon`), and named failures in error red.
// - Hidden (giving back all reserved columns) when content fits in the viewport; narrow (< 60 cols) reserves 2
//   columns (1 blank gap + 1 resting track column) and stays in resting mode only.
import {formatElapsed} from '../appearance/animation.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {lerpColor} from '../panels/hover-fade.js';
import type {PlaneScroller, ScrollerOverlay, SideSegment} from '../terminal/terminal-plane.js';
import {clipLine, displayWidth as stringWidth, safeText} from '../terminal/text.js';
import type {SceneRow} from './scene.js';
import type {Row} from './viewport.js';

/** Blank separation column always kept between timeline content and the scroller so rungs/marks never touch content. */
export const SCROLLER_GAP = 1;
/** Width of the scroller ladder itself (excluding the 1-col blank gap). */
export const SCROLLER_LADDER_COLS = 3;
/** Columns reserved on normal terminals (>= 60 cols): 1 blank gap + 3 scroller columns (1 drawn at rest, 3 on hover). */
export const SCROLLER_RESERVE = SCROLLER_GAP + SCROLLER_LADDER_COLS;
/** Columns reserved on narrow terminals (< 60 cols): 1 blank gap + 1 resting track column only. */
export const SCROLLER_NARROW_RESERVE = SCROLLER_GAP + 1;
/** Timeline width threshold below which the scroller stays in 1-column resting mode. */
export const SCROLLER_NARROW_THRESHOLD = 60;

export type ScrollerMarkKind = 'failure' | 'prompt' | 'delivery';

const MARK_PRIORITY: Readonly<Record<ScrollerMarkKind, number>> = {
  failure: 3,
  prompt: 2,
  delivery: 1,
};

const graphemes = new Intl.Segmenter('zh', {granularity: 'grapheme'});

export interface ScrollerActor {
  readonly id: string;
  readonly name: string;
  readonly color: string;
}

export interface ScrollerEvent {
  readonly kind: ScrollerMarkKind;
  /** Row index in the full timeline row list. */
  readonly row: number;
  /** Index of the owning round in `ScrollerIndex.rounds`. */
  readonly roundIndex: number;
  /** Semantic palette or actor colour for the mark. */
  readonly color: string;
  /** Optional short label (actor name or failure summary). */
  readonly label?: string;
}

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
  /** Total round work duration in milliseconds (0 when unknown). */
  readonly durationMs: number;
  /** Formatted cost when known (e.g. `$0.42`). */
  readonly cost?: string;
  /** Distinct companion actors who worked in this round, in order of appearance. */
  readonly actors: readonly ScrollerActor[];
  /** Concise named failures within this round. */
  readonly failures: readonly string[];
  /** True when the round has at least one failure. */
  readonly failed: boolean;
  /** Bucketed rung length (1..3 cells) proportional to `durationMs`. */
  readonly rungLength: 1 | 2 | 3;
}

export interface ScrollerIndex {
  readonly totalRows: number;
  readonly rounds: readonly ScrollerRound[];
  readonly events: readonly ScrollerEvent[];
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
  readonly event?: ScrollerEvent | undefined;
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
  /** Hover fade level 0..1 (0 = resting 1-col track, 1 = expanded 3-col ladder). */
  readonly level: number;
  /** Row currently under the pointer (0..height-1) while hovered, else null. */
  readonly hoverY: number | null;
}

export interface ScrollerPaintResult {
  readonly lines: readonly (readonly SideSegment[])[];
  readonly overlay?: ScrollerOverlay | undefined;
}

/** Permanent column reservation: 0 when hidden (content fits), 2 when narrow (< 60 cols: 1 gap + 1 track), 4 otherwise (1 gap + 3 ladder). */
export function scrollerReserveWidth(timelineWidth: number, visible: boolean): number {
  if (!visible || timelineWidth < 12) return 0;
  return timelineWidth < SCROLLER_NARROW_THRESHOLD ? SCROLLER_NARROW_RESERVE : SCROLLER_RESERVE;
}

/** Bucket a round's work duration into 1, 2, or 3 cells proportional to the session's longest round. */
export function bucketRungLength(durationMs: number, maxDurationMs: number): 1 | 2 | 3 {
  if (durationMs <= 0 || maxDurationMs <= 0) return 1;
  const scaled = Math.ceil((durationMs / maxDurationMs) * 3);
  if (scaled <= 1) return 1;
  if (scaled === 2) return 2;
  return 3;
}

/** Finalize a `ScrollerIndex`, bucketing rung lengths across all rounds in one O(rounds) pass. */
export function buildScrollerIndex(
  rawRounds: readonly Omit<ScrollerRound, 'rungLength'>[],
  events: readonly ScrollerEvent[],
  totalRows: number,
): ScrollerIndex {
  let maxDuration = 0;
  for (let i = 0; i < rawRounds.length; i++) {
    const dur = rawRounds[i]!.durationMs;
    if (dur > maxDuration) maxDuration = dur;
  }
  const rounds: ScrollerRound[] = new Array(rawRounds.length);
  for (let i = 0; i < rawRounds.length; i++) {
    const r = rawRounds[i]!;
    rounds[i] = {...r, rungLength: bucketRungLength(r.durationMs, maxDuration)};
  }
  return {totalRows, rounds, events};
}

/** Fallback index derived purely from rows (used for demo scenes or plain `timelineRows`). */
export function scrollerIndexFromRows(rows: readonly Row[]): ScrollerIndex {
  const rawRounds: Omit<ScrollerRound, 'rungLength'>[] = [];
  const events: ScrollerEvent[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as SceneRow;
    if (row.turnStart) {
      if (rawRounds.length > 0) {
        const prev = rawRounds[rawRounds.length - 1]!;
        rawRounds[rawRounds.length - 1] = {...prev, endRow: Math.max(prev.startRow, i - 1)};
      }
      const bodyId = row.messageId.replace(/-who$/, '');
      const parts: string[] = [];
      for (let j = i + 1; j < rows.length && rows[j]!.messageId === bodyId && parts.length < 4; j++) {
        parts.push(rows[j]!.text);
      }
      const prompt = safeText(parts.join(' ')).replace(/\s+/g, ' ').trim();
      const roundIndex = rawRounds.length;
      rawRounds.push({
        index: roundIndex,
        startRow: i,
        endRow: Math.max(i, rows.length - 1),
        headerMessageId: row.messageId,
        prompt,
        durationMs: 0,
        actors: [],
        failures: [],
        failed: false,
      });
      events.push({kind: 'prompt', row: i, roundIndex, color: palette.accent});
    } else if (row.action?.kind === 'actor_summary' && row.action.owner && rawRounds.length > 0) {
      const roundIndex = rawRounds.length - 1;
      events.push({kind: 'delivery', row: i, roundIndex, color: row.hoverColor ?? palette.accent, label: row.action.owner});
    }
  }
  if (rawRounds.length > 0) {
    const last = rawRounds[rawRounds.length - 1]!;
    rawRounds[rawRounds.length - 1] = {...last, endRow: Math.max(last.startRow, rows.length - 1)};
  }
  return buildScrollerIndex(rawRounds, events, rows.length);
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
 * Resting-track marks: ONE mark per round at its proportional `startRow` position — prompt dot (`●`),
 * replaced by a single red cross (`✕`) when the round failed. Actor deliveries stay off the resting track.
 * Colliding rounds merge by priority: failed round (`✕`) > prompt (`●`), preferring the current round on ties.
 */
export function restingMarksByRow(index: ScrollerIndex, height: number, currentRound: number): Map<number, ScrollerEvent> {
  const map = new Map<number, ScrollerEvent>();
  if (height <= 0 || index.totalRows <= 0) return map;
  for (let i = 0; i < index.rounds.length; i++) {
    const round = index.rounds[i]!;
    const y = rowToTrackY(round.startRow, index.totalRows, height);
    const kind: ScrollerMarkKind = round.failed ? 'failure' : 'prompt';
    const event: ScrollerEvent = {
      kind,
      row: round.startRow,
      roundIndex: round.index,
      color: round.failed ? palette.error : palette.accent,
    };
    const existing = map.get(y);
    if (!existing) {map.set(y, event); continue;}
    const pNew = MARK_PRIORITY[kind];
    const pOld = MARK_PRIORITY[existing.kind];
    if (pNew > pOld) {
      map.set(y, event);
    } else if (pNew === pOld) {
      const newCur = round.index === currentRound;
      const oldCur = existing.roundIndex === currentRound;
      if (newCur || !oldCur) map.set(y, event);
    }
  }
  return map;
}

/**
 * Merge all events colliding on the same track row `y` (used for hover-ladder delivery markers and general priority checks).
 * Priority: failure (`✕`) > prompt (`●`) > delivery (`•`).
 * Within equal priority, prefers the current round, then the later event.
 */
export function mergedMarksByRow(index: ScrollerIndex, height: number, currentRound: number): Map<number, ScrollerEvent> {
  const map = new Map<number, ScrollerEvent>();
  if (height <= 0 || index.totalRows <= 0) return map;
  for (let i = 0; i < index.events.length; i++) {
    const event = index.events[i]!;
    const y = rowToTrackY(event.row, index.totalRows, height);
    const existing = map.get(y);
    if (!existing) {
      map.set(y, event);
      continue;
    }
    const pNew = MARK_PRIORITY[event.kind];
    const pOld = MARK_PRIORITY[existing.kind];
    if (pNew > pOld) {
      map.set(y, event);
    } else if (pNew === pOld) {
      const newCur = event.roundIndex === currentRound;
      const oldCur = existing.roundIndex === currentRound;
      if (newCur && !oldCur) map.set(y, event);
      else if (newCur === oldCur) map.set(y, event);
    }
  }
  return map;
}

/** Actor delivery marks on track rows (shown on non-rung rows in the expanded hover ladder). */
function deliveryMarksByRow(index: ScrollerIndex, height: number, currentRound: number): Map<number, ScrollerEvent> {
  const map = new Map<number, ScrollerEvent>();
  if (height <= 0 || index.totalRows <= 0) return map;
  for (let i = 0; i < index.events.length; i++) {
    const event = index.events[i]!;
    if (event.kind !== 'delivery') continue;
    const y = rowToTrackY(event.row, index.totalRows, height);
    const existing = map.get(y);
    if (!existing || event.roundIndex === currentRound || existing.roundIndex !== currentRound) {
      map.set(y, event);
    }
  }
  return map;
}

/**
 * Map rounds onto track rows `y` for the expanded ladder.
 * When multiple rounds collapse onto the same cell, priority is:
 * current round > failed round > longer rung > later round.
 */
export function rungsByRow(index: ScrollerIndex, height: number, currentRound: number): Map<number, ScrollerRound> {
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
    if (round.failed && !existing.failed) {map.set(y, round); continue;}
    if (existing.failed && !round.failed) continue;
    if (round.rungLength >= existing.rungLength) map.set(y, round);
  }
  return map;
}

/** Hit-test one row `y` on the scroller track (works identically for click, drag, and hover preview). */
export function scrollerHitAt(
  index: ScrollerIndex,
  viewStart: number,
  height: number,
  y: number,
  expanded: boolean,
  viewportHeight = height,
): ScrollerHit {
  const thumb = thumbRange(viewStart, index.totalRows, height, viewportHeight);
  const onThumb = y >= thumb.top && y <= thumb.bottom;
  const thumbOffset = onThumb ? y - thumb.top : 0;
  const current = currentRoundIndex(index, viewStart, viewportHeight);
  const restingMarks = restingMarksByRow(index, height, current);
  const rungs = rungsByRow(index, height, current);
  const deliveries = expanded ? deliveryMarksByRow(index, height, current) : undefined;
  const rung = expanded ? rungs.get(y) : undefined;
  const mark = restingMarks.get(y) ?? deliveries?.get(y);
  const round = rung ?? (mark !== undefined ? index.rounds[mark.roundIndex] : undefined);
  return {
    y,
    onThumb,
    thumbOffset,
    ...(round ? {round} : {}),
    ...(mark ? {event: mark} : {}),
  };
}

/** Wrap `text` to at most `maxLines` lines of display width `maxWidth`, clipping the last line with `…`. */
export function clipLines(text: string, maxWidth: number, maxLines: number): string[] {
  const clean = safeText(text).replace(/\s+/g, ' ').trim();
  if (!clean || maxWidth <= 0 || maxLines <= 0) return [];
  const words = clean.split(' ');
  const lines: string[] = [];
  let line = '';
  let truncated = false;
  for (let w = 0; w < words.length; w++) {
    const word = words[w]!;
    const candidate = line ? line + ' ' + word : word;
    if (stringWidth(candidate) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) {
      if (lines.length + 1 >= maxLines) {
        truncated = true;
        // Try to fit a prefix of the remaining text into the final line before clipping with `…`.
        const rest = words.slice(w).join(' ');
        line = clipLine(line + ' ' + rest, maxWidth);
        break;
      }
      lines.push(line);
      line = '';
    }
    // Single word wider than `maxWidth`: slice by grapheme.
    if (stringWidth(word) > maxWidth) {
      if (lines.length + 1 >= maxLines) {
        truncated = true;
        line = clipLine(word + (w + 1 < words.length ? ' ' + words.slice(w + 1).join(' ') : ''), maxWidth);
        break;
      }
      let chunk = '';
      let remainder = '';
      let cutting = false;
      for (const {segment} of graphemes.segment(word)) {
        if (!cutting && stringWidth(chunk + segment) <= maxWidth) chunk += segment;
        else {cutting = true; remainder += segment;}
      }
      lines.push(chunk || clipLine(word, maxWidth));
      if (remainder) {
        words[w] = remainder;
        w--;
      }
    } else {
      line = word;
    }
  }
  if (line) lines.push(line);
  if (truncated && lines.length > 0 && !lines[lines.length - 1]!.endsWith('…')) {
    lines[lines.length - 1] = clipLine(lines[lines.length - 1]!, Math.max(1, maxWidth - 1)) + '…';
  }
  return lines.slice(0, maxLines);
}

/** Format the muted metadata line of a preview card (`3m 12s · $0.42 · Techne, Kalon`). */
export function roundMetaLine(round: ScrollerRound): string {
  const parts: string[] = [];
  if (round.durationMs > 0) parts.push(formatElapsed(round.durationMs, 'spaced'));
  if (round.cost) parts.push(round.cost);
  if (round.actors.length > 0) parts.push(round.actors.map(a => a.name).join(', '));
  return parts.join(' · ');
}

/** Clip `text` to `width` display columns, appending `…` if truncated. */
function clipEllipsis(text: string, width: number): string {
  if (width <= 0) return '';
  if (stringWidth(text) <= width) return text;
  if (width === 1) return '…';
  return clipLine(text, width - 1).trimEnd() + '…';
}

/** Build the floating preview card rendered in the overlay plane next to the scroller. */
export function buildPreviewCard(
  round: ScrollerRound,
  opts: {readonly scrollerX: number; readonly hoverY: number; readonly height: number; readonly current: boolean},
): ScrollerOverlay | undefined {
  const {scrollerX, hoverY, height, current} = opts;
  if (height < 4 || scrollerX < 20) return undefined;
  const maxCardWidth = Math.min(44, scrollerX - 2);
  if (maxCardWidth < 18) return undefined;
  const innerWidth = maxCardWidth - 4; // `│ ` + inner + ` │`
  const promptLines = clipLines(round.prompt || '(No prompt)', innerWidth, 2);
  if (!promptLines.length) promptLines.push('(No prompt)');
  const metaText = roundMetaLine(round);
  const failureText = round.failures.length > 0 ? clipEllipsis('✕ ' + round.failures.join('; '), innerWidth) : '';

  // Size card tightly to its content (minimum 22 cols, capped at `maxCardWidth`).
  const titleTag = ` Round ${round.index + 1} `;
  const widest = Math.max(
    stringWidth(titleTag) + 2,
    ...promptLines.map(line => stringWidth(line)),
    metaText ? stringWidth(metaText) : 0,
    failureText ? stringWidth(failureText) : 0,
  );
  const cardWidth = Math.min(maxCardWidth, Math.max(22, widest + 4));
  const contentWidth = cardWidth - 4;
  const bg = palette.surface;
  const borderColor = round.failed ? palette.error : current ? palette.accent : palette.borderMuted;
  const titleColor = round.failed ? palette.error : current ? palette.accent : palette.muted;

  const padRow = (segs: readonly SideSegment[]): SideSegment[] => {
    const used = segs.reduce((sum, s) => sum + stringWidth(s.text), 0);
    const pad = Math.max(0, contentWidth - used);
    return [
      {text: '│ ', color: borderColor, bg},
      ...segs.map(s => ({...s, bg: s.bg ?? bg})),
      ...(pad > 0 ? [{text: ' '.repeat(pad), bg}] : []),
      {text: ' │', color: borderColor, bg},
    ];
  };

  const titleDashes = Math.max(0, cardWidth - 3 - stringWidth(titleTag));
  const lines: SideSegment[][] = [
    [
      {text: '╭─', color: borderColor, bg},
      {text: titleTag, color: titleColor, bg, bold: current || round.failed},
      {text: '─'.repeat(titleDashes) + '╮', color: borderColor, bg},
    ],
  ];
  for (const pl of promptLines) {
    lines.push(padRow([{text: clipEllipsis(pl, contentWidth), color: palette.fg, bg}]));
  }
  if (metaText) {
    lines.push(padRow([{text: clipEllipsis(metaText, contentWidth), color: palette.muted, bg}]));
  }
  if (failureText) {
    lines.push(padRow([{text: clipEllipsis(failureText, contentWidth), color: palette.error, bg}]));
  }
  lines.push([{text: '╰' + '─'.repeat(Math.max(0, cardWidth - 2)) + '╯', color: borderColor, bg}]);

  // If the terminal is very short, drop the failure or second prompt line rather than overflowing.
  if (lines.length > height) return undefined;

  const x = Math.max(2, scrollerX - cardWidth);
  const y = Math.max(0, Math.min(height - lines.length, hoverY - Math.floor(lines.length / 2)));
  return {x, y, width: cardWidth, lines};
}

/** Paint the scroller columns (1 blank gap + 1 col narrow, or 1 blank gap + 3 cols normal) and optional hover preview card. */
export function paintScroller(input: ScrollerPaintInput): ScrollerPaintResult {
  const {index, start, height, viewportHeight = height, width, scrollerX, level, hoverY} = input;
  if (height <= 0 || width <= 0) return {lines: []};

  const canExpand = width >= SCROLLER_RESERVE;
  const clampedLevel = canExpand ? Math.max(0, Math.min(1, level)) : 0;
  const expanded = clampedLevel > 0 && canExpand;
  const thumb = thumbRange(start, index.totalRows, height, viewportHeight);
  const current = currentRoundIndex(index, start, viewportHeight);
  const restingMarks = restingMarksByRow(index, height, current);
  const rungs = expanded ? rungsByRow(index, height, current) : undefined;
  const deliveries = expanded ? deliveryMarksByRow(index, height, current) : undefined;
  // Quiet resting palette (zero accent or bright-error colours at rest):
  const restingThumbColor = mixHex(palette.muted, palette.borderMuted, 0.55);
  const restingMarkColor = palette.muted;
  const restingThumbMarkColor = mixHex(palette.fg, palette.muted, 0.25);
  const dimmedErrorColor = mixHex(palette.error, palette.muted, 0.4);
  const dimmedThumbErrorColor = mixHex(palette.error, palette.muted, 0.55);
  // Hover-only highlight palette (appears only while pointer hovers the scroller):
  const hoveredRungColor = mixHex(palette.fg, palette.accent, 0.35);
  const hoveredThumbColor = mixHex(palette.accent, palette.borderMuted, 0.5);

  const lines: SideSegment[][] = new Array(height);
  for (let y = 0; y < height; y++) {
    const inThumb = y >= thumb.top && y <= thumb.bottom;
    const rung = rungs?.get(y);

    if (expanded && rung) {
      // Right-aligned inside the 3 scroller columns, always keeping column 0 blank (`width - len >= SCROLLER_GAP`).
      const isCurrent = rung.index === current;
      const isHovered = hoverY === y;
      const lit = isCurrent || isHovered;
      const targetColor = rung.failed
        ? palette.error
        : isHovered
          ? hoveredRungColor
          : isCurrent
            ? palette.accent
            : palette.muted;
      const fadedLeft = lerpColor(palette.bg, targetColor, clampedLevel);
      const len = rung.rungLength;
      const pad = Math.max(SCROLLER_GAP, width - len);
      const barGlyph = lit ? '━' : '─';
      const fullBar = barGlyph.repeat(len);
      const leftPart = fullBar.slice(0, Math.max(0, len - 1));
      const rightChar = fullBar.slice(-1);
      const segs: SideSegment[] = [{text: ' '.repeat(pad)}];
      if (leftPart) segs.push({text: leftPart, color: fadedLeft, ...(lit ? {bold: true} : {})});
      segs.push({text: rightChar, color: targetColor, ...(lit ? {bold: true} : {})});
      lines[y] = segs;
      continue;
    }

    // 1-column track at col `width - 1` (cols `0..width-2` always blank — including the 1-col gap).
    const mark = expanded ? deliveries?.get(y) : restingMarks.get(y);
    const rowHovered = hoverY === y;
    let glyph: string;
    let color: string;
    let bold = false;
    if (mark) {
      if (mark.kind === 'failure') {
        // Quiet small `×` in dimmed error tone at rest; bright error only when pointer directly hovers this row in narrow mode.
        glyph = '×';
        color = rowHovered ? palette.error : inThumb ? dimmedThumbErrorColor : dimmedErrorColor;
        bold = rowHovered;
      } else if (mark.kind === 'prompt') {
        // Quiet small `·` in muted grey at rest; accent only when pointer directly hovers this row in narrow mode.
        glyph = '·';
        color = rowHovered ? palette.accent : inThumb ? restingThumbMarkColor : restingMarkColor;
        bold = rowHovered;
      } else {
        // Actor delivery dot (hover ladder only, never drawn at rest).
        glyph = '•';
        color = mark.color || palette.accent;
        bold = rowHovered;
      }
    } else if (inThumb) {
      // Thin right-aligned thumb `▕`, one muted-grey step brighter than track at rest; subtle accent while hovered.
      glyph = '▕';
      color = expanded || rowHovered ? hoveredThumbColor : restingThumbColor;
      bold = false;
    } else {
      glyph = y === 0 ? '╷' : y === height - 1 ? '╵' : '│';
      color = palette.borderMuted;
    }

    const prefix = width > 1 ? ' '.repeat(width - 1) : '';
    lines[y] = prefix
      ? [{text: prefix}, {text: glyph, color, ...(bold ? {bold: true} : {})}]
      : [{text: glyph, color, ...(bold ? {bold: true} : {})}];
  }

  let overlay: ScrollerOverlay | undefined;
  if (hoverY !== null && hoverY >= 0 && hoverY < height) {
    const hit = scrollerHitAt(index, start, height, hoverY, expanded, viewportHeight);
    if (hit.round) {
      overlay = buildPreviewCard(hit.round, {
        scrollerX,
        hoverY,
        height,
        current: hit.round.index === current,
      });
    }
  }

  return {lines, ...(overlay ? {overlay} : {})};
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
    paint: (level: number) => paintScroller({
      index,
      start,
      height,
      viewportHeight,
      width,
      scrollerX,
      level,
      hoverY: hovered ? hoverY : null,
    }),
  };
}
