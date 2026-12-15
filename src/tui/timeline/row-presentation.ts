import {displayWidth as stringWidth, segmenter as glyphs} from '../terminal/text.js';
import type {Step} from '../../runtime/contracts.js';
import {stepElapsed} from '../../runtime/steps.js';
import {stepIcon, thinkingDuration, stepStatus, subtitleClock, swarmElapsed} from '../appearance/animation.js';
import {briefCheckClock} from './live-status.js';
import {mixHex, quietRail, QUIET_RAIL} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {hoverStyle} from '../appearance/hover.js';
import {patchRow, TOOL_MARK, type SceneRow, type SceneSegment} from './scene.js';
import {rowSelectionBounds, sliceRowText, type Row, type SelectionRange} from './viewport.js';


/** The two rail columns of a row: the speaker glyph (bold, full color) on a turn header, otherwise the quiet `│ `. Always exactly two cells. */
/** Share of the speaker colour a quiet rail keeps while the timeline is the focused region (it is `QUIET_RAIL` otherwise). */
export const FOCUSED_RAIL = 0.85;
/** `focus` is the timeline region's eased focus level 0..1: it lifts the quiet `│ ` rails toward the speaker colour. */
export function railCell(row: Row, focus = 0): SceneSegment {
  if (row.railGlyph) {
    const glyph = glyphs.segment(row.railGlyph)[Symbol.iterator]().next().value?.segment ?? '│';
    return {text: glyph + ' '.repeat(Math.max(0, 2 - stringWidth(glyph))), color: row.railColor, bold: true};
  }
  return {text: '│ ', color: row.railColor ? focus > 0 ? mixHex(row.railColor, palette.bg, QUIET_RAIL + (FOCUSED_RAIL - QUIET_RAIL) * focus) : quietRail(row.railColor) : row.railColor};
}

export function rowSegments(row: SceneRow, isHovered = false): readonly SceneSegment[] {
  let segments = row.segments;
  if (!segments || !segments.length) {
    const color = row.color ?? (row.tone === 'header' ? row.railColor : row.tone === 'direction' ? palette.muted : palette.fg);
    segments = [...row.prefixSegments ?? [], {text: row.text, color, ...(row.bg ? {bg: row.bg} : {}), bold: row.tone === 'header', italic: row.tone === 'direction'}, ...row.suffixSegments ?? []];
  }
  if (row.band || row.ownHover) return segments;
  const highlight = row.hoverColor ?? row.railColor;
  if (isHovered && highlight) {
    return segments.map(s => (!s.color || s.color === palette.muted ? {...s, ...hoverStyle(true, highlight)} : s));
  }
  return segments;
}
function transform(segments: readonly SceneSegment[], fn: (glyph: SceneSegment, column: number) => SceneSegment): SceneSegment[] {
  const result: SceneSegment[] = [];
  let column = 0;
  for (const segment of segments) for (const {segment: text} of glyphs.segment(segment.text)) {
    const value = fn({...segment, text}, column), previous = result.at(-1);
    if (previous && previous.color === value.color && previous.bg === value.bg && previous.bold === value.bold && previous.italic === value.italic && previous.underline === value.underline && previous.selectionKey === value.selectionKey) result[result.length - 1] = {...previous, text: previous.text + value.text};
    else result.push(value);
    column += Math.max(1, stringWidth(text));
  }
  return result;
}
const decoratedCache = new WeakMap<Row, {animNow: number; motion: boolean; decorated: SceneRow}>();

function extractToolWordLength(text: string): number {
  const clean = text.trim();
  if (clean.startsWith('Thinking')) return clean.startsWith('Thinking...') ? 11 : 8;
  const match = /^([a-zA-Z0-9_]+)/.exec(clean);
  return match ? match[1]!.length : clean.length;
}

function dshShimmerLuster(offset: number, wordLength: number, now: number, stepMs = 60): number {
  const windowSize = 8;
  const cycle = Math.max(wordLength + 14, 20);
  const glimmerStart = (Math.floor(now / stepMs) % cycle) - 7;
  const inBeam = offset >= glimmerStart && offset < glimmerStart + windowSize;
  if (!inBeam) return 0;
  const center = glimmerStart + windowSize / 2;
  const dist = Math.abs(offset - center) / (windowSize / 2);
  return Math.max(0, 1 - dist * dist);
}

/** Color and fixed-size slots only: no layout or runtime publication on a clock tick. */
export function decorateRow(raw: Row, now: number, motion = true): SceneRow {
  const row = raw as SceneRow, animation = row.animation;
  if (!animation) return row;
  const running = animation.step?.state === 'running';
  const activeActor = Boolean(animation.active);
  const clocked = animation.clockStart !== undefined;
  if (!running && !activeActor) return row;
  if (!motion && !running && !clocked) return row;

  const animNow = Math.floor(now / 100) * 100;
  const cached = decoratedCache.get(raw);
  if (cached && cached.animNow === animNow && cached.motion === motion) {
    return cached.decorated;
  }

  const status = animation.step && running ? animation.thinking ? thinkingDuration(animation.step, now) : stepStatus(animation.step, now).trim().slice(0, 7) : '';
  const base = rowSegments(row);
  const mappedCells = new Map(row.selectionCells?.map(cell => [cell.column, cell]));
  const actorColor = animation.actorColor ?? palette.accent;
  const isWorking = (running && animation.thinking) || activeActor;
  const isRunningTool = running && !animation.thinking;

  const titleSegment = base.find(s => s.selectionKey?.endsWith(':title'));
  const titleText = titleSegment?.text ?? '';
  const toolWordLen = isRunningTool || (running && animation.thinking) ? extractToolWordLength(titleText) : 0;
  const frame = Math.floor(now / 200);
  const highlightColor = mixHex(palette.fg, actorColor, 0.85);


  const liveText = animation.live ? base.find(s => s.selectionKey?.endsWith(':live'))?.text ?? '' : '';
  const liveWordLen = liveText ? extractToolWordLength(liveText) : 0;
  const segments = transform(base, (segment, column) => {
    const cell = mappedCells.get(column);
    // A folded actor card's running activity shimmers on its first word exactly like the card's own running row.
    if (liveWordLen && motion && !animation.highlighted && cell?.key.endsWith(':live') && cell.offset < liveWordLen) {
      const luster = dshShimmerLuster(cell.offset, liveWordLen, now);
      segment = {...segment, color: mixHex(animation.actorColor ?? palette.accent, palette.fg, luster), bold: luster > 0.35};
    }
    if (running && cell?.key.endsWith(':status') && cell.offset < status.length)
      segment = {...segment, text: status[cell.offset] ?? segment.text};
    if (running && animation.step && /:swarm_icon$/.test(cell?.key ?? '') && cell?.offset === 0) segment = {...segment, text: stepIcon(animation.step, now, motion, animation.frames), color: actorColor};
    if (clocked && cell?.key.endsWith(':subtitle_time')) segment = {...segment, text: subtitleClock(now - animation.clockStart!)[cell.offset] ?? ' '};
    if (clocked && cell?.key.endsWith(':brief_time')) segment = {...segment, text: briefCheckClock(now - animation.clockStart!)[cell.offset] ?? ' '};
    if (running && animation.step && /:swarm_time$/.test(cell?.key ?? '')) segment = {...segment, text: swarmElapsed(stepElapsed(animation.step, now))[cell?.offset ?? 0] ?? ' '};
    if (isWorking && cell?.key.endsWith(':icon') && cell.offset === 0) {
      if (!activeActor || !animation.open) {
        segment = {...segment, text: stepIcon(animation.step ?? ({state: 'running'} as Step), now, motion, animation.frames), color: actorColor};
      }
    } else if (isRunningTool && cell?.key.endsWith(':icon') && cell.offset === 0) {
      // Breath: the running ▮ rises and falls between muted and the role color on a 2 s cycle of 200 ms frames.
      segment = {...segment, text: TOOL_MARK, color: motion ? mixHex(palette.muted, actorColor, (Math.sin(frame * Math.PI / 5) + 1) / 2) : mixHex(palette.muted, actorColor, 0.5)};
    }
    if (running && (isRunningTool || animation.thinking) && cell?.key.endsWith(':title')) {
      if (animation.highlighted) {
        // Keep hover highlight color
      } else if (motion && cell.offset < toolWordLen) {
        const luster = dshShimmerLuster(cell.offset, toolWordLen, now);
        segment = {...segment, color: mixHex(actorColor, palette.fg, luster), bold: luster > 0.35};
      } else {
        segment = {...segment, color: palette.fg};
      }
    }
    return segment;
  });
  const decorated = patchRow(row, {segments, displayText: segments.map(segment => segment.text).join('')});
  decoratedCache.set(raw, {animNow, motion, decorated});
  return decorated;
}
/** Whether a row's chat-block band is painted now: only while the block is open (hovering never paints a background). */
export const bandActive = (row: SceneRow, _isHovered = false): boolean => Boolean(row.band?.open);

/** The band's columns of `segments` take its colour; a row shorter than the band is padded to its end. */
function paintBand(segments: readonly SceneSegment[], band: NonNullable<SceneRow['band']>): SceneSegment[] {
  const out: SceneSegment[] = [];
  let column = 0;
  for (const segment of segments) {
    const width = stringWidth(segment.text);
    if (column + width <= band.from || column >= band.to) out.push(segment);
    else {
      const parts = sliceRowText(segment.text, band.from - column, band.to - column);
      out.push(...[{...segment, text: parts.before}, {...segment, text: parts.selected, bg: band.color}, {...segment, text: parts.after}].filter(part => part.text));
    }
    column += width;
  }
  if (column < band.to) out.push({text: ' '.repeat(band.to - Math.max(column, band.from)), bg: band.color});
  return out;
}

// Never emit SGR inside a grapheme. Two separately styled halves of a ZWJ
// emoji can otherwise occupy four cells while the row reserves only two.
// The first code point owns the style of the whole cluster.
function wholeGlyphs(segments: readonly SceneSegment[]): readonly SceneSegment[] {
  if (segments.length < 2 || !segments.some((part, i) => i > 0 && part.text.charCodeAt(0) > 127)) return segments;
  const text = segments.map(part => part.text).join('');
  const parts = glyphs.segment(text);
  let offset = 0, start = 0, result: SceneSegment[] | undefined;
  for (const [i, part] of segments.entries()) {
    offset += part.text.length;
    if (offset <= start) continue;
    const cluster = offset < text.length ? parts.containing(offset) : undefined;
    const end = cluster && cluster.index < offset ? cluster.index + cluster.segment.length : offset;
    if (end !== offset && !result) result = segments.slice(0, i);
    if (result) result.push(end - start === part.text.length && end === offset ? part : {...part, text: text.slice(start, end)});
    start = end;
  }
  return result ?? segments;
}

export function presentedSegments(row: SceneRow, index: number, selection: SelectionRange | null, isHovered = false): readonly SceneSegment[] {
  const bounds = rowSelectionBounds(row, index, selection);
  const segments = wholeGlyphs(bandActive(row, isHovered) ? paintBand(rowSegments(row, isHovered), row.band!) : rowSegments(row, isHovered));
  if (!bounds) return row.turnMargin ? [...segments, ...row.turnMargin] : segments;
  let column = 0;
  const selected = segments.flatMap(segment => {
    const parts = sliceRowText(segment.text, Math.max(0, bounds[0] - column), Math.max(0, bounds[1] - column));
    column += stringWidth(segment.text);
    return [{...segment, text: parts.before}, {...segment, text: parts.selected, color: palette.selectionFg, bg: palette.selectionBg}, {...segment, text: parts.after}].filter(part => part.text);
  });
  return row.turnMargin ? [...selected, ...row.turnMargin] : selected;
}
