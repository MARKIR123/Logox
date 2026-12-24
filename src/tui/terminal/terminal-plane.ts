import {performance} from 'node:perf_hooks';
import {perf} from '../../runtime/perf.js';
import {hoverImageLink} from '../timeline/image-links.js';
import type {StartRaster} from '../timeline/start-shell.js';
import type {SceneRow, SceneSegment} from '../timeline/scene.js';
import {palette} from '../appearance/theme.js';
import {canvasBg} from '../appearance/colors.js';
import {themeRevision} from '../../config/theme-palette.js';
import {bandActive, decorateRow, presentedSegments, railCell} from '../timeline/row-presentation.js';
import {glowStep, type GlowState} from '../timeline/timeline-overlay.js';
import {subscribeTerminalFocus, terminalFocus} from './focus.js';
import {rowSelectionBounds, type Row, type SelectionRange} from '../timeline/viewport.js';
import {displayWidth as stringWidth, formatClock, segmenter as graphemes} from './text.js';
import {IMAGE_DEBUG, debugLog, imageGraphics, type EncodeSpec} from './image-graphics.js';
import {InkShadow} from './ink-shadow.js';
import {BelowBackdrop, CoveredScreen, PlaneBackdrop, type PlanePane} from './plane-backdrop.js';
import {between, encodeCells, hexOf, litCells, type LightRow, type PlaneLight} from './plane-light.js';
import type {Backdrop} from '../retro/glass.js';
export type {PlanePane} from './plane-backdrop.js';

/** A picture drawn as Sixel pixels over cells: `x`, `y` are screen cells, `id` names the picture, `spec` what to encode. */
export interface Placed {readonly id: string; readonly x: number; readonly y: number; readonly cols: number; readonly rows: number; readonly spec: EncodeSpec}
const sameSpot = (a: Placed, b: Placed): boolean => a.id === b.id && a.x === b.x && a.y === b.y && a.cols === b.cols && a.rows === b.rows && imageGraphics.keyOf(a.spec) === imageGraphics.keyOf(b.spec);
/** A scrolled timeline thumbnail is drawn as pixels only once it has been still this long; the half blocks show meanwhile. */
const SETTLE_MS = 140;
/** How many recent lightbox views are remembered as candidates for an interim frame while the view keeps changing. */
const OVERLAY_TRAIL = 16;
/**
 * While the lightbox picture is dragged its pixels stay put (a full Sixel frame per pointer step is hundreds of kilobytes that the terminal
 * repaints visibly): the view under the pointer is encoded in the background and drawn once the pointer has rested this long, or on release.
 */
export const DRAG_PAUSE_MS = 120;
/** Lowered theater animation cadence (ms) while timeline text is actively streaming. */
export const STREAM_THEATER_MS = 250;
const STREAM_ACTIVE_WINDOW_MS = 300;

/** A segment of a side line; `clock` marks a fixed-width placeholder the plane fills with the time elapsed since that epoch time (ms) each second. */
export interface SideSegment extends SceneSegment {readonly clock?: number}
/** A column drawn beside the history: `lines` (one per row, each exactly `width` cells) at column `x`. The plane repaints only the lines that changed. */
export interface PlaneSide {
  readonly x: number; readonly width: number; readonly lines: readonly (readonly SideSegment[])[];
  /** A short animation (the team stage's pulse): the lines for the plane's clock `now`, and whether it still runs; the plane asks again on its animation frame until `busy` is false. `motion` is the reduced-motion setting. */
  readonly animate?: (now: number, motion: boolean) => {readonly lines: readonly (readonly SideSegment[])[]; readonly busy: boolean};
}
/** The conversation behind a page: `rows` gives as many of its rows as were on screen, `source` changes with them. */
export interface CoveredTalk {readonly rows: (height: number) => readonly Row[]; readonly source: unknown; readonly width: number; readonly height: number; readonly light?: PlaneLight | undefined; /** Rows of the whole window. */ readonly screenRows: number}
/** How often a page of glass follows the conversation behind it. */
const LENT_MS = 120;
/** How often a pane over the moving sea takes its light anew. */
const GLASS_MS = 100;
/** A band below the history. Both its top and its sprite placements use zero-based screen coordinates. */
export interface PlaneBand {
  readonly y: number; readonly height: number; readonly width: number;
  readonly frameMs?: number;
  /** Text-only panels replace complete changed lines, with no sprite or cell animation. */
  readonly textOnly?: boolean;
  readonly animate: (now: number, motion: boolean) => {
    readonly lines: readonly (readonly SideSegment[])[]; readonly sprites: readonly Placed[]; readonly busy: boolean;
  };
}
/** Sparse theater paint over history cells, in absolute screen coordinates. */
export interface PerchCell extends SideSegment {readonly x: number; readonly y: number}
export interface PlanePerch {
  readonly frameMs?: number;
  /** Rows Ink draws in front of the critters: an open Inbox, or the composer's edge below a floating sheet. */
  readonly front?: {readonly y: number; readonly height: number};
  /** Ink owns this hairline. Restore its current glyph and color when a perch pixel leaves it. */
  readonly rule?: {readonly y: number; readonly color: () => string};
  readonly animate: (now: number, motion: boolean, backgroundAt: (x: number, y: number) => string | undefined) => {
    readonly cells: readonly PerchCell[]; readonly sprites: readonly Placed[]; readonly busy: boolean;
  };
}
/** A floating overlay box (the scroller preview card) painted over history rows in absolute screen coordinates. */
export interface ScrollerOverlay {
  readonly x: number; readonly y: number; readonly width: number;
  readonly lines: readonly (readonly SideSegment[])[];
}
/** Right-edge timeline side scroller: paints only its own columns (rows `0..height-1`) and optional overlay preview card, and fades on hover inside the plane. */
export interface PlaneScroller {
  readonly x: number; readonly width: number;
  /** Optional upper bound on vertical extent (rows `0..height-1`); further clamped above real perch sprite rows. */
  readonly height?: number | undefined;
  readonly hovered: boolean;
  /** Changes when hover/position moves so the plane flushes immediately on pointer motion without bypassing frame pacing during streaming. */
  readonly hoverKey?: string | undefined;
  /** Changes whenever a dense-session magnifier lens slides so the plane eases nodes over `FADE_MS` (~150 ms). */
  readonly lensKey?: string | undefined;
  readonly paint: (level: number, height?: number, slideLevel?: number) => {
    readonly lines: readonly (readonly SideSegment[])[];
    readonly overlay?: ScrollerOverlay | undefined;
  };
}
/** Colour alone, which may be repeated past the edge of its picture. */
const isWater = (text: string) => text === '▄' || text === ' ' || text === '▀';
export interface PlaneFrame {
  /** Columns between the start surface and the edge of the screen that nothing else draws in: its last colours are carried into them. */
  readonly bleed?: number | undefined;
  /** Light over the conversation, on the page itself. */
  readonly light?: PlaneLight | undefined;
  /** The rows that go on below the visible slice, laid out only when glass over Ink's rows asks for them. */
  readonly below?: ((count: number) => readonly Row[]) | undefined;
  readonly pane?: PlanePane | undefined;
  /** The Inbox on its glass: it keeps its place while `pane` comes and goes, and the two never overlap. */
  readonly tray?: PlanePane | undefined;
  readonly startSurface?: import('../timeline/start-shell.js').StartSurface | undefined;
  /** Just the visible slice. The absolute start and total can change as estimates are corrected. */
  readonly rows: readonly Row[];
  readonly start: number;
  readonly totalRows?: number;
  readonly width: number; readonly height: number; readonly selection: SelectionRange | null; readonly motion?: boolean; readonly hoveredFoldId?: string | null; readonly side?: PlaneSide | undefined; readonly scroller?: PlaneScroller | undefined; readonly band?: PlaneBand | undefined; readonly perch?: PlanePerch | undefined; /** The timeline is the focused region: its quiet rails ease up to the speaker colour (and back); a terminal that lost focus counts as unfocused. */ readonly focus?: boolean; /** True when this frame carries a streaming text update (throttles non-essential theater ticks). */ readonly streaming?: boolean}
export interface PlaneMetrics {readonly renderTime: number; readonly scrolled: number; readonly paintedRows: number}
const reset = '\x1b[0m';
const panesOf = (frame: PlaneFrame | undefined): readonly (PlanePane | undefined)[] => [frame?.tray, frame?.pane];
const rgbFgCache = new Map<string, string>(), rgbBgCache = new Map<string, string>();
const trueColor = (value: number, background: boolean) => `\x1b[${background ? 48 : 38};2;${value >> 16};${(value >> 8) & 255};${value & 255}m`;
export function rgb(color: string | undefined, background = false): string {
  if (!color) return '';
  const cache = background ? rgbBgCache : rgbFgCache;
  const known = cache.get(color);
  if (known !== undefined) return known;
  if (!/^#[\da-f]{6}$/i.test(color)) return '';
  const value = Number.parseInt(color.slice(1), 16);
  const encoded = trueColor(value, background);
  if (cache.size >= 8192) cache.clear();
  cache.set(color, encoded);
  return encoded;
}
function styleOf(segment: SceneSegment, color?: string, bg?: string): string {
  return reset + rgb(segment.color ?? color) + rgb(segment.bg ?? bg, true) +
    (segment.bold ? '\x1b[1m' : '') + (segment.italic ? '\x1b[3m' : '') + (segment.underline ? '\x1b[4m' : '');
}
function styled(segment: SceneSegment, color?: string, bg?: string): string {
  return segment.text ? styleOf(segment, color, bg) + segment.text + reset : '';
}
const widths = new Map<string, number>();
function glyphWidth(text: string): number {
  if (text.length === 1 && text.charCodeAt(0) < 128) return 1;
  const known = widths.get(text); if (known !== undefined) return known;
  const width = stringWidth(text);
  if (widths.size >= 2048) widths.clear();
  widths.set(text, width); return width;
}
function clipEncoded(text: string, width: number): string {
  if (!Number.isFinite(width)) return text;
  let result = '', used = 0;
  for (const token of text.matchAll(/\x1b\[[\d;]*m|[^\x1b]+/g)) {
    if (token[0].startsWith('\x1b')) {result += token[0]; continue;}
    if (/^[\x20-\x7e]+$/.test(token[0])) {
      const available = width - used;
      if (token[0].length > available) return result + token[0].slice(0, available) + reset;
      result += token[0]; used += token[0].length;
      continue;
    }
    // Wrapped runs normally fit. Segment only the one that crosses the edge.
    const cells = stringWidth(token[0]);
    if (used + cells <= width) {
      result += token[0]; used += cells;
      continue;
    }
    for (const {segment} of graphemes.segment(token[0])) {
      const size = glyphWidth(segment);
      if (used + size > width) return result + reset;
      result += segment; used += size;
    }
  }
  return result;
}
/** One side line as terminal text; clock placeholders show the time elapsed at `now`. */
export function encodeSide(segments: readonly SideSegment[] | undefined, now: number): string {
  if (!segments) return '';
  const fillBg = canvasBg();
  return segments.map(segment => styled(segment.clock === undefined ? segment : {...segment, text: formatClock(now - segment.clock).padEnd(segment.text.length)}, palette.fg, fillBg)).join('') + reset;
}
/** What `encodeRow` writes, as segments: the rail first, and the row's own background on every piece. */
function groundedSegments(row: SceneRow, y: number, selection: SelectionRange | null, hovered: boolean, focus: number, page: string): SceneSegment[] {
  const rail = row.gutterCols > 0 ? [{...railCell(row, focus), bg: row.band?.rail && bandActive(row, hovered) ? row.band.color : page}] : [];
  return [...rail, ...presentedSegments(row, y, selection, hovered).map(segment => segment.bg || !row.bg ? segment : {...segment, bg: row.bg})];
}
const encoded = new WeakMap<Row, {revision: number; width: number; focus: number; text: string}>();
export function encodeRow(raw: Row, index: number, selection: SelectionRange | null, width = Infinity, isHovered = false, railFocus = 0): string {
  const bounds = rowSelectionBounds(raw, index, selection);
  const cacheable = !bounds && !isHovered;
  if (cacheable) {const known = encoded.get(raw); if (known?.width === width && known.focus === railFocus && known.revision === themeRevision()) return known.text;}
  const row = raw as SceneRow;
  const fillBg = canvasBg();
  // A top-level chat block's band (`SceneRow.band`) covers the rail cell too; the segments carry the rest of it (`presentedSegments`).
  const railBg = row.band?.rail && bandActive(row, isHovered) ? row.band.color : fillBg;
  const rail = row.gutterCols > 0 ? styled(railCell(row, railFocus), undefined, railBg) : '';
  const body = presentedSegments(row, index, selection, isHovered).map(segment => styled(segment, palette.fg, row.bg ?? fillBg)).join('');
  const result = clipEncoded(rail + body + reset, width);
  if (cacheable) encoded.set(raw, {revision: themeRevision(), width, focus: railFocus, text: result});
  return result;
}

// encodeRow emits independently reset runs. A spinner and shimmer can
// change the run boundaries while their total width stays fixed. Leave
// the suffix (and any theater cells covering it) intact.
const runBoundary = reset + reset;
const sgr = /\x1b\[[\d;]*m/g;
function rowPatch(before: string, after: string) {
  if (!before || !after) return;
  const old = before.split(runBoundary), next = after.split(runBoundary);
  let first = 0, end = next.length, oldEnd = old.length;
  while (first < end && next[first] === old[first]) first++;
  while (end > first && oldEnd > first && next[end - 1] === old[oldEnd - 1]) {end--; oldEnd--;}
  if (first === end || (first === 0 && end === next.length)) return;
  const prefix = next.slice(0, first).join('').replace(sgr, '');
  const body = next.slice(first, end).join(runBoundary);
  const text = body.replace(sgr, '');
  if (!text) return;
  const was = old.slice(first, oldEnd).join('').replace(sgr, '');
  const width = stringWidth(text);
  if (!width || (was !== text && stringWidth(was) !== width)) return;
  const suffix = next.slice(end).join('').replace(sgr, '');
  const safe = (value: string) => {
    const plain = prefix + value + suffix;
    if (/[\x00-\x1f\x7f-\x9f]/.test(plain)) return false;
    const parts = graphemes.segment(plain);
    const boundary = (i: number) => i === 0 || i === plain.length || parts.containing(i)?.index === i;
    return boundary(prefix.length) && boundary(prefix.length + value.length);
  };
  if (!safe(text) || (was !== text && !safe(was))) return;
  const left = stringWidth(prefix);
  return {left, right: left + width, ansi: reset + body + reset};
}

// Dense scrollers alternate a handful of marks. After SU many rows need
// the same substitution. Set its complete style once, then address each
// occurrence. The cache lives for just this frame.
function scrollerPatches(x: number, width: number) {
  const groups = new Map<string, {style: string; text: string; column: number; rows: number[]} | null>();
  return {
    add(y: number, before: string, after: string) {
      const key = before + '\0' + after;
      let group = groups.get(key);
      if (group === undefined) {
        const patch = rowPatch(before, after);
        const run = patch && patch.right <= width && /^((?:\x1b\[[\d;]*m)+)([^\x1b]+)(?:\x1b\[0m)+$/.exec(patch.ansi);
        group = patch && run ? {style: run[1]!, text: run[2]!, column: x + patch.left + 1, rows: []} : null;
        groups.set(key, group);
      }
      group?.rows.push(y + 1);
      return Boolean(group);
    },
    paint(chunks: string[]) {
      for (const group of groups.values()) {
        if (!group) continue;
        chunks.push(group.style);
        for (const row of group.rows) chunks.push(`\x1b[${row};${group.column}H${group.text}`);
        chunks.push(reset);
      }
    },
  };
}

// Every run starts with an absolute position. Chain colours that share one
// channel so a half-block rarely needs both true-colour escapes. Non-colour
// attributes (labels, selection) keep their complete self-contained style.
function moveRight(end: number, x: number): string {
  const gap = x - end;
  if (gap === 1) return '\x1b[C';
  return gap > 0 && gap < 100 ? `\x1b[${gap}C` : `\x1b[${x + 1}G`;
}
interface PaintRun {text: string; row: number; end: number; sent: boolean}
function paintStartRuns(groups: Map<number | string, PaintRun>, chunks: string[]): void {
  if (!groups.size) return;
  type Run = {fg: number; bg: number; body: PaintRun};
  const buckets = new Map<number, Run[]>(), runs: Run[] = [];
  const link = (key: number, run: Run) => {
    const list = buckets.get(key);
    if (list) list.push(run);
    else buckets.set(key, [run]);
  };
  for (const [style, body] of groups) {
    let fg: number, bg: number;
    if (typeof style === 'number') {
      fg = Math.floor(style / 0x1000000); bg = style & 0xffffff;
    } else {
      const pair = /^\x1b\[0m\x1b\[38;2;(\d+);(\d+);(\d+)m\x1b\[48;2;(\d+);(\d+);(\d+)m$/.exec(style);
      if (!pair) {chunks.push(style, body.text); continue;}
      fg = +pair[1]! << 16 | +pair[2]! << 8 | +pair[3]!;
      bg = +pair[4]! << 16 | +pair[5]! << 8 | +pair[6]!;
    }
    const run = {fg, bg, body};
    runs.push(run);
    link(fg, run); link(~bg, run);
  }
  const next = (key: number) => {
    const matches = buckets.get(key)!;
    while (matches.length) {const run = matches.pop()!; if (!run.body.sent) return run;}
    return undefined;
  };
  let fg = -1, bg = -1;
  chunks.push(reset);
  for (const first of runs) {
    let run: Run | undefined = first;
    while (run && !run.body.sent) {
      run.body.sent = true;
      if (fg !== run.fg) chunks.push(trueColor(run.fg, false));
      if (bg !== run.bg) chunks.push(trueColor(run.bg, true));
      fg = run.fg; bg = run.bg;
      chunks.push(run.body.text);
      run = next(~bg) ?? next(fg);
    }
  }
}

interface BandCell {readonly text: string; readonly style: string; readonly pair?: number}
/** Intern the two possible glyphs of each RGB pair, not entire rows. The surface owns
 * immutable pixels; the plane owns cell arrays (stationary Sixel may pin a span of them). */
class PictureCells {
  // A bounded direct-mapped cache. Collisions replace entries; compare both colours before use.
  private readonly pairs = new Array<BandCell>(16384);
  row({pixels, width}: StartRaster, y: number, old?: BandCell[]): BandCell[] {
    const upper = 2 * width * y, lower = upper + width;
    let result = old?.length === width ? old : new Array<BandCell>(width);
    let bg = -1, fg = -1;
    for (let x = 0; x < width; x++) {
      const top = pixels[upper + x]!, bottom = pixels[lower + x]!, flat = top === bottom;
      // A space inherits the previous ink in a run of the same background (retro/start:cells).
      if (!flat || top !== bg) fg = bottom;
      bg = top;
      const pair = fg * 0x1000000 + bg, before = result[x], text = flat ? ' ' : '▄';
      if (before?.pair === pair && before.text === text) continue;
      if (result === old) result = old.slice();
      const slot = (Math.imul(fg, 0x9e3779b1) ^ Math.imul(bg, 0x85ebca77) ^ (flat ? 0x40000000 : 0)) >>> 18;
      let known = this.pairs[slot];
      if (known?.pair !== pair || known.text !== text) {
        known = this.pairs[slot] = {text, style: reset + trueColor(fg, false) + trueColor(bg, true), pair};
      }
      result[x] = known;
    }
    return result;
  }
}
interface PaintedCell extends BandCell {readonly x: number; readonly y: number}
const sameCell = (a: BandCell | undefined, b: BandCell): boolean => a === b || (a?.text === b.text &&
  (a.pair !== undefined && b.pair !== undefined ? a.pair === b.pair : a.style === b.style));
const spriteRows = (spot: Placed): number[] => Array.from({length: spot.rows}, (_, index) => spot.y + index);
function bandCells(line: readonly SideSegment[], width: number, now: number): BandCell[] {
  const cells: BandCell[] = [], bg = canvasBg();
  segments: for (const segment of line) {
    const style = styleOf(segment, palette.fg, bg);
    const text = segment.clock === undefined ? segment.text : formatClock(now - segment.clock).padEnd(segment.text.length);
    const add = (glyph: string, columns: number) => {
      if (!columns) return;
      cells.push({text: glyph, style});
      for (let i = 1; i < columns; i++) cells.push({text: '', style});
    };
    if (/^[\x20-\x7e▀▄─]*$/.test(text)) {
      const limit = Math.min(text.length, width - cells.length);
      for (let k = 0; k < limit; k++) cells.push({text: text[k]!, style});
      if (cells.length >= width) break segments;
    } else {
      for (const part of graphemes.segment(text)) {
        const columns = glyphWidth(part.segment);
        if (cells.length + columns > width) break segments;
        add(part.segment, columns);
      }
    }
  }
  const blank = {text: ' ', style: reset + rgb(bg, true)};
  while (cells.length < width) cells.push(blank);
  return cells;
}
function intersects(a: Placed, b: Placed): boolean {
  return a.x < b.x + b.cols && b.x < a.x + a.cols && a.y < b.y + b.rows && b.y < a.y + a.rows;
}
function covers(spot: Placed, x: number, y: number): boolean {
  return x >= spot.x && x < spot.x + spot.cols && y >= spot.y && y < spot.y + spot.rows;
}
function cellSpanIntersects(spot: Placed, x: number, width: number, y: number): boolean {
  return width > 0 && y >= spot.y && y < spot.y + spot.rows && spot.x < x + width && x < spot.x + spot.cols;
}
function rectIntersects(spot: Placed, rect: {readonly x: number; readonly y: number; readonly width: number; readonly height: number}): boolean {
  return spot.x < rect.x + rect.width && rect.x < spot.x + spot.cols && spot.y < rect.y + rect.height && rect.y < spot.y + spot.rows;
}
function samePixels(a: Placed, b: Placed): boolean {
  return a.x === b.x && a.y === b.y && a.cols === b.cols && a.rows === b.rows && imageGraphics.keyOf(a.spec) === imageGraphics.keyOf(b.spec);
}
function spriteNeedsPaint(spot: Placed, index: number, shown: readonly Placed[], next: readonly Placed[], drawn: readonly Placed[]): boolean {
  const old = shown.findIndex(item => samePixels(item, spot));
  return old < 0 || drawn.some(item => intersects(item, spot)) ||
    shown.slice(old + 1).some(front => intersects(front, spot) && !next.slice(index + 1).some(item => samePixels(front, item)));
}
function spriteOwner(spot: Placed): string {
  return spot.id.startsWith('theater:') ? spot.id.replace(/:[^:]+:\d+$/, '') : spot.id;
}
function cachedPose(spot: Placed, shown: readonly Placed[]): Placed | undefined {
  const last = shown.find(old => spriteOwner(old) === spriteOwner(spot));
  if (!last || !spot.spec.transparent) return last;
  // A cold pose can follow the pointer using its previous pixels, as long as the new cell box still fits them.
  if (last.cols === spot.cols && last.rows === spot.rows && last.spec.outWidth === spot.spec.outWidth &&
      last.spec.outHeight === spot.spec.outHeight && last.spec.topPadding === spot.spec.topPadding &&
      last.spec.leftPadding === spot.spec.leftPadding) return {...spot, spec: last.spec};
}
function clearBand(band: PlaneBand, clearBg: string): string {
  return Array.from({length: band.height}, (_, i) => `\x1b[${band.y + i + 1};1H${reset}${clearBg}${' '.repeat(band.width)}`).join('');
}
/** Owns the history, its side column and the optional theater band. Ink reserves their rectangles. */
export class TerminalPlane {
  private frame: PlaneFrame | undefined;
  private previous: PlaneFrame | undefined;
  /** The columns panes cover on each row of the screen. */
  private reach: ReadonlyMap<number, {readonly from: number; readonly to: number}> = new Map();
  /** What each pane showed last: the tray, then the pane. */
  private glass: ({backdrop: PlaneBackdrop; lines: readonly string[]; light: GlowState | undefined; id: string | undefined; /** What the lines were painted from, and when. */ pane: PlanePane; level: number; at: number} | undefined)[] = [];
  private previousLines: readonly string[] = [];
  /** The same rows without light: what scrolled is told from these, since light stays where it is. */
  private previousPlain: readonly string[] = [];
  /** Lit columns between the plane's last one and the edge of the screen. */
  private previousTail: readonly string[] = [];
  /** The half cells below the conversation that took light: their row, and what is on screen. */
  private litEdge: {readonly y: number; readonly cells: (BandCell | undefined)[]} | undefined;
  private lightTick = 0;
  private lightBelow: readonly Uint32Array[] | undefined;
  private lightHeld = -Infinity;
  private litRows = new Map<Row | number, {readonly light: LightRow; readonly key: string; readonly cells: BandCell[]; readonly text: string}>();
  private previousSide: readonly string[] = [];
  private previousScroller: readonly string[] = [];
  private previousScrollerOverlay: {readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly lines: readonly string[]} | undefined;
  private displayedScrollerHeight = 0;
  private scrollerState: GlowState | undefined;
  private scrollerSlideState: GlowState | undefined;
  private lastScrollerLensKey: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queued = false;
  private animationTimer: ReturnType<typeof setTimeout> | undefined;
  private displayedRows: readonly Row[] = [];
  private clock = Date.now();
  private lastPaint = -Infinity;
  private lastInputAt = -Infinity;
  private active = false;
  private closed = false;
  private outputHeld = false;
  private draining = false;
  private pendingFrame = false;
  private pendingErase = '';
  private sideBusy = false;
  private startBusy = false;
  private nextStartTick = 0;
  private startCells: (BandCell[] | undefined)[] | undefined;
  private onStart = false;
  private picture: PictureCells | undefined;
  private bandBusy = false;
  private panelLines: string[] = [];
  private bandLines: BandCell[][] = [];
  private bandShown: Placed[] = [];
  private perchCells = new Map<string, PaintedCell>();
  private perchSprites: Placed[] = [];
  private perchReadyCache: {spot: Placed; data: string}[] = [];
  private lastPerchRef: PlanePerch | undefined;
  private lastPerchAt = -Infinity;
  private lastPerchBusy = false;
  private perchPendingEncode = false;
  private lastStreamAt = -Infinity;
  /** What Ink last drew: the cells under a critter on rows the plane does not own (menu, pending list) come back from here. */
  private readonly ink = new InkShadow();
  /** Hover fades of the controls floating over the timeline (`SceneRow.glow`): the eased level per id, and whether any still moves. */
  private glows = new Map<string, GlowState>();
  private glowBusy = false;
  private railState: GlowState | undefined;
  private readonly stopFocus: () => void;
  /** Pictures believed to be on screen as Sixel pixels (timeline thumbnails), and the lightbox picture wanted and shown. */
  private shown: Placed[] = [];
  private overlayWanted: Placed | null = null;
  private overlayShown: Placed | null = null;
  private readonly stopImages: () => void;
  private repaintAfterInk = false;
  private repaintTimer: ReturnType<typeof setTimeout> | undefined;
  /** The lightbox views asked for since the one on screen, oldest first: while panning or zooming, the newest of them already encoded is drawn. */
  private overlayTrail: Placed[] = [];
  /** The picture is being dragged: draw only after `overlayPauseAt` (the pointer resting), see `DRAG_PAUSE_MS`. */
  private overlayHeld = false;
  private overlayPauseAt = 0;
  private overlayTimer: ReturnType<typeof setTimeout> | undefined;
  private thumbSettleAt = 0;
  private thumbTimer: ReturnType<typeof setTimeout> | undefined;
  private lastBg: string | undefined = undefined;
  constructor(private readonly output: (text: string) => unknown, private readonly onFrame?: (metrics: PlaneMetrics) => void,
    readonly writeRaw: (text: string) => void = output, private readonly flushInput?: () => void,
    private readonly terminal?: NodeJS.WritableStream & {readonly writableNeedDrain?: boolean}) {
    this.stopFocus = subscribeTerminalFocus(() => {
      if (this.closed) return;
      if (terminalFocus() === false) this.cancelAnimation();
      if (this.frame?.focus || terminalFocus() !== false) this.flush();
    });
    this.stopImages = imageGraphics.subscribe(() => {if (this.closed) return; this.drawOverlay(); if (this.frame) this.flush();});
  }

  /** A false return accepts this frame but leaves no room for another one. */
  observeWrite(accepted: unknown): void {
    if (this.closed || this.draining || !this.terminal || (accepted !== false && !this.terminal.writableNeedDrain)) return;
    this.draining = true;
    this.cancelAnimation();
    this.terminal.once('drain', this.resumeDrain);
  }
  private write(text: string): void {
    const erase = this.pendingErase;
    this.pendingErase = '';
    this.observeWrite(this.output(erase + text));
  }
  readonly resumeDrain = (): void => {
    if (!this.draining || this.closed) return;
    this.terminal?.removeListener('drain', this.resumeDrain);
    this.draining = false;
    if (this.pendingFrame) this.flush();
    else this.armAnimation();
    if (this.pendingErase && !this.outputHeld) this.write('');
    this.drawOverlay();
  };

  /** Resize and clear can drop the frame independently of a React commit. */
  get hasFrame(): boolean {return this.frame !== undefined;}
  /** Unlike height, ownership can include a band separated from history by Ink rows. */
  owns(y: number): boolean {
    const frame = this.frame;
    if (!frame || y < 0) return false;
    const {band} = frame;
    return y < frame.height || !!band && y >= band.y && y < band.y + band.height;
  }
  /** Output barriers need only a pending transfer. Clock ticks schedule their own paints. */
  flushPending(): void {if (this.queued || this.timer) this.flush();}
  get rows(): readonly Row[] {return this.displayedRows;}
  get time(): number {return this.clock;}
  /** Effective vertical row count the scroller currently occupies (bounded strictly inside timeline viewport rows). */
  get scrollerHeight(): number {return this.displayedScrollerHeight;}
  /** Contiguous blank rows Ink reserved at the top, which its output transaction can skip clearing. */
  get height(): number {
    const frame = this.frame;
    if (!frame) return 0;
    return frame.height + (frame.band?.y === frame.height ? frame.band.height : 0);
  }
  get perchEdge(): number | undefined {return this.frame?.perch?.rule?.y;}
  private readonly under = new BelowBackdrop();
  /** What lies behind Ink's rows down to row `end`: the conversation, as if it went on beneath them. Undefined while no conversation is on screen. */
  beneath(end: number): Backdrop | undefined {
    if (this.lent && this.active && !this.closed) {
      const {talk, screen} = this.lent;
      const page = canvasBg(), rows = talk.rows(screen.height).map(row => decorateRow(row, this.clock, false));
      const shone = page ? talk.light?.paint({now: this.clock, motion: true, rows, height: screen.height, atEnd: true, words: false, still: true}) : undefined;
      const lit = shone?.rows;
      this.lentLight = shone && [...shone.under ?? [], ...shone.below ?? []];
      return screen.over(this.under.over(Array.from({length: Math.max(rows.length, lit?.length ?? 0)}, (_, y) => {
        const row = rows[y], light = lit?.[y];
        return light ? encodeCells(litCells(row ? groundedSegments(row, y, null, false, 0, page!) : [], light, 0, talk.width, page!, palette.fg)) : row ? encodeRow(row, y, null, talk.width) : '';
      }), talk.width, page));
    }
    const frame = this.frame;
    if (!frame?.below || !this.active || this.closed || frame.startSurface || frame.band) return undefined;
    const count = Math.max(0, end - frame.height), rows = count ? frame.below(count) : [];
    const line = (row: Row, y: number) => encodeRow(decorateRow(row, this.clock, false), y, null, frame.width);
    // Without light: glass gets that as it is, not blurred with the words (`glow`).
    const page = canvasBg(), lines = [...this.previousPlain.slice(0, frame.height).map((text, y) => {
      const ground = this.lightBelow && page && (this.displayedRows[y] as SceneRow | undefined)?.lamp?.ground;
      return ground ? text.replaceAll(rgb(ground, true), rgb(page, true)) : text;
    }), ...rows.map((row, index) => line(row, frame.height + index))];
    return this.under.over(lines, frame.width, canvasBg());
  }
  private lentLight: readonly (Uint32Array | undefined)[] | undefined;
  /** The light on one of Ink's rows below the conversation or of a page that covers it, for glass there: upper halves, then lower ones. */
  glow(y: number): Uint32Array | undefined {return this.lent ? this.lentLight?.[Math.min(y, this.lentLight.length - 1)] : this.frame && this.lightBelow?.[y - this.frame.height];}
  private lent: {readonly talk: CoveredTalk; readonly screen: CoveredScreen} | undefined;
  private lentTimer: NodeJS.Timeout | undefined;
  /** A page of glass covers the whole screen. The plane draws nothing; behind the page stays what was there, and the conversation in it goes on, a few pictures a second. */
  lend(talk: CoveredTalk): void {
    const before = this.lent;
    if (this.frame || !before) {
      const screen = new CoveredScreen(this.frame?.height ?? talk.height, talk.width, new Map(this.perchCells), this.perchSprites, canvasBg(), talk.screenRows);
      this.hide(true);
      this.lent = {talk, screen};
      return;
    }
    this.lent = {talk, screen: before.screen.resized(talk.width, talk.screenRows, canvasBg())};
    if (this.lentTimer || before.talk.source === talk.source) return;
    this.lentTimer = setTimeout(() => {
      this.lentTimer = undefined;
      if (this.lent && this.active && !this.closed && !this.outputHeld && !this.draining) this.write('\x1b[?2026h\x1b[?2026l');
    }, LENT_MS);
    this.lentTimer.unref?.();
  }
  private recall(): void {this.lent = undefined; clearTimeout(this.lentTimer); this.lentTimer = undefined;}
  idleComposer = false;
  get dockInk(): InkShadow {return this.ink;}
  get animatingDock(): boolean {
    const frame = this.frame;
    return this.active && !this.closed && !!frame && frame.motion !== false && terminalFocus() !== false &&
      !!((frame.startSurface && this.startBusy) || (frame.perch && this.lastPerchBusy));
  }
  /** Show a committed panel action before Ink's next throttled footer write. */
  panelStatus(y: number, text: string) {
    const band = this.frame?.band;
    if (!band?.textOnly || !this.active || this.closed || this.outputHeld || this.draining || y < band.y + band.height) return;
    const status = clipEncoded(encodeSide([{text, color: palette.muted}], this.clock), band.width);
    this.write('\x1b[?2026h\x1b7\x1b[' + (y + 1) + ';1H' + reset + rgb(canvasBg(), true) + '\x1b[2K' + status + '\x1b8\x1b[?2026l');
  }
  noteInput(): void {this.lastInputAt = performance.now(); this.flushInput?.();}
  present(frame: PlaneFrame, manual = false): void {
    this.recall();
    if (frame.streaming) this.lastStreamAt = performance.now();
    else this.lastPerchAt = -Infinity;
    // A dock changing height leaves the ledge fixed. Ink replaces the rows it takes over
    // and the plane paints the new history in that transaction, without an earlier blank frame.
    const sameLedge = this.perchEdge !== undefined && this.perchEdge === frame.perch?.rule?.y;
    const prev = this.frame;
    if (prev && (prev.side?.x !== frame.side?.x || prev.side?.width !== frame.side?.width ||
      (!sameLedge && (prev.height !== frame.height || prev.width !== frame.width ||
        prev.scroller?.x !== frame.scroller?.x || prev.scroller?.width !== frame.scroller?.width)))) this.erase();
    const hoverChanged = this.frame?.hoveredFoldId !== frame.hoveredFoldId || this.frame?.focus !== frame.focus || this.frame?.scroller?.hovered !== frame.scroller?.hovered || this.frame?.scroller?.hoverKey !== frame.scroller?.hoverKey;
    // The first content after an empty history (a new approval, the first message) must not wait for frame pacing.
    const firstContent = this.displayedRows.length === 0 && frame.rows.length > 0;
    this.frame = frame;
    if (this.draining) {this.pendingFrame = true; return;}
    if ((hoverChanged || firstContent) && this.active && !this.closed && !this.outputHeld) {
      this.flush();
      return;
    }
    // A wheel or page key should not queue behind an animation or a stream.
    // Keep coalescing a burst of input into one paint at the end of this turn.
    const scrolling = manual && prev?.start !== frame.start;
    if (scrolling && this.timer) {clearTimeout(this.timer); this.timer = undefined;}
    if (this.timer || this.queued || !this.active || this.closed || this.outputHeld) return;
    const wait = scrolling ? 0 : 16 - (performance.now() - this.lastPaint);
    if (wait <= 0) {
      this.queued = true;
      queueMicrotask(() => {if (this.queued) this.flush();});
    } else this.timer = setTimeout(() => {this.timer = undefined; this.flush();}, wait);
  }
  /** Ink may erase any history cells during layout/resize. Restore them after its write. */
  afterInkWrite(text: string): void {
    if (text.includes('\x1b[?1049l')) {this.active = false; this.cancel(); return;}
    if (text.includes('\x1b[?1049h')) {this.active = true; this.invalidate();}
    if (!this.active || this.closed) return;
    // Keep the entire Ink dock, including the input glyph under the cursor.
    if (text) this.ink.write(text, this.height);
    if (text.includes('\x1b[2J') || text.includes('\x1b[1;1H\x1b[J') || text.includes('\x1b[H\x1b[J')) this.invalidate();
    const band = this.frame?.band;
    if (band && [...text.matchAll(/\x1b\[(\d+);\d+H\x1b\[(?:0?J|[02]?K)/g)].some(match => {
      const y = Number(match[1]) - 1;
      return y < band.y + band.height && (y >= band.y || match[0].endsWith('J'));
    })) {this.panelLines = []; this.bandLines = []; this.bandShown = [];}
    // The lightbox just closed: Ink's write has cleared the cells it covered, so the timeline model is stale. Every row is written again.
    if (this.repaintAfterInk) {this.repaintAfterInk = false; this.invalidate();}
    this.flush();
    if (this.overlayWanted) this.drawOverlay();
  }
  /** A cleared or repainted screen no longer shows any picture: the next frame draws them again. */
  invalidate(): void {
    this.glass = [];
    this.startCells = undefined; this.picture = undefined; this.lightBelow = undefined; this.previousPlain = []; this.previousTail = []; this.litEdge = undefined; this.litRows.clear();
    this.previous = undefined; this.previousLines = []; this.previousSide = []; this.previousScroller = []; this.previousScrollerOverlay = undefined; this.displayedScrollerHeight = 0; this.shown = []; this.overlayShown = null;
    this.panelLines = []; this.bandLines = []; this.bandShown = []; this.perchCells.clear(); this.perchSprites = []; this.perchReadyCache = [];
    this.lastPerchRef = undefined; this.lastPerchAt = -Infinity; this.lastPerchBusy = false; this.perchPendingEncode = false;
  }
  /**
   * The lightbox's picture: `null` removes it (its cells are blanked). The picture is drawn after the next Ink write, or when its encoding
   * lands; its cells beneath stay plain card colour, so Ink never repaints over the pixels. `dragging` holds the pixels while the pointer
   * moves (see `DRAG_PAUSE_MS`); the next call without it draws where the drag ended.
   */
  setOverlay(placed: Placed | null, dragging = false): void {
    const before = this.overlayWanted, wasHeld = this.overlayHeld;
    this.overlayWanted = placed;
    this.overlayHeld = Boolean(placed) && dragging;
    if (!placed) {
      // Closed: nothing pending may draw it again, and its rectangle is overwritten with real cells at once (before Ink's next write).
      imageGraphics.cancelLane('overlay');
      this.overlayTrail = []; this.clearOverlayTimer();
      this.eraseOverlay();
      if (before) this.repaintTimeline();
      return;
    }
    if (dragging) {
      // Dragging: start encoding the view under the pointer now (latest wins), draw it only once the pointer rests or is released.
      this.overlayTrail = [];
      this.overlayPauseAt = performance.now() + DRAG_PAUSE_MS;
      imageGraphics.encoded(placed.spec, 'overlay');
      this.clearOverlayTimer();
      this.overlayTimer = setTimeout(() => {this.overlayTimer = undefined; this.drawOverlay();}, DRAG_PAUSE_MS + 1);
      this.overlayTimer.unref?.();
      return;
    }
    if (wasHeld) {this.clearOverlayTimer(); this.overlayTrail = []; this.drawOverlay(); return;} // released: draw where it was let go
    if (before && sameSpot(before, placed)) return;
    // Zoomed or panned: the pixels on screen stay until a newer view is encoded (one encode in flight, the newest waiting), so the picture
    // follows the pointer at the encoder's pace and never falls back to a blurred stand-in.
    this.overlayTrail = [...this.overlayTrail.filter(item => !sameSpot(item, placed)), placed].slice(-OVERLAY_TRAIL);
    this.drawOverlay();
  }
  private clearOverlayTimer(): void {if (this.overlayTimer) clearTimeout(this.overlayTimer); this.overlayTimer = undefined;}
  private eraseOverlay(): void {
    const shown = this.overlayShown;
    this.overlayShown = null;
    if (!shown || !this.active || this.closed) return;
    // Real spaces in the canvas background (never the picture's surface colour, which would linger): overwriting cells is what removes pixels.
    const fillBg = canvasBg(), clearBg = fillBg ? rgb(fillBg, true) : '';
    const blank = ' '.repeat(shown.cols);
    const rows = Array.from({length: shown.rows}, (_, i) => `\x1b[${shown.y + i + 1};${shown.x + 1}H${reset}${clearBg}${blank}${reset}`).join('');
    const erase = '\x1b[?2026h\x1b7' + rows + reset + '\x1b8\x1b[?2026l';
    if (this.draining) this.pendingErase += erase;
    else this.write(erase);
  }
  /**
   * After the lightbox is gone the cells it covered hold Ink's blanks while this plane still believes its rows are on screen, so a diff would
   * write nothing there. Forget the model: the rows are written again right now and once more after Ink's next write, with a short
   * fallback for the case where Ink has nothing to write.
   */
  private repaintTimeline(): void {
    this.invalidate();
    this.repaintAfterInk = true;
    if (this.frame && this.active && !this.closed && !this.outputHeld) this.flush();
    if (this.repaintTimer) clearTimeout(this.repaintTimer);
    this.repaintTimer = setTimeout(() => {
      this.repaintTimer = undefined;
      if (!this.repaintAfterInk) return;
      this.repaintAfterInk = false; this.invalidate(); this.flush();
    }, 60);
    this.repaintTimer.unref?.();
  }
  private drawOverlay(): void {
    const wanted = this.overlayWanted;
    if (!wanted || !this.active || this.closed || this.draining || (this.overlayShown && sameSpot(this.overlayShown, wanted))) return;
    if (this.overlayHeld && performance.now() < this.overlayPauseAt) return;
    let target = wanted, data = imageGraphics.encoded(wanted.spec, 'overlay');
    if (data === undefined) {
      // Not ready yet: draw the newest view of this interaction that is (an intermediate step of the drag or zoom), never one older than shown.
      for (let index = this.overlayTrail.length - 2; index >= 0 && data === undefined; index--) {
        const candidate = this.overlayTrail[index]!, ready = imageGraphics.cached(candidate.spec);
        if (ready !== undefined) {target = candidate; data = ready;}
      }
      if (data === undefined) return;
    }
    this.overlayTrail = this.overlayTrail.slice(this.overlayTrail.indexOf(target) + 1);
    // A smaller or moved picture would leave pixels behind: blank the old rectangle (in the card's colour) in the same synchronized write.
    const shown = this.overlayShown, fill = rgb(target.spec.bg, true);
    const erase = shown && (shown.x !== target.x || shown.y !== target.y || shown.cols !== target.cols || shown.rows !== target.rows)
      ? Array.from({length: shown.rows}, (_, i) => `\x1b[${shown.y + i + 1};${shown.x + 1}H${reset}${fill}${' '.repeat(shown.cols)}`).join('') + reset : '';
    const began = performance.now();
    this.write('\x1b[?2026h\x1b7' + erase + `\x1b[${target.y + 1};${target.x + 1}H` + data + reset + '\x1b8\x1b[?2026l');
    if (IMAGE_DEBUG) debugLog(`overlay write ${data.length} bytes, ${(performance.now() - began).toFixed(1)} ms${target === wanted ? '' : ' (interim)'}`);
    this.overlayShown = target;
  }
  beginOutput(): void {this.outputHeld = true; this.cancel();}
  endOutput(): void {this.outputHeld = false; this.flush();}
  /** Keep every surviving Ink cell (including jump text). Only missing cells borrow the line style. */
  private restoreRule(rule: NonNullable<PlanePerch['rule']>, width: number, bg: string | undefined, left = 0, right = width): string {
    const edge = this.ink.edgeCell(rule.y, left) ?? {text: '─', style: styleOf({text: '', color: rule.color()}, palette.fg, bg)};
    return this.ink.paintRow(rule.y, width, reset, '', left, right, edge);
  }
  private erase(): void {
    if (this.active && !this.closed && !this.outputHeld && this.frame) {
      const fillBg = canvasBg(), clearBg = fillBg ? rgb(fillBg, true) : '';
      const side = this.frame.side;
      const rows = Array.from({length: side ? this.height : this.frame.height}, (_, i) => `\x1b[${i + 1};1H\x1b[2K`).join('');
      const band = side ? undefined : this.previous?.band;
      const rule = this.previous?.perch?.rule;
      const prevSpan = this.previous?.scroller ? Math.max(this.previous.width, this.previous.scroller.x + this.previous.scroller.width) : this.previous?.width ?? 0;
      const below = this.frame.height;
      const inkRows = new Set([...this.perchSprites.flatMap(spriteRows), ...[...this.perchCells.values()].map(cell => cell.y)].filter(y => y >= below));
      for (const pane of panesOf(this.previous)) if (pane) for (let y = Math.max(below, pane.y); y < pane.y + pane.height; y++) inkRows.add(y);
      const inkSpan = side?.x ?? prevSpan;
      const restore = [...inkRows].sort((a, b) => a - b).map(y => rule && y === rule.y
        ? this.restoreRule(rule, inkSpan, fillBg)
        : this.ink.has(y) ? this.ink.paintRow(y, inkSpan, reset, clearBg) : '').join('');
      this.ink.light();
      const edge = this.litEdge && this.litEdge.y >= below ? this.unlit(this.litEdge.y, Math.max(inkSpan, this.litEdge.cells.length), clearBg) : '';
      const erase = '\x1b[?2026h\x1b7' + reset + clearBg + rows + (band ? clearBand(band, clearBg) : '') + restore + edge + reset + '\x1b8\x1b[?2026l';
      // Only the first geometry was painted. Later resizes replace a pending frame.
      if (this.draining) {if (this.previous) this.pendingErase += erase;}
      else this.write(erase);
    }
    this.invalidate();
  }
  /** `covered`: what comes instead writes every cell in the same frame. Clearing the rows first would show an empty screen in between. */
  hide(covered = false): void {this.recall(); if (covered) this.invalidate(); else this.erase(); this.ink.light(); this.frame = undefined; this.displayedRows = []; this.cancel();}
  /** The window has another size: nothing on it holds any more, but a page of glass keeps what lies behind it until the conversation comes laid out anew. */
  resized(): void {const lent = this.lent; this.hide(); this.lent = lent;}
  private cancelAnimation(): void {if (this.animationTimer) clearTimeout(this.animationTimer); this.animationTimer = undefined;}
  private armAnimation(): void {
    this.cancelAnimation();
    const unfocused = terminalFocus() === false;
    if (!this.active || this.closed || this.draining || (unfocused && !this.glowBusy)) return;
    if (unfocused) {
      this.animationTimer = setTimeout(() => {this.animationTimer = undefined; this.flush();}, 40);
      this.animationTimer.unref?.();
      return;
    }
    if (this.startBusy && this.frame?.startSurface) {
      // The paint and any wait for drain already count toward this tick.
      this.animationTimer = setTimeout(() => {this.animationTimer = undefined; this.flush();}, Math.max(1, Math.ceil(this.nextStartTick - performance.now())));
      this.animationTimer.unref?.();
      return;
    }
    const hasRunning = this.frame?.rows.some(raw => {
      const a = (raw as SceneRow).animation;
      return a?.step?.state === 'running' || a?.active;
    });
    if (!hasRunning) {
      // A side animation (the team pulse) asks for the animation frame rhythm until it is done.
      if (this.sideBusy || this.bandBusy || this.glowBusy || this.lightTick) {
        const stageTick = this.frame?.perch?.frameMs ?? this.frame?.band?.frameMs;
        const streamingActive = performance.now() - this.lastStreamAt < STREAM_ACTIVE_WINDOW_MS;
        const throttledStage = streamingActive ? Math.max(STREAM_THEATER_MS, stageTick ?? 100) : stageTick ?? 80;
        const rhythm = this.glowBusy ? 40 : this.frame?.motion === false ? 100 : this.sideBusy ? 80 : this.bandBusy ? throttledStage : Infinity;
        const wait = Math.min(rhythm, this.lightTick || Infinity);
        this.animationTimer = setTimeout(() => {this.animationTimer = undefined; this.flush();}, wait);
        this.animationTimer.unref?.();
        return;
      }
      // A side column with an elapsed clock only needs the next whole second.
      if (this.frame?.side?.lines.some(line => line.some(segment => segment.clock !== undefined))) {
        this.animationTimer = setTimeout(() => {this.animationTimer = undefined; this.flush();}, 1010 - (Date.now() % 1000));
        this.animationTimer.unref?.();
      }
      return;
    }
    const sinceInput = performance.now() - this.lastInputAt;
    const baseWait = this.frame?.motion === false ? 100 : 80;
    const calm = this.glowBusy ? 40 : sinceInput < 120 ? Math.max(baseWait, 150 - Math.round(sinceInput)) : baseWait;
    // A sent message lifts the light: that is worth a steady picture, the slow light of work can wait for the keys.
    const wait = this.lightTick && this.lightTick < baseWait ? Math.min(calm, this.lightTick) : calm;
    this.animationTimer = setTimeout(() => {this.animationTimer = undefined; this.flush();}, wait);
    this.animationTimer.unref?.();
  }
  /** Pictures whose rows are all on screen inside the history rectangle; a partly visible one stays as half blocks. */
  private placements(frame: PlaneFrame): Placed[] {
    const found: Placed[] = [], rows = this.displayedRows as readonly SceneRow[];
    for (let i = 0; i < frame.height; i++) {
      const image = rows[i]?.image;
      if (!image || image.slot !== 0 || i + image.slots > frame.height) continue;
      let whole = true;
      for (let k = 1; k < image.slots && whole; k++) {const next = rows[i + k]?.image; whole = Boolean(next && next.id === image.id && next.slot === k);}
      const x = rows[i]!.gutterCols + image.indent;
      if (whole && x + image.cols <= frame.width) found.push({id: image.id, x, y: i, cols: image.cols, rows: image.slots, spec: image.spec});
    }
    return found;
  }
  /** Rows with a `glow` get the segments of their eased hover level; a control that left the frame forgets its level. */
  private fade(rows: readonly Row[], hoveredId: string | null | undefined, motion: boolean): Row[] {
    const next = new Map<string, GlowState>();
    let busy = false;
    const levels = new Map<string, number>();
    const result = rows.map(raw => {
      const glow = (raw as SceneRow).glow;
      if (!glow) return hoverImageLink(raw as SceneRow, hoveredId);
      let level = levels.get(glow.id);
      if (level === undefined) {
        const step = glowStep(this.glows.get(glow.id), hoveredId === glow.id, this.clock, motion, glow.fadeMs, glow.soft);
        next.set(glow.id, step.state); busy ||= step.busy; level = step.level; levels.set(glow.id, level);
      }
      const segments = glow.paint(level);
      return hoverImageLink({...raw, segments, displayText: segments.map(segment => segment.text).join('')}, hoveredId);
    });
    this.glows = next; this.glowBusy = busy;
    return result;
  }
  /** The rows that take light, as cells; their `lines` say the same as text. A row that did not change since the last frame is not laid out again. */
  private lay(rows: readonly (LightRow | undefined)[], lines: string[], frame: PlaneFrame, hoveredFoldId: string | null | undefined, focus: number, page: string): (BandCell[] | undefined)[] {
    const known = this.litRows, next: typeof known = this.litRows = new Map();
    return Array.from({length: frame.height}, (_, y) => {
      const light = rows[y], row = this.displayedRows[y] as SceneRow | undefined, id = row ?? y;
      if (!light) return undefined;
      const hovered = Boolean(hoveredFoldId && row?.hover?.foldId === hoveredFoldId), bounds = row && rowSelectionBounds(row, y, frame.selection);
      const key = `${themeRevision()}:${frame.width}:${focus}:${hovered}:${bounds}`, old = known.get(id);
      let laid = old && old.light === light && old.key === key ? old : undefined;
      if (!laid) {
        const cells = litCells(row ? groundedSegments(row, y, frame.selection, hovered, focus, page) : [], light, 0, frame.width, page, palette.fg) as BandCell[];
        laid = {light, key, cells, text: encodeCells(cells)};
      }
      next.set(id, laid);
      lines[y] = laid.text;
      return laid.cells;
    });
  }
  /** A row the light has left, as Ink drew it. The last column of the screen goes on with the edge beside it. */
  private unlit(y: number, span: number, clearBg: string): string {return this.ink.paintRow(y, span, reset, clearBg, 0, span, this.ink.cellAt(span - 2, y));}
  /** The page in the half cells right under the conversation goes on with its light. Ink wrote them; the plane writes back what the light changed. */
  private paintEdge(edge: {readonly y: number; readonly colors: Uint32Array} | undefined, span: number, width: number, damage: Map<number, Uint8Array>, chunks: string[], clearBg: string): void {
    const old = this.litEdge;
    if (old && old.y !== edge?.y && old.y >= this.height) chunks.push(this.unlit(old.y, Math.max(span, old.cells.length), clearBg));
    if (!edge) {this.litEdge = undefined; return;}
    const {y, colors} = edge, known = old?.y === y ? old.cells : [], mask = damage.get(y) ?? new Uint8Array(Math.max(span, width)), runs = new Map<number | string, PaintRun>();
    // A narrower light gives back the columns it leaves.
    const cells = Array.from({length: Math.max(width, known.length)}, (_, x): BandCell | undefined => {
      // Ink leaves the last column of the screen to nobody: it goes on with the one before.
      const cell = this.ink.cellAt(x, y) ?? (x >= span ? this.ink.cellAt(span - 1, y) : undefined);
      return cell?.text === '▄' && (x >= width || cell.bg === hexOf(colors[Math.min(x, span - 1)]!)) ? {text: cell.text, style: reset + cell.style} : undefined;
    });
    for (const [x, cell] of cells.entries()) {
      if (!cell || known[x]?.style === cell.style && !this.ink.intersects(y, x, 1)) continue;
      let run = runs.get(cell.style);
      if (!run) runs.set(cell.style, run = {text: '', row: -1, end: -1, sent: false});
      run.text += run.row === y ? run.end === x ? '' : moveRight(run.end, x) : `\x1b[${y + 1};${x + 1}H`;
      run.text += cell.text; run.row = y; run.end = x + 1; mask[x] = 1;
    }
    for (const {style, text} of [...runs].map(([style, run]) => ({style, text: run.text}))) chunks.push(style as string, text);
    if (runs.size) {chunks.push(reset); damage.set(y, mask);}
    this.litEdge = {y, cells: cells.slice(0, width)};
  }
  private paintBand(band: PlaneBand, motion: boolean, chunks: string[]): void {
    const live = band.animate(this.clock, motion);
    this.bandBusy = live.busy;
    if (band.textOnly) {
      const blank = reset + rgb(canvasBg(), true);
      const next = live.lines.map((line, i) => {
        const text = clipEncoded(encodeSide(line, this.clock), band.width);
        if (this.panelLines[i] !== text) chunks.push('\x1b[' + (band.y + i + 1) + ';1H' + blank + '\x1b[2K' + text);
        return text;
      });
      this.panelLines = next;
      this.bandLines = [];
      this.bandShown = [];
      return;
    }
    this.panelLines = [];
    // Only ready pixels cover cells. An encode completion wakes the plane even when the stage is still.
    const shown = this.bandShown;
    const ready = live.sprites.flatMap(spot => {
      const data = imageGraphics.encoded(spot.spec, 'theater-band:' + spriteOwner(spot));
      if (data !== undefined) return [{spot, data}];
      const last = cachedPose(spot, shown);
      const interim = last && imageGraphics.cached(last.spec);
      return last && interim !== undefined ? [{spot: last, data: interim}] : [];
    });
    const next = ready.map(item => item.spot);
    const erasing = shown.filter(spot => !spot.spec.transparent || !next.some(item => samePixels(spot, item)));
    const repainted = new Set<number>();
    const lines = Array.from({length: band.height}, (_, i) => bandCells(live.lines[i] ?? [], band.width, this.clock));
    for (const [i, line] of lines.entries()) {
      const before = this.bandLines[i], y = band.y + i;
      let cursor = -1, style = '';
      for (const [x, cell] of line.entries()) {
        if (!cell.text) continue;
        if (before && next.some(spot => !spot.spec.transparent && covers(spot, x, y))) continue;
        if (before?.[x]?.text === cell.text && before[x]?.style === cell.style && !erasing.some(spot => covers(spot, x, y))) continue;
        if (cursor !== x) chunks.push(`\x1b[${y + 1};${x + 1}H`);
        if (style !== cell.style) {chunks.push(cell.style); style = cell.style;}
        chunks.push(cell.text);
        if (next.some(spot => spot.spec.transparent && y >= spot.y && y < spot.y + spot.rows)) repainted.add(y);
        cursor = x + glyphWidth(cell.text);
      }
    }
    // A crossing actor may expose part of another sprite or cover one that was painted earlier.
    const drawn: Placed[] = [];
    for (const [i, {spot, data}] of ready.entries()) {
      if (!spriteRows(spot).some(y => repainted.has(y)) && !spriteNeedsPaint(spot, i, shown, next, drawn)) continue;
      chunks.push(`\x1b[${spot.y + 1};${spot.x + 1}H${reset}${data}`);
      drawn.push(spot);
    }
    this.bandLines = lines;
    this.bandShown = next;
  }
  private cancel(): void {this.cancelAnimation(); if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.queued = false;}
  dispose(): void {
    this.closed = true; this.cancel(); this.frame = undefined; this.stopImages(); this.stopFocus(); this.clearOverlayTimer();
    this.terminal?.removeListener('drain', this.resumeDrain);
    if (this.thumbTimer) clearTimeout(this.thumbTimer);
    if (this.repaintTimer) clearTimeout(this.repaintTimer);
  }
  flush(): void {
    this.cancel();
    const frame = this.frame;
    if (!frame || !this.active || this.closed || this.outputHeld) return;
    if (this.terminal?.writableNeedDrain) this.observeWrite(false);
    this.pendingFrame = this.draining;
    if (this.draining) return;
    const fillBg = canvasBg(), clearBg = fillBg ? rgb(fillBg, true) : '';
    if (this.lastBg !== fillBg) {this.invalidate(); this.lastBg = fillBg;}
    const began = performance.now();
    this.clock = Date.now();
    const hoveredFoldId = frame.hoveredFoldId;
    this.displayedRows = this.fade(frame.rows.map(row => decorateRow(row, this.clock, frame.motion !== false)), hoveredFoldId, frame.motion !== false);
    const rail = glowStep(this.railState, frame.focus === true && terminalFocus() !== false, this.clock, frame.motion !== false, 220);
    this.railState = rail.state; if (rail.busy) this.glowBusy = true;
    const arrival = frame.startSurface?.animate(this.clock, frame.motion !== false && terminalFocus() !== false);
    this.startBusy = !!arrival?.busy;
    // Keep a steady deadline across timer jitter and extra paints (e.g. a
    // Sixel becoming ready). Skip missed ticks rather than building a queue.
    if (!this.startBusy) this.nextStartTick = 0;
    else if (began >= this.nextStartTick - 1) {
      const interval = 1000 / 30;
      this.nextStartTick = (began - this.nextStartTick >= interval ? began : this.nextStartTick) + interval;
    }
    const oldCells = this.startCells;
    const raster = arrival?.lines.raster;
    if (!raster) this.picture = undefined;
    let nextCells: (BandCell[] | undefined)[] | undefined = arrival && Array.from({length: frame.height}, (_, i) =>
      raster?.plain[i] && raster.width === frame.width ? (this.picture ??= new PictureCells()).row(raster, i, oldCells?.[i])
        : bandCells(arrival.lines[i] ?? [], frame.width, this.clock));
    const lines: string[] = arrival
      ? new Array<string>(frame.height).fill('')
      : Array.from({length: frame.height}, (_, index) => {
          const row = this.displayedRows[index];
          if (!row) return '';
          const isHovered = Boolean(hoveredFoldId && (row as SceneRow).hover?.foldId === hoveredFoldId);
          return encodeRow(row, index, frame.selection, frame.width, isHovered, rail.level);
        });
    const light = arrival || !fillBg ? undefined : frame.light;
    const lit = light?.paint({now: this.clock, motion: frame.motion !== false, rows: this.displayedRows, height: frame.height,
      atEnd: frame.totalRows === undefined || frame.start + frame.height >= frame.totalRows, words: frame.streaming === true && this.previous !== frame});
    this.lightTick = lit?.busy ?? 0;
    const plain = lit ? lines.slice() : lines;
    if (lit) nextCells = this.lay(lit.rows, lines, frame, hoveredFoldId, rail.level, fillBg!);
    else this.litRows.clear();
    this.startCells = nextCells;
    this.lightBelow = frame.band ? undefined : lit?.below;
    const edgeLight = light?.edge === undefined ? undefined : this.lightBelow?.[light.edge - frame.height], lightEdge = edgeLight && {y: light!.edge!, colors: edgeLight};
    if (lightEdge) this.ink.light(lightEdge.y, lightEdge.colors, fillBg!); else this.ink.light();
    const encodedArrival = arrival ? new Uint8Array(frame.height) : undefined;
    const ensureLine = (index: number): string => {
      if (!arrival || encodedArrival![index]) return lines[index]!;
      encodedArrival![index] = 1;
      return (lines[index] = clipEncoded(encodeSide(arrival.lines[index], this.clock), frame.width));
    };
    const rowCellsEqual = (a: readonly BandCell[], b: readonly BandCell[]): boolean => {
      if (a === b) return true;
      if (a.length !== b.length) return false;
      for (let x = 0; x < a.length; x++) {
        if (!sameCell(a[x], b[x]!)) return false;
      }
      return true;
    };
    const side = frame.side;
    const live = side?.animate?.(this.clock, frame.motion !== false);
    this.sideBusy = Boolean(live?.busy);
    const sideSource = live?.lines ?? side?.lines ?? [];
    const sideLines = side ? Array.from({length: this.height}, (_, index) => {
      // While the sidebar is away its column only holds the button that brings it back, and the light goes on behind that.
      const row = light && light.width > side.x ? lit?.rows[index] : undefined;
      return row ? encodeCells(litCells(sideSource[index] ?? [], row, side.x, side.width, fillBg!, palette.fg)) : encodeSide(sideSource[index], this.clock);
    }) : [];
    const scroller = frame.scroller;
    const paneSpan = scroller ? Math.max(frame.width, scroller.x + scroller.width) : frame.width;
    const previous = this.previous;
    const sameBase = Boolean(previous && previous.width === frame.width && previous.height === frame.height && previous.side?.x === side?.x && previous.side?.width === side?.width && previous.scroller?.x === scroller?.x && previous.scroller?.width === scroller?.width);
    const leavingStart = this.onStart && !arrival;
    this.onStart = !!arrival;
    const plainAt = (index: number) => arrival ? ensureLine(index) : plain[index]!, plainBefore = leavingStart ? [] : this.previousPlain;
    let shifted = leavingStart ? [] : this.previousLines, scrolled = 0, reuseColumns = false;
    let scrollHeight = frame.height;
    let delta = previous ? frame.start - previous.start : 0;
    // Measuring preceding blocks changes absolute offsets without moving the
    // same number of cells. Use an overlapping row for the physical scroll hint.
    // The normal pixel comparison below still verifies the proposed shift.
    if (previous && sameBase && !frame.streaming && frame.totalRows !== undefined && previous.totalRows !== frame.totalRows) {
      const middle = Math.floor(frame.rows.length / 2);
      const row = frame.rows[middle];
      const before = row ? previous.rows.indexOf(row) : -1;
      if (before >= 0) delta = before - middle;
    }
    if (sameBase && !leavingStart && delta && Math.abs(delta) < frame.height) {
      // A growing last line often wraps before its old text is complete. Scroll
      // the unchanged body and let the normal row diff repair the edited lines.
      // SU moves full physical rows. Only reuse the columns at stable geometry
      // without graphics, overlays or a shorter scroller sharing those rows.
      const streamScroll = frame.streaming === true && delta > 0 && !this.perchSprites.length &&
        !frame.band && !previous!.band && !this.shown.length && !this.overlayShown &&
        !scroller?.hovered && !this.previousScrollerOverlay &&
        (!scroller || (this.displayedScrollerHeight === frame.height && (scroller.height ?? frame.height) === frame.height));
      // Only the old pixels are on screen. Keep even a lifted critter outside
      // the margins. Its next pose is composited after the underlying text.
      if (streamScroll) {
        for (const cell of this.perchCells.values()) scrollHeight = Math.min(scrollHeight, cell.y);
        // Keep a stationary tail outside SU too. An animated row can change
        // color or text in place. Its identity only guides the margin, never
        // whether it is painted.
        while (scrollHeight > 0) {
          const i = scrollHeight - 1;
          const row = frame.rows[i] as SceneRow | undefined, old = previous!.rows[i];
          if (plainAt(i) !== plainBefore[i] && !(row?.animation && old?.messageId === row.messageId && old.line === row.line)) break;
          scrollHeight--;
        }
      }
      const count = scrollHeight - Math.abs(delta);
      let matches = 0, aligned = 0, stationary = 0;
      // Floating controls (the jump chip, the sticky message) stay where they are while the content moves: they never count against a scroll, and are repainted afterwards where they differ.
      const floating = (rows: readonly Row[], index: number) => Boolean((rows[index] as SceneRow | undefined)?.glow);
      for (let i = 0; i < count; i++) {
        const now = i + Math.max(0, -delta), then = i + Math.max(0, delta);
        const equal = plainAt(now) === plainBefore[then];
        if (equal || floating(frame.rows, now) || floating(previous!.rows, then)) matches++;
        if (streamScroll && equal) aligned++;
      }
      if (streamScroll && matches < count) {
        for (let i = 0; i < scrollHeight; i++) if (plainAt(i) === plainBefore[i]) stationary++;
      }
      if (count > 0 && (matches === count || (streamScroll && aligned > count / 2 && aligned > stationary + 1))) {
        scrolled = delta;
        reuseColumns = streamScroll;
        const moved = shifted.slice();
        if (delta > 0) moved.copyWithin(0, delta, scrollHeight).fill('', count, scrollHeight);
        else moved.copyWithin(-delta, 0, count).fill('', 0, -delta);
        shifted = moved;
      }
    }
    // Sixel pictures: any that moved, scrolled or lost a repainted row are blanked by repainting their rows (cell text overwrites pixels), then drawn again.
    const wanted = imageGraphics.active ? this.placements(frame) : [];
    const stale = scrolled !== 0 || !sameBase ? this.shown : this.shown.filter(spot => !wanted.some(want => sameSpot(want, spot)));
    const forced = new Set<number>();
    for (const spot of stale) for (let r = spot.y; r < spot.y + spot.rows; r++) forced.add(r);
    const perchBackgrounds = new Map<number, Array<{end: number; bg: string | undefined}>>();
    const backgroundAt = (x: number, y: number): string | undefined => {
      const row = this.displayedRows[y] as SceneRow | undefined;
      const lamp = y < frame.height ? lit?.rows[y] : undefined, span = lamp ? lamp.ink.length / 2 : 0;
      const page = (bg: string | undefined) => lamp && x < span && (bg === fillBg || bg === lamp.ground) ? hexOf(between(lamp.ink[x]!, lamp.ink[span + x]!)) : bg;
      if (!row) return y >= frame.height ? this.ink.bgAt(x, y) ?? fillBg : page(fillBg);
      let runs = perchBackgrounds.get(y);
      if (!runs) {
        let end = Math.max(0, row.gutterCols);
        runs = [{end, bg: fillBg}];
        for (const segment of presentedSegments(row, y, frame.selection, Boolean(row.hover?.foldId === hoveredFoldId && row.hover))) {
          end += stringWidth(segment.text);
          runs.push({end, bg: segment.bg ?? row.bg ?? fillBg});
        }
        perchBackgrounds.set(y, runs);
      }
      const run = runs.find(run => x < run.end);
      return page(run ? run.bg : fillBg);
    };
    const streamingActive = performance.now() - this.lastStreamAt < STREAM_ACTIVE_WINDOW_MS;
    const minPerchGap = streamingActive ? Math.max(STREAM_THEATER_MS, frame.perch?.frameMs ?? 100) : frame.perch?.frameMs ?? 0;
    const halfblockUnderlayDirty = this.perchCells.size > 0 && ((scrolled !== 0 && !reuseColumns) || !sameBase || [...this.perchCells.values()].some(cell =>
      this.ink.intersects(cell.y, cell.x, 1) || cell.y < lines.length && (forced.has(cell.y) || (oldCells?.[cell.y] && nextCells?.[cell.y]
        ? !rowCellsEqual(oldCells[cell.y]!, nextCells[cell.y]!)
        : ensureLine(cell.y) !== shifted[cell.y]))));
    const reusePerch = Boolean(
      frame.perch &&
      frame.perch === this.lastPerchRef &&
      !this.perchPendingEncode &&
      !halfblockUnderlayDirty &&
      this.clock - this.lastPerchAt < minPerchGap,
    );
    let perchCells: Map<string, PaintedCell>;
    let perchReady: {spot: Placed; data: string}[];
    let perchBusy: boolean;
    if (!frame.perch) {
      perchCells = new Map();
      perchReady = [];
      perchBusy = false;
      this.lastPerchRef = undefined;
      this.lastPerchAt = -Infinity;
      this.perchPendingEncode = false;
      this.perchReadyCache = [];
      this.lastPerchBusy = false;
    } else if (reusePerch) {
      perchCells = this.perchCells;
      perchReady = this.perchReadyCache;
      perchBusy = this.lastPerchBusy;
    } else {
      const perchStart = perf.active ? performance.now() : 0;
      const perch = frame.perch.animate(this.clock, frame.motion !== false, backgroundAt);
      if (perf.active) perf.recordRender('theater_perch', performance.now() - perchStart);
      const front = frame.perch.front;
      perchCells = new Map((perch.cells ?? []).filter(({y}) => !front || y < front.y || y >= front.y + front.height).map(({x, y, ...cell}) =>
        [`${y}:${x}`, {x, y, text: cell.text, style: styleOf(cell, palette.fg, fillBg)}]));
      let pendingEncode = false;
      perchReady = (perch.sprites ?? []).flatMap(spot => {
        const owner = spriteOwner(spot);
        const data = imageGraphics.encoded(spot.spec, 'theater-perch:' + owner);
        if (data !== undefined) return [{spot, data}];
        pendingEncode = true;
        const before = cachedPose(spot, this.perchSprites);
        const old = before && imageGraphics.cached(before.spec);
        return before && old !== undefined ? [{spot: before, data: old}] : [];
      });
      perchBusy = perch.busy;
      this.lastPerchRef = frame.perch;
      this.lastPerchAt = this.clock;
      this.perchPendingEncode = pendingEncode;
      this.perchReadyCache = perchReady;
      this.lastPerchBusy = perchBusy;
    }
    const perchSprites = perchReady.map(({spot}) => spot);
    // Scroller runs down to the bottom of the timeline viewport (`frame.height`, never composer rows) whether theater perch is on or off.
    const scrollerHeight = scroller ? Math.max(0, Math.min(frame.height, scroller.height ?? frame.height)) : 0;
    const prevScrollerHeight = this.displayedScrollerHeight;
    this.displayedScrollerHeight = scrollerHeight;
    const same = sameBase && prevScrollerHeight === scrollerHeight;
    if (!same) scrolled = 0;
    const scrollerStep = glowStep(this.scrollerState, Boolean(scroller?.hovered && scrollerHeight > 0), this.clock, frame.motion !== false);
    this.scrollerState = scrollerStep.state;
    if (scrollerStep.busy) this.glowBusy = true;
    let slideLevel = 1;
    const nextLensKey = scroller?.hovered && scrollerHeight > 0 ? scroller.lensKey : undefined;
    if (nextLensKey && this.lastScrollerLensKey && nextLensKey !== this.lastScrollerLensKey) {
      this.scrollerSlideState = {from: 0, to: 0, since: this.clock};
    }
    this.lastScrollerLensKey = nextLensKey;
    if (nextLensKey && this.scrollerSlideState) {
      const slideStep = glowStep(this.scrollerSlideState, true, this.clock, frame.motion !== false);
      this.scrollerSlideState = slideStep.busy ? slideStep.state : undefined;
      slideLevel = slideStep.level;
      if (slideStep.busy) this.glowBusy = true;
    } else if (!nextLensKey) {
      this.scrollerSlideState = undefined;
    }
    const scrollerPainted = scroller && scrollerHeight > 0 ? scroller.paint(scrollerStep.level, scrollerHeight, slideLevel) : undefined;
    const scrollerLines = scroller && scrollerHeight > 0 ? Array.from({length: scrollerHeight}, (_, index) => {
      const row = lit?.rows[index];
      return row ? encodeCells(litCells(scrollerPainted?.lines[index] ?? [], row, scroller.x, scroller.width, fillBg!, palette.fg)) : encodeSide(scrollerPainted?.lines[index], this.clock);
    }) : [];
    const scrollerOverlay = scrollerHeight > 0 ? scrollerPainted?.overlay : undefined;
    const scrollerOverlayLines = scrollerOverlay ? scrollerOverlay.lines.map(line => encodeSide(line, this.clock)) : undefined;
    const overlayRect = scrollerOverlay && scrollerOverlayLines
      ? {x: scrollerOverlay.x, y: scrollerOverlay.y, width: scrollerOverlay.width, height: scrollerOverlayLines.length}
      : undefined;
    // Restoring the text first erases the opaque pixels from the old pose and any departed labels.
    // The terminal scroll operation may have carried old overlays with the text.
    const damage = (y: number) => {
      forced.add(y);
      if (scrolled && y < scrollHeight && y - scrolled >= 0 && y - scrolled < scrollHeight) forced.add(y - scrolled);
    };
    // Ink has already written its own new text. Only restore vacated spans, and only redraw
    // overlays touched by Ink or that restoration. History damage still goes through the row model.
    const vacated = new Map<number, {left: number; right: number}>();
    const rowDamage = new Map<number, {left: number; right: number}>();
    // One bit of damage per start cell, not a bounding box: water changing on either
    // side of a stationary pet must not cause its Sixel to be sent again.
    const startDamage = new Map<number, Uint8Array>();
    const uncover = (y: number, x: number, width: number) => {
      if (same && !scrolled && oldCells?.[y] && nextCells?.[y] && x >= 0 && x + width <= frame.width) {
        const mask = startDamage.get(y) ?? new Uint8Array(frame.width);
        mask.fill(1, x, x + width);
        startDamage.set(y, mask);
        return;
      }
      if (y < frame.height) {damage(y); return;}
      const span = vacated.get(y);
      if (span) {span.left = Math.min(span.left, x); span.right = Math.max(span.right, x + width);}
      else vacated.set(y, {left: x, right: x + width});
    };
    // Restore the old footprint from the timeline, including any rows carried away by SU/SD.
    const panes = panesOf(frame), before = panesOf(previous), overhang: string[] = [], sideDamage = new Set<number>();
    const over = (x: number, y: number, width: number) => panes.some(pane => pane && x >= pane.x && x + width <= pane.x + pane.width && y >= pane.y && y < pane.y + pane.height);
    const movedPanes = before.map((old, slot) => {
      const pane = panes[slot];
      return !!old && (old.x !== pane?.x || old.y !== pane.y || old.width !== pane.width || old.height !== pane.height);
    });
    for (const [slot, old] of before.entries()) if (old && (scrolled || movedPanes[slot])) for (let y = old.y; y < old.y + old.height; y++) {
      if (y < frame.height || movedPanes[slot]) uncover(y, old.x, old.width);
      if (!movedPanes[slot]) continue;
      if (side && y < sideLines.length && old.x + old.width > side.x) sideDamage.add(y);
    }
    // A sheet reaches the edge of the screen, past the columns history repaints. What it leaves there goes back to Ink or to the page, also after the model of the screen was dropped.
    const reach = new Map<number, {readonly from: number; readonly to: number}>();
    for (const pane of panes) if (pane) for (let y = pane.y; y < pane.y + pane.height; y++) {
      const known = reach.get(y); reach.set(y, {from: Math.min(pane.x, known?.from ?? pane.x), to: Math.max(pane.x + pane.width, known?.to ?? 0)});
    }
    for (const [y, {from: left, to}] of this.reach) {
      // Below the conversation the rows are Ink's: with the model they were lost whole.
      const from = !previous && y >= frame.height ? left : Math.max(reach.get(y)?.to ?? 0, side && y < sideLines.length ? side.x + side.width : paneSpan);
      if (from >= to || !previous && y >= frame.height && reach.has(y)) continue;
      overhang.push(this.ink.has(y) ? this.ink.paintRow(y, to, reset, clearBg, from, to) : `\x1b[${y + 1};${from + 1}H${reset}${clearBg}${' '.repeat(to - from)}${reset}`);
    }
    this.reach = reach;
    for (const [key, before] of this.perchCells) {
      if ((scrolled && !reuseColumns) || !perchCells.has(key)) uncover(before.y, before.x, glyphWidth(before.text));
      if (before.y < frame.height && this.ink.intersects(before.y, before.x, 1)) damage(before.y);
    }
    for (const before of this.perchSprites) {
      const moved = scrolled || !perchSprites.some(spot => samePixels(spot, before));
      for (const y of spriteRows(before)) {
        if (moved) uncover(y, before.x, before.cols);
        if (y < frame.height && this.ink.intersects(y, before.x, before.cols)) damage(y);
      }
    }
    const prevOverlay = this.previousScrollerOverlay;
    const overlaySame = Boolean(
      prevOverlay && scrollerOverlay && scrollerOverlayLines &&
      prevOverlay.x === scrollerOverlay.x && prevOverlay.y === scrollerOverlay.y &&
      prevOverlay.width === scrollerOverlay.width && prevOverlay.height === scrollerOverlayLines.length &&
      prevOverlay.lines.every((line, idx) => line === scrollerOverlayLines[idx]),
    );
    if (prevOverlay && (scrolled !== 0 || !same || !overlaySame)) {
      for (let r = prevOverlay.y; r < prevOverlay.y + prevOverlay.height; r++) {
        if (r >= 0 && r < frame.height) damage(r);
      }
    }
    // If an active scroller preview card covers any previously shown Sixel thumbnail, blank its rows first so pixels never peek around or tear.
    if (overlayRect && !overlaySame) {
      for (const spot of this.shown) {
        if (rectIntersects(spot, overlayRect)) {
          for (let r = spot.y; r < spot.y + spot.rows; r++) if (r >= 0 && r < frame.height) damage(r);
        }
      }
    }
    const repainted = new Set<number>();
    const chunks: string[] = overhang;
    const oldBand = previous?.band, band = frame.band;
    if (oldBand && (oldBand.y !== band?.y || oldBand.width !== band.width || oldBand.height !== band.height)) {
      chunks.push(clearBand(oldBand, clearBg));
      this.panelLines = []; this.bandLines = []; this.bandShown = [];
    }
    if (scrolled) {
      // Some terminals (xterm.js among them) bring new rows in on their own ground, not on the colour in use. Fill them whole: no part of the frame owns the gaps between its columns.
      const first = scrolled > 0 ? scrollHeight - scrolled : 0;
      const fresh = clearBg ? Array.from({length: Math.abs(scrolled)}, (_, i) => `\x1b[${first + i + 1};1H\x1b[2K`).join('') : '';
      chunks.push(reset + clearBg + `\x1b[1;${scrollHeight}r\x1b[${Math.abs(scrolled)}${scrolled > 0 ? 'S' : 'T'}\x1b[r` + fresh + reset);
    }
    const marks = reuseColumns && scrolled && scroller && !scrollerOverlay && !perchSprites.length &&
      scroller.x >= frame.width && (!side || side.x >= scroller.x + scroller.width)
      ? scrollerPatches(scroller.x, scroller.width) : undefined;
    // Transparent Sixel sits on the water we actually sent, not on the next
    // wave. Keep that physical cell in the diff baseline until the pose or
    // content changes. A stopped animation then catches up without a new tick.
    // Light over the conversation is let through every so often: it moves for as long as somebody works.
    const still = arrival ? this.startBusy && previous?.startSurface === frame.startSurface : this.lightTick > 0 && this.clock - this.lightHeld < 4 * this.lightTick;
    if (!arrival && !still) this.lightHeld = this.clock;
    if (same && !scrolled && oldCells && nextCells && still && frame.motion !== false && terminalFocus() !== false &&
        !panes.some(Boolean) && !scrollerOverlay && !this.shown.length) {
      poses: for (const spot of perchSprites) {
        if (!spot.spec.transparent || !this.perchSprites.some(old => samePixels(spot, old))) continue;
        const left = Math.max(0, spot.x), right = Math.min(frame.width, spot.x + spot.cols);
        const top = Math.max(0, spot.y), bottom = Math.min(frame.height, spot.y + spot.rows);
        for (let y = top; y < bottom; y++) {
          const mask = startDamage.get(y);
          if (forced.has(y) || this.ink.intersects(y, left, right - left)) continue poses;
          if (!oldCells[y] !== !nextCells[y]) continue poses;
          if (nextCells[y]) for (let x = left; x < right; x++) {
            const before = oldCells[y]![x]!, after = nextCells[y]![x]!;
            if (mask?.[x] || (!sameCell(before, after) && (!isWater(before.text) || !isWater(after.text)))) continue poses;
          }
        }
        for (let y = top; y < bottom; y++) {
          if (!nextCells[y]) continue;
          // Lit rows are remembered between frames, so they are changed in a copy.
          if (lit) nextCells[y] = nextCells[y]!.slice();
          for (let x = left; x < right; x++) nextCells[y]![x] = oldCells[y]![x]!;
        }
      }
    }
    // What a pane went on covering since the last frame is not drawn beneath it. Once the pane moves or goes, `uncover` brings those cells back.
    const hidden = panes.filter((pane, slot): pane is PlanePane => !!pane && !!before[slot] && !movedPanes[slot]);
    const water = new Map<number | string, PaintRun>(), bleed = arrival && !side && !scroller ? frame.bleed ?? 0 : 0;
    let paintedRows = 0;
    // Columns beside the conversation that nothing else draws in: up to a docked sidebar, and to the edge of the screen.
    const screenSpan = side ? side.x + side.width : paneSpan;
    const strips = light ? [[paneSpan, Math.min(light.width, side?.x ?? Infinity)], ...side ? [[screenSpan, light.span ?? light.width]] : []].filter(([from, to]) => from! < to!) as [number, number][] : [];
    const blank = strips.map(([from, to]) => `\x1b[${from + 1}G${reset}${clearBg}${' '.repeat(to - from)}`).join('');
    const tail = blank ? Array.from({length: frame.height}, (_, i) => {
      const row = lit?.rows[i], parts = row ? strips.map(([from, to]) => ({from, cells: litCells([], row, from, to - from, fillBg!, palette.fg)})) : [];
      return parts.some(({cells}) => cells.some(cell => cell.text !== ' ' || !cell.style.endsWith(clearBg))) ? parts.map(({from, cells}) => `\x1b[${from + 1}G${reset}${encodeCells(cells)}`).join('') : blank;
    }) : [];
    for (let i = 0; i < Math.max(lines.length, sideLines.length); i++) {
      const rowHasScroller = scroller !== undefined && i < scrollerHeight;
      // Compare with the row SU actually moved here. Newly exposed rows
      // have no source and must be painted even when the sidebar is static.
      const moved = scrolled !== 0 && i < scrollHeight;
      const source = moved ? i + scrolled : i;
      const repaintColumns = !same || (moved && (!reuseColumns || source >= scrollHeight));
      const scrollerDirty = rowHasScroller && (repaintColumns || forced.has(i) || scrollerLines[i] !== this.previousScroller[source]);
      const sideDirty = side !== undefined && (repaintColumns || sideDamage.has(i) || sideLines[i] !== this.previousSide[source]);
      const canCellDiff = Boolean(same && !moved && !forced.has(i) && oldCells?.[i] && nextCells?.[i] && !scrollerOverlay && !this.shown.length);
      // A newly exposed blank row has already been cleared by SU/SD.
      const historyDirty = i < lines.length && (
        canCellDiff
          ? (startDamage.has(i) || !rowCellsEqual(oldCells![i]!, nextCells![i]!))
          : (ensureLine(i), !(same && lines[i] === shifted[i]) || forced.has(i) || startDamage.has(i))
      );
      // Paint the canvas fill explicitly. On rows where the scroller draws, pad up to `scroller.x`; on rows below `scrollerHeight` (e.g., theater perch rows), pad across full `paneSpan` so moving Sixel sprites in columns `scroller.x..paneSpan-1` are completely erased.
      // Batch disconnected runs by exact style across the whole picture. Only
      // write complete graphemes, even when just their second cell was covered.
      if (historyDirty && canCellDiff) {
        const before = oldCells![i]!, after = nextCells![i]!;
        const mask = startDamage.get(i) ?? new Uint8Array(frame.width);
        const cover = hidden.find(pane => i >= pane.y && i < pane.y + pane.height), hideFrom = cover?.x ?? Infinity, hideTo = cover ? cover.x + cover.width : 0;
        startDamage.set(i, mask);
        for (let x = 0; x < after.length; x++) {
          const cell = after[x]!;
          if (before[x] === cell && !mask[x] && cell.pair !== undefined) continue;
          if (x >= hideFrom && x + (cell.pair === undefined ? glyphWidth(cell.text || ' ') : 1) <= hideTo && !mask[x]) continue;
          if (!cell.text || (sameCell(before[x], cell) && !mask[x] && !(after[x + 1]?.text === '' && mask[x + 1]))) continue;
          const key = cell.pair ?? cell.style;
          let group = water.get(key);
          if (!group) {group = {text: '', row: -1, end: -1, sent: false}; water.set(key, group);}
          if (group.row !== i) group.text += `\x1b[${i + 1};${x + 1}H`;
          else if (group.end !== x) group.text += moveRight(group.end, x);
          group.text += bleed && x === frame.width - 1 && isWater(cell.text) ? cell.text.repeat(1 + bleed) : cell.text;
          group.row = i;
          group.end = x + (cell.pair === undefined ? glyphWidth(cell.text) : 1);
          mask[x] = 1;
          if (group.end > x + 1) mask.fill(1, x + 1, group.end);
        }
      }
      const patch = historyDirty && !canCellDiff && same && !moved && !forced.has(i) && !scrollerOverlay &&
        !this.shown.length && !this.overlayShown && !perchSprites.length && rowPatch(shifted[i]!, lines[i]!);
      if (patch) {
        chunks.push(`\x1b[${i + 1};${patch.left + 1}H${patch.ansi}`);
        rowDamage.set(i, patch);
      } else if (historyDirty && !canCellDiff) {
        repainted.add(i);
        if (side || scroller || fillBg) {
          const used = stringWidth(lines[i]!.replace(/\x1b\[[\d;]*m/g, ''));
          const clearTo = rowHasScroller ? scroller!.x : (side?.x ?? paneSpan);
          const pad = Math.max(0, clearTo - used);
          chunks.push(`\x1b[${i + 1};1H${reset}${lines[i]}${reset}${clearBg}${' '.repeat(pad)}${reset}`);
        } else {
          chunks.push(`\x1b[${i + 1};1H${reset}${clearBg}\x1b[2K${lines[i]}${reset}`);
        }
        const last = bleed ? nextCells?.[i]?.[frame.width - 1] : undefined;
        if (last && isWater(last.text)) chunks.push(`\x1b[${i + 1};${frame.width + 1}H${reset}${last.style}${last.text.repeat(bleed)}${reset}`);
      }
      const mark = scrollerDirty && moved && !repaintColumns && !forced.has(i) &&
        marks?.add(i, this.previousScroller[source]!, scrollerLines[i]!);
      if (scrollerDirty && scroller && panes.some(pane => pane && pane.x + pane.width > scroller.x)) repainted.add(i);
      if (scrollerDirty && scroller && !mark) {
        const scrollerUsed = stringWidth(scrollerLines[i]!.replace(/\x1b\[[\d;]*m/g, ''));
        const scrollerPad = Math.max(0, scroller.width - scrollerUsed);
        chunks.push(`\x1b[${i + 1};${scroller.x + 1}H${reset}${scrollerLines[i]}${scrollerPad ? clearBg + ' '.repeat(scrollerPad) : ''}${reset}`);
        // If any Sixel sprite (e.g. a dragged critter or timeline thumbnail) overlaps these scroller cells on row `i`, mark the row repainted so the sprite redraws cleanly without vertical tearing.
        if (perchReady.some(({spot}) => cellSpanIntersects(spot, scroller.x, scroller.width, i)) ||
            this.shown.some(spot => cellSpanIntersects(spot, scroller.x, scroller.width, i))) {
          repainted.add(i);
        }
      }
      if (sideDirty && side) {
        const sideUsed = stringWidth(sideLines[i]!.replace(/\x1b\[[\d;]*m/g, ''));
        const sidePad = Math.max(0, side.width - sideUsed);
        chunks.push(`\x1b[${i + 1};${side.x + 1}H${reset}${sideLines[i]}${sidePad ? clearBg + ' '.repeat(sidePad) : ''}${reset}`);
      }
      if (historyDirty || scrollerDirty || sideDirty) paintedRows++;
      if (tail[i] && (!previous || tail[i] !== this.previousTail[source] || moved && source >= scrollHeight || historyDirty && !canCellDiff && !patch)) chunks.push(`\x1b[${i + 1};1H${tail[i]}${reset}`);
    }
    paintStartRuns(water, chunks);
    if (water.size) chunks.push(reset);
    marks?.paint(chunks);
    if (scrollerOverlay && scrollerOverlayLines) {
      for (let j = 0; j < scrollerOverlayLines.length; j++) {
        const y = scrollerOverlay.y + j;
        if (y < 0 || y >= scrollerHeight) continue;
        if (repainted.has(y) || !overlaySame || scrolled !== 0 || !same) {
          if (panes.some(pane => pane && pane.x < scrollerOverlay.x + scrollerOverlay.width && pane.x + pane.width > scrollerOverlay.x)) repainted.add(y);
          chunks.push(`\x1b[${y + 1};${scrollerOverlay.x + 1}H${reset}${scrollerOverlayLines[j]}${reset}`);
        }
      }
    }
    this.previous = frame; this.previousLines = lines; this.previousPlain = plain; this.previousTail = tail; this.previousSide = sideLines; this.previousScroller = scrollerLines;
    this.previousScrollerOverlay = scrollerOverlay && scrollerOverlayLines
      ? {x: scrollerOverlay.x, y: scrollerOverlay.y, width: scrollerOverlay.width, height: scrollerOverlayLines.length, lines: scrollerOverlayLines}
      : undefined;
    const kept = this.shown.filter(spot =>
      !stale.includes(spot) &&
      (!overlayRect || !rectIntersects(spot, overlayRect)) &&
      ![...repainted].some(row => row >= spot.y && row < spot.y + spot.rows),
    );
    // A scrolling timeline keeps its half blocks; pixels are drawn once the frame has been still for a moment.
    if (scrolled !== 0 || (previous && previous.start !== frame.start)) this.thumbSettleAt = performance.now() + SETTLE_MS;
    const waiting = performance.now() < this.thumbSettleAt;
    for (const want of wanted) {
      if (overlayRect && rectIntersects(want, overlayRect)) continue;
      if (kept.some(spot => sameSpot(spot, want))) continue;
      if (waiting) {
        if (!this.thumbTimer) {this.thumbTimer = setTimeout(() => {this.thumbTimer = undefined; this.flush();}, this.thumbSettleAt - performance.now() + 1); this.thumbTimer.unref?.();}
        continue;
      }
      const data = imageGraphics.encoded(want.spec);
      if (data === undefined) continue; // the half blocks stay until the worker has it
      chunks.push(`\x1b[${want.y + 1};${want.x + 1}H${reset}${data}`);
      kept.push(want);
      for (const y of spriteRows(want)) repainted.add(y);
    }
    this.shown = kept;
    this.bandBusy = perchBusy;
    if (band) this.paintBand(band, frame.motion !== false, chunks);
    // Rows below the timeline belong to Ink (docked menu, pending list, the hairline): a critter that leaves them restores the cells
    // Ink drew there, and the hairline keeps its current colour.
    const rule = frame.perch?.rule ?? previous?.perch?.rule;
    if (vacated.size) {
      const inkSpan = side?.x ?? paneSpan;
      for (const [y, span] of vacated) {
        if (band && y >= band.y && y < band.y + band.height) continue;
        const right = Math.min(span.right, inkSpan);
        if (span.left >= right) continue;
        if (rule && y === rule.y) {
          if (this.ink.edgeCell(y, span.left) === undefined) {
            chunks.push(this.restoreRule(rule, inkSpan, fillBg));
            repainted.add(y);
          } else chunks.push(this.restoreRule(rule, inkSpan, fillBg, span.left, right));
        } else if (this.ink.has(y)) {
          chunks.push(this.ink.paintRow(y, inkSpan, reset, clearBg, span.left, right));
          // A wide glyph at either boundary can extend one cell beyond the vacated span.
          span.left--; span.right++;
        }
      }
    }
    this.paintEdge(lightEdge, screenSpan, lightEdge ? lightEdge.colors.length / 2 : 0, startDamage, chunks, clearBg);
    const overwritten = (y: number, x: number, width: number) => {
      const span = vacated.get(y) ?? rowDamage.get(y);
      const mask = startDamage.get(y);
      if (mask) for (let col = x; col < x + width; col++) if (mask[col]) return true;
      return repainted.has(y) || this.ink.intersects(y, x, width) || !!span && x < span.right && x + width > span.left;
    };
    let cursorX = -1, cursorY = -1, style = '';
    for (const [key, cell] of perchCells) {
      const width = glyphWidth(cell.text);
      if (!overwritten(cell.y, cell.x, width) && sameCell(this.perchCells.get(key), cell)) continue;
      if (over(cell.x, cell.y, width)) continue;
      if (cursorY !== cell.y || cursorX !== cell.x) chunks.push(`\x1b[${cell.y + 1};${cell.x + 1}H`);
      if (style !== cell.style) {chunks.push(cell.style); style = cell.style;}
      chunks.push(cell.text);
      cursorX = cell.x + width;
      cursorY = cell.y;
    }
    const front = frame.perch?.front, oldFront = previous?.perch?.front;
    const frontMoved = front?.y !== oldFront?.y || front?.height !== oldFront?.height;
    const perchDrawn: Placed[] = [];
    for (const [i, {spot, data}] of perchReady.entries()) {
      if (frontMoved || spriteRows(spot).some(y => overwritten(y, spot.x, spot.cols)) || spriteNeedsPaint(spot, i, this.perchSprites, perchSprites, perchDrawn)) {
        chunks.push(`\x1b[${spot.y + 1};${spot.x + 1}H${reset}${data}`);
        perchDrawn.push(spot);
      }
    }
    // A sprite is one picture and cannot be cut at a row, so what stands in front of it is written again on top.
    if (front) for (const spot of perchDrawn) for (const y of spriteRows(spot)) {
      if (y < front.y || y >= front.y + front.height) continue;
      const left = Math.max(0, spot.x), right = Math.min(side?.x ?? paneSpan, spot.x + spot.cols);
      if (left >= right) continue;
      chunks.push(rule && y === rule.y ? this.restoreRule(rule, side?.x ?? paneSpan, fillBg, left, right)
        : this.ink.paintRow(y, side?.x ?? paneSpan, reset, clearBg, left, right));
    }
    let whole = !arrival;
    this.glass = panes.map((pane, slot) => {
      if (!pane) return undefined;
      const known = this.glass[slot], backdrop = known && sameBase ? known.backdrop : new PlaneBackdrop(paneSpan, frame.height);
      const {light} = pane, step = light && glowStep(known?.id === light.id ? known.light : undefined, light.on, this.clock, frame.motion !== false, light.ms, true);
      if (step?.busy) this.glowBusy = true;
      // Only the tray lies on rows the conversation does not reach by itself.
      const past = slot ? 0 : pane.y + pane.height - frame.height;
      const hidden = past > 0 && !arrival && frame.below ? frame.below(past).map(row => decorateRow(row, this.clock, false)) : [];
      const under = Array.from({length: Math.max(hidden.length, slot ? 0 : Math.min(past, this.lightBelow?.length ?? 0))}, (_, index) => {
        const row = hidden[index], y = frame.height + index, ink = this.lightBelow?.[index];
        return ink ? encodeCells(litCells(row ? groundedSegments(row, y, null, false, 0, fillBg!) : [], {ink}, 0, frame.width, fillBg!, palette.fg)) : encodeRow(row!, y, null, frame.width);
      });
      const level = step?.level ?? 0;
      // Over the sea of the start page the light in a pane may lag a little behind: through frost nobody sees it, and the blur costs more than the sea.
      const held = arrival && this.startBusy && known && sameBase && known.pane === pane && known.level === level && this.clock - known.at < GLASS_MS;
      if (!held && !whole) {whole = true; for (let i = 0; i < frame.height; i++) ensureLine(i);}
      const painted = held ? known.lines : backdrop.render(pane, level, under, lines, this.ink, {x: scroller?.x ?? frame.width, lines: scrollerLines}, fillBg, perchCells, perchSprites, row => {
        const text = clipEncoded(encodeSide(row, this.clock), pane.width);
        return text + clearBg + ' '.repeat(Math.max(0, pane.width - stringWidth(text.replace(sgr, '')))) + reset;
      });
      for (const [index, line] of painted.entries()) {
        const y = pane.y + index;
        if (!before[slot] || movedPanes[slot] || scrolled && y < frame.height || line !== known?.lines[index] || overwritten(y, pane.x, pane.width) ||
          perchDrawn.some(spot => cellSpanIntersects(spot, pane.x, pane.width, y))) {
          chunks.push(`\x1b[${y + 1};${pane.x + 1}H${reset}${line}`);
        }
      }
      return {backdrop, lines: painted, light: step?.state, id: light?.id, pane, level, at: held ? known.at : this.clock};
    });
    this.ink.endFrame();
    this.perchCells = perchCells;
    this.perchSprites = perchSprites;
    if (chunks.length || this.pendingErase) {
      // DEC save/restore preserves Ink's composer cursor (including pending wrap); margins are always reset.
      const text = '\x1b[?2026h\x1b7' + chunks.join('') + reset + '\x1b8\x1b[?2026l';
      const bytes = perf.active ? Buffer.byteLength(this.pendingErase) + Buffer.byteLength(text) : 0;
      const writing = perf.active ? performance.now() : 0;
      this.write(text);
      this.lastPaint = performance.now();
      const renderTime = this.lastPaint - began;
      if (perf.active) perf.recordRender('plane_flush', renderTime, {paintedRows, scrolled, writeMs: this.lastPaint - writing, bytes});
      this.onFrame?.({renderTime, scrolled, paintedRows});
    }
    this.armAnimation();
  }
}
