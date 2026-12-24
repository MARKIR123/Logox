/**
 * Retro Modern's rows outside an exchange block: what the person says, what the window's owner says, and the two quiet one-line notes (system news, a received
 * report). Only the person's words have a background, so it is the one thing found at a glance when scrolling back. No row draws a rail.
 */
import type {ImageAttachment} from '../../context/images.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {tideFrame} from '../appearance/animation.js';
import {palette} from '../appearance/theme.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import {pushImageProse} from '../timeline/image-links.js';
import {patchRow, type FrameWrap, type RowBuilder, type SceneRow, type SceneSegment} from '../timeline/scene.js';
import {blockBand, readable} from './block.js';
import {dressProse} from './prose.js';

const NAME_COLS = 12, CLOCK_COLS = 7;
/** Rows under a first line that its lamp still reaches. */
export const LAMP_ROWS = 5;
const MARGIN = 2;
/** Below this many columns the clock goes, as in `block.ts`. */
const NARROW = 56;

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The columns a row may use (two stay free on the right) and those its clock takes of them. */
function columns(builder: RowBuilder, clock: string): {width: number; docked: number} {
  const width = Math.max(1, builder.contentWidth - 2);
  return {width, docked: clock && width >= NARROW ? Math.max(CLOCK_COLS, displayWidth(clock) + 2) : 0};
}

/** Text of `inner` columns, then the clock's columns, then the free margin: every wrapped line stays out from under the clock. */
function frameOf(builder: RowBuilder, inner: number, docked: number): FrameWrap {
  const right = builder.contentWidth > 2 ? [{text: ' '.repeat(docked)}, {text: '  '}] : [];
  return {leftSegments: [], rightSegments: right, leftCols: 0, rightCols: right.length ? docked + 2 : 0, innerWidth: inner, surfaceColor: builder.surfaceColor};
}

/** The clock in the reserved columns of the first row: the segment before the margin. */
function dock(segments: readonly SceneSegment[], clock: string, color: string): SceneSegment[] {
  return segments.map((piece, n) => n === segments.length - 2 ? {text: clock.padStart(displayWidth(piece.text)), color} : piece);
}

/** The empty row between two items. The builder's own blank row would draw a rail. */
export function pushGap(builder: RowBuilder): void {
  builder.pushBlank();
  builder.rows[builder.rows.length - 1] = patchRow(builder.rows.at(-1)!, {railGlyph: ' '});
}

export function pushUserWords(builder: RowBuilder, words: {readonly id: string; readonly text: string; readonly clock: string; readonly attachments?: readonly ImageAttachment[] | undefined}, roles?: ActorStyles): void {
  const band = blockBand('user', roles), {width, docked} = columns(builder, words.clock);
  const mark = readable(palette.user, band), quiet = readable(palette.muted, band), first = builder.rows.length;
  const frame = frameOf(builder, Math.max(1, width - docked), docked);
  if (words.attachments?.length) pushImageProse(builder, words.id, words.text, words.attachments, mark, frame);
  else builder.pushProse(words.id, words.text, mark, 'body', frame);
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    const segments: SceneSegment[] = (row.segments ?? [{text: row.text}, ...row.suffixSegments ?? []]).map(piece => piece.imageLink ? piece : {...piece, color: palette.fg, bold: true});
    // The clock stands in the row's margin, where the message buttons take its place; the band under the words ends before it.
    const clock = index === first && docked > 0, to = builder.contentWidth - (clock ? docked + MARGIN : 0);
    if (clock) segments.splice(-2);
    builder.rows[index] = patchRow(row, {segments, displayText: segments.map(piece => piece.text).join(''), railColor: mark,
      railGlyph: index === first ? '❯' : ' ', band: {color: band, from: 0, to, rail: true, open: true},
      ...(clock ? {turnMargin: [{text: words.clock.padStart(docked) + ' '.repeat(MARGIN), color: quiet, bg: band}]} : {}),
      lamp: {who: 'user', color: palette.user, at: index - first, ground: band},
      ...(index === first ? {turnStart: true} : {})});
  }
}

export function pushOwnWords(builder: RowBuilder, words: {readonly id: string; readonly text: string; readonly clock: string; readonly owner: string}, roles?: ActorStyles): void {
  const {width, docked} = columns(builder, words.clock), ink = readable(ownerColor(words.owner, roles), palette.bg), first = builder.rows.length;
  builder.pushMarkdown(words.id, words.text, ink, frameOf(builder, Math.max(1, width - docked), docked), ink);
  dressProse(builder.rows, first);
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    let segments = (row.segments ?? []).map(piece => piece.color && !row.band ? {...piece, color: readable(piece.color, palette.bg)} : piece);
    if (index === first && docked) segments = dock(segments, words.clock, readable(palette.muted, palette.bg));
    builder.rows[index] = patchRow(row, {segments, displayText: segments.map(piece => piece.text).join(''), railColor: ink,
      railGlyph: index === first ? ownerStyle(words.owner, roles)?.symbol ?? '◇' : ' ',
      ...(index - first < LAMP_ROWS ? {lamp: {who: words.owner, color: ownerColor(words.owner, roles), at: index - first}} : {})});
  }
}

/** One row without background: the pieces clipped from the left into what the clock leaves. Returns the row and the columns its words take. */
function quietRow(builder: RowBuilder, id: string, pieces: readonly SceneSegment[], clock: string): {at: number; used: number} {
  const {width, docked} = columns(builder, clock), shown: SceneSegment[] = [], at = builder.rows.length;
  let used = 0;
  for (const piece of pieces) {
    const room = width - docked - used;
    if (room <= 0) break;
    const text = clipEllipsis(piece.text, room, {collapse: false, trimEnd: false});
    shown.push({...piece, text});
    used += displayWidth(text);
    if (text !== piece.text) break;
  }
  const tail = docked ? [{text: ' '.repeat(Math.max(0, width - docked - used))}, {text: clock.padStart(CLOCK_COLS), color: readable(palette.muted, palette.bg)}] : [];
  builder.pushFramedLine(id, builder.surfaceColor, [...shown, ...tail], frameOf(builder, width, 0));
  builder.rows[at] = patchRow(builder.rows[at]!, {railGlyph: ' '});
  return {at, used};
}

export function pushSystemNews(builder: RowBuilder, news: {readonly id: string; readonly label: string; readonly text: string; readonly clock: string}): void {
  const color = readable(palette.muted, palette.bg), name = '◌ ' + flat(news.label);
  const gap = ' '.repeat(Math.max(1, NAME_COLS - displayWidth(name)));
  quietRow(builder, news.id, [{text: name + gap + flat(news.text), color}], news.clock);
}

export function pushWaiting(builder: RowBuilder, id: string, label: string): void {
  pushGap(builder);
  const color = readable(palette.muted, palette.bg);
  const {at} = quietRow(builder, id, [{text: tideFrame(0), color: readable(builder.surfaceColor, palette.bg), selectionKey: id + ':tide', selectionOffset: 0}, {text: '  ' + flat(label), color}], '');
  builder.rows[at] = patchRow(builder.rows[at]!, {animation: {active: true}});
}

/** A receipt for a report that already sits in its block: the whole row jumps there. */
export function pushReceived(builder: RowBuilder, note: {readonly id: string; readonly from: string; readonly title: string; readonly clock: string;
  readonly target: string; readonly openFold?: string}, roles?: ActorStyles): void {
  const quiet = readable(palette.muted, palette.bg), style = ownerStyle(note.from, roles);
  const sender: SceneSegment = style ? {text: style.symbol + ' ' + style.name, color: readable(ownerColor(note.from, roles), palette.bg), bold: true}
    : {text: '◇ ' + flat(note.from), color: quiet, bold: true};
  const {at, used} = quietRow(builder, note.id, [{text: 'Received  ', color: quiet}, sender,
    {text: '  ' + flat(note.title), color: builder.hoveredFoldId === note.id ? palette.fg : quiet}], note.clock);
  const row: SceneRow = builder.rows[at]!;
  builder.rows[at] = patchRow(row, {ownHover: true, hover: {foldId: note.id, startCol: row.gutterCols, endCol: row.gutterCols + used},
    hits: [{startCol: 0, endCol: builder.width, action: {kind: 'jump_message', value: note.target, ...(note.openFold ? {openFold: note.openFold} : {})}}]});
}
