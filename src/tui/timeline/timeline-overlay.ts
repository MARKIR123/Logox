// Only sticky headers overlay content. The jump control lives in the composer's top rule.
import {rowAt, RowDocument, type RowSource} from './row-document.js';
import {isFoldRow, turnMessageId, unseenMessageId} from './fold-id.js';
import type {MutableRefObject} from 'react';
import {mixHex} from '../appearance/colors.js';
import {accentFor} from '../appearance/accent.js';
import {familyPart} from '../appearance/family.js';
import {HALO_WEIGHTS, haloColor} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {displayWidth as stringWidth, safeText, segmenter as graphemes} from '../terminal/text.js';
import {railCell, rowSegments} from './row-presentation.js';
import {imageHits} from './image-links.js';
import type {SceneRow, SceneSegment} from './scene.js';
import {viewport, type Anchor, type Row} from './viewport.js';

/** Hover ids of the two controls; the plane's hover fade and the mouse router both key on them. */
export const JUMP_ID = '__jump_bottom__';
export const STICKY_ID = '__sticky_message__';
/** The hover fade lasts this long; the plane steps it on its own clock (about four frames). */
export const FADE_MS = 150;
/** Navigation hover fade length (sticky turn header glass bar + composer jump radial halo). */
export const NAV_FADE_MS = 180;
/** Light on glass rises out of the dark and settles, so it needs the time to be seen doing it. */
export const LIGHT_MS = 380;
export {HALO_WEIGHTS, haloColor};

export interface TimelineView {readonly rows: readonly Row[]; readonly start: number; readonly following: boolean}
export interface OverlayInfo {
  /** Index in the full row list of the pinned user message's header, when the sticky header is shown. */
  readonly sticky?: number;
  /** Undefined at the bottom, zero when scrolled away without new messages. */
  readonly unseen?: number;
}
export interface OverlaidView extends TimelineView {readonly overlay: OverlayInfo}

/** True while the reading position is above the end of the timeline. */
export function scrolledUp(rows: RowSource, height: number, anchor: Anchor | null): boolean {
  return viewport(rows, height, anchor).start < Math.max(0, rows.length - height);
}

/** Rows that appeared since the person left the bottom, counted as distinct messages (a message's cards share its id). */
export function unseenCount(rows: RowSource, baseline: number): number {
  if (rows instanceof RowDocument) return rows.unseenFrom(rows.bit.blockAtRow(baseline).blockIndex);
  const seen = new Set<string>();
  for (let i = Math.max(0, Math.min(baseline, rows.length)); i < rows.length; i++) {
    const row = rows[i]!;
    if (row.tone === 'spacer') continue;
    seen.add(unseenMessageId(row.messageId));
  }
  return seen.size;
}

// ---------- segments ------------------------------------------------------------------------------------------------------------------

function merge(parts: readonly SceneSegment[]): SceneSegment[] {
  const out: SceneSegment[] = [];
  for (const part of parts) {
    if (!part.text) continue;
    const last = out.at(-1);
    if (last && last.imageLink === part.imageLink && last.color === part.color && last.bg === part.bg && last.bold === part.bold && last.italic === part.italic && last.underline === part.underline) out[out.length - 1] = {...last, text: last.text + part.text};
    else out.push(part);
  }
  return out;
}
const widthOf = (segments: readonly SceneSegment[]): number => segments.reduce((sum, segment) => sum + stringWidth(segment.text), 0);

export interface RulePill {
  readonly x: number;
  readonly width: number;
  readonly segments: readonly {text: string; color: string; hoverColor: string; hoverBold?: boolean}[];
}

/** Drawing and hit testing share the same interval. Center it unless the history counter or perch needs space. */
export function rulePill(timelineWidth: number, perch: {readonly x: number} | undefined, unseen: number,
  windowColor?: string, reserveLeft = 0): RulePill | undefined {
  const space = perch ? Math.min(timelineWidth, perch.x - 2) : timelineWidth;
  const count = unseen > 99 ? '99+' : String(unseen);
  const label = unseen ? count + ' new' : 'Latest';
  const color = accentFor(windowColor);
  const peak = mixHex(palette.strong, color, 0.45);
  for (const compact of [false, true]) {
    const primary = compact ? (unseen ? ' ' + count : '') : ' ' + label;
    const hint = compact ? ' ' : ' · End ';
    const width = stringWidth(' ↓' + primary + hint);
    if (width + 2 <= space) {
      const idealX = Math.floor((timelineWidth - width) / 2);
      const maxX = space - width;
      if (!compact && reserveLeft && reserveLeft + width + 1 > space) continue;
      const x = Math.max(1, Math.min(Math.max(idealX, reserveLeft), maxX, timelineWidth - width - 1));
      return {x, width, segments: [
        {text: ' ↓', color: mixHex(color, palette.bg, 0.72), hoverColor: peak, hoverBold: true},
        {text: primary, color: mixHex(palette.fg, palette.bg, 0.68), hoverColor: peak, hoverBold: true},
        {text: hint, color: mixHex(palette.muted, palette.bg, 0.72), hoverColor: color},
      ]};
    }
  }
  return undefined;
}

// ---------- the sticky user message ---------------------------------------------------------------------------------------------------

/** Index of the header of the user turn that began the exchange at row `start`, when that message is entirely above it; else -1. */
export function stickyIndex(rows: RowSource, start: number, active?: {speaker?: SceneRow}): number {
  if (start <= 0) return -1;
  if (rows instanceof RowDocument) {
    const {blockIndex} = rows.bit.blockAtRow(start);
    const turn = rows.preceding(blockIndex, 'turn');
    if (turn === undefined || turn >= blockIndex) return -1;
    const head = rows.bit.prefixSum(turn);
    const body = turnMessageId(rows.blocks[turn]!.messageId);
    if (rows.blocks[blockIndex]?.messageId === body) return -1;
    const speaker = rows.preceding(blockIndex, 'speaker');
    if (active && speaker !== undefined && speaker > turn) {
      const row = rows.blockRows(speaker)[0];
      if (row) active.speaker = row;
    }
    return head;
  }
  let head = -1;
  for (let i = Math.min(start, rows.length - 1); i >= 0; i--) {
    const row = rowAt(rows, i) as SceneRow;
    if (row.turnStart) {head = i; break;}
    if (active && !active.speaker && row.railGlyph) active.speaker = row;
  }
  if (head < 0 || head >= start) return -1;
  // The message is visible while any of its rows is: its body rows follow the header and share the message id.
  const body = turnMessageId(rowAt(rows, head)!.messageId);
  let end = head;
  const briefHead = rowAt(rows, head)!.messageId === body;
  while (end + 1 < rows.length && (rows[end + 1]!.messageId === body || briefHead && isFoldRow(rows[end + 1]!.messageId, body))) end++;
  return end >= start ? -1 : head;
}
/** Preserve the original link identities through soft wraps, whitespace collapse and clipping. */
function messageParts(rows: RowSource, head: number, room: number, from = head + 1): SceneSegment[] {
  if (room < 4) return [];
  const body = turnMessageId(rowAt(rows, head)!.messageId);
  const parts: SceneSegment[] = [];
  let space = false, used = 0;
  for (let i = from; i < rows.length && i <= from + 7 && rowAt(rows, i)?.messageId === body; i++) {
    const row = rowAt(rows, i) as SceneRow;
    for (const part of row.segments ?? [{text: row.text}]) {
      for (const {segment} of graphemes.segment(safeText(part.text))) {
        if (/^\s+$/.test(segment)) {space = used > 0; continue;}
        const cols = stringWidth(segment);
        if (used + Number(space) + cols > room) {
          if (used === room) parts.pop();
          if (parts.at(-1)?.text === ' ') parts.pop();
          return merge([...parts, {text: '…'}]);
        }
        if (space) parts.push({text: ' ', ...(part.imageLink && parts.at(-1)?.imageLink === part.imageLink ? {imageLink: part.imageLink} : {})});
        used += Number(space) + cols;
        space = false;
        parts.push(part.imageLink ? {text: segment, imageLink: part.imageLink} : {text: segment});
      }
    }
    if (!row.softWrap) space = used > 0;
  }
  return merge(parts);
}
/** How the pinned message answers the pointer. Retro Modern: only light changes, never the weight or the underline of a word, which would snap in the middle of it. */
const stickyLook = familyPart({fadeMs: NAV_FADE_MS, soft: false, rest: 0.1, gain: 0.12}, {fadeMs: LIGHT_MS, soft: true, rest: 0.1, gain: 0.2});
function stickyRow(rows: RowSource, head: number, width: number, speaker?: SceneRow): Row {
  const header = rowAt(rows, head) as SceneRow;
  const tint = header.railColor || palette.user;
  // A message drawn without a name row (`look.ts`): its first row already holds words.
  const nameless = header.marginTarget?.kind === 'user' && header.messageId === header.marginTarget.id;
  const name = nameless ? [] : merge(rowSegments(header).filter(segment => segment.text.trim()));
  const jump = '↑ Jump';
  const hint = width >= 48 ? jump : '';
  const actor = speaker && rowSegments(speaker).find(piece => piece.text.trim());
  const glyph = speaker?.railGlyph;
  // Reserve the hint even when hidden so narrowing the window never brings a dropped name back.
  const dockRoom = width - widthOf(name) - stringWidth(railCell(header).text) - stringWidth(jump) - 6;
  // Keep a readable slice of the pinned question before docking the full name or just the glyph.
  const tag = actor && glyph && glyph !== '❯' && glyph !== '»'
    ? [glyph + ' ' + actor.text.trim(), glyph].find(value => stringWidth(value) + 28 <= dockRoom) : undefined;
  const tagWidth = tag ? stringWidth(tag) + 2 : 0;
  const room = width - widthOf(name) - stringWidth(railCell(header).text) - 2 - tagWidth - (hint ? stringWidth(hint) + 2 : 0);
  const preview = messageParts(rows, head, room, nameless ? head : head + 1);
  const {fadeMs, soft, rest, gain} = stickyLook();
  const paint = (level: number): readonly SceneSegment[] => {
    const bg = mixHex(tint, palette.bg, rest + gain * level);
    const lead = [railCell(header), ...name].map(segment => ({...segment, bg}));
    const body: SceneSegment[] = preview.length ? [...nameless ? [] : [{text: '  ', bg}], ...preview.map(part => ({...part, bg,
      color: part.imageLink ? palette.link : mixHex(palette.fg, bg, 0.7 + 0.3 * level)}))] : [];
    const used = widthOf(lead) + widthOf(body);
    const tail: SceneSegment[] = [];
    if (tag) tail.push({text: tag, color: actor?.color ?? speaker!.railColor, bg, bold: true}, {text: '  ', bg});
    if (hint && used + tagWidth + stringWidth(hint) + 2 <= width) {
      tail.push({text: hint, color: mixHex(tint, bg, 0.55 + 0.45 * level), bg, underline: !soft && level > 0.5}, {text: ' ', bg});
    }
    return merge([...lead, ...body, {text: ' '.repeat(Math.max(0, width - used - widthOf(tail))), bg}, ...tail]);
  };
  const segments = paint(0);
  return {
    messageId: STICKY_ID, line: 0, text: '', railColor: '', gutterCols: 0, softWrap: false, noSelect: true, tone: 'body',
    // No `marginTarget`: the message's buttons would cover ↑ Jump, and one click brings the message itself back.
    segments, hover: {foldId: STICKY_ID, startCol: 0, endCol: width},
    hits: [...imageHits(segments), {startCol: 0, endCol: width, action: {kind: 'jump_message', value: header.messageId}}],
    glow: {id: STICKY_ID, fadeMs, soft, paint},
  } as SceneRow;
}

/**
 * Index of the header of an open chat block (`SceneRow.foldHead`: a released report, a peer message) whose body is still in view at row `start` while the header
 * itself is above it; else -1. The search stops at the user turn that began the exchange.
 */
export function foldStickyIndex(rows: RowSource, start: number): number {
  if (start <= 0) return -1;
  if (rows instanceof RowDocument) return rows.foldAt(start);
  for (let i = Math.min(start, rows.length) - 1; i >= 0; i--) {
    const row = rowAt(rows, i) as SceneRow;
    if (row.foldHead) {
      const id = row.messageId;
      let end = i;
      while (end + 1 < rows.length && isFoldRow(rows[end + 1]!.messageId, id)) end++;
      return end >= start ? i : -1;
    }
    if (row.turnStart) return -1;
  }
  return -1;
}
/** The pinned header of an open block: the header row itself (its `▾` folds the block) on a faint tint of the sender's colour. */
function foldStickyRow(rows: RowSource, head: number, width: number): Row {
  const header = rowAt(rows, head) as SceneRow;
  const tint = header.railColor || palette.user;
  const bg = mixHex(tint, palette.bg, 0.12);
  const lead = header.gutterCols > 0 ? [railCell(header)] : [];
  const body = rowSegments(header).map(segment => ({...segment, bg}));
  const used = widthOf(lead) + widthOf(body);
  const segments = merge([...lead.map(segment => ({...segment, bg})), ...body, ...(used < width ? [{text: ' '.repeat(width - used), bg}] : [])]);
  // A plain row (the header may be a framed row whose fields are computed): its fold action spans the whole width.
  const action = header.hits?.[0]?.action ?? header.action;
  return {messageId: header.messageId, line: 0, text: segments.map(segment => segment.text).join(''), railColor: '', gutterCols: 0, softWrap: false, noSelect: true, tone: 'body',
    segments, ...(header.hoverColor ?? header.railColor ? {hoverColor: header.hoverColor ?? header.railColor} : {}),
    ...(header.hover ? {hover: {foldId: header.hover.foldId, startCol: 0, endCol: width}} : {}),
    ...(action ? {action, hits: [{startCol: 0, endCol: width, action}]} : {})} as SceneRow;
}

// ---------- composing -----------------------------------------------------------------------------------------------------------------

export interface OverlayInput {
  readonly rows: RowSource;
  readonly height: number;
  readonly width: number;
  readonly anchor: Anchor | null;
  /** Rows of the list at the moment the person left the bottom (see `unseenCount`); ignored at the bottom. */
  readonly baseline?: number;
  /** Optional active window accent color passed by callers. */
  readonly windowColor?: string | undefined;
}
/** The viewport of the timeline with only the sticky header laid over its visible rows. */
export function overlayView({rows, height, width, anchor, baseline}: OverlayInput, view = viewport(rows, height, anchor)): OverlaidView {
  const away = view.start < Math.max(0, rows.length - height);
  // An open block being read pins its own header; otherwise the user message that began the exchange.
  // Only an actual pin needs the header text. Measuring it can change the
  // prefix above the window, so keep the first visible block and line fixed.
  const position = rows instanceof RowDocument ? rows.bit.blockAtRow(view.start) : undefined;
  const fold = foldStickyIndex(rows, view.start);
  const active: {speaker?: SceneRow} = {};
  const head = fold >= 0 ? fold : stickyIndex(rows, view.start, active);
  const overlay = away ? {unseen: baseline === undefined ? 0 : unseenCount(rows, baseline)} : {};
  if (head < 0 || height < 3 || !view.rows.length) return {...view, overlay};
  const shown = [...view.rows];
  shown[0] = fold >= 0 ? foldStickyRow(rows, fold, width) : stickyRow(rows, head, width, active.speaker);
  const start = position && rows instanceof RowDocument
    ? rows.bit.prefixSum(position.blockIndex) + position.offsetInBlock : view.start;
  return {...view, start, rows: shown, overlay: {...overlay, sticky: head}};
}
/** `overlayView` that also keeps the "new below" baseline per window: set while the reading position is at the end. */
export function timelineView(rows: RowSource, height: number, width: number, anchor: Anchor | null, baselines: MutableRefObject<Record<string, number>>, windowId: string, windowColor?: string): OverlaidView {
  const view = viewport(rows, height, anchor);
  const away = view.start < Math.max(0, rows.length - height);
  const known = baselines.current[windowId];
  // Keep the end marker in block space, independent of estimates and width.
  const count = rows instanceof RowDocument ? rows.blocks.length : rows.length;
  if (!away || known === undefined) {
    baselines.current[windowId] = count;
    if (rows instanceof RowDocument) rows.changedFrom = Infinity;
  }
  const baseline = rows instanceof RowDocument
    ? rows.bit.prefixSum(Math.min(known ?? count, rows.changedFrom))
    : Math.min(known ?? count, count);
  return overlayView({rows, height, width, anchor, windowColor, baseline}, view);
}

// ---------- the hover fade ------------------------------------------------------------------------------------------------------------

export interface GlowState {readonly from: number; readonly to: number; readonly since: number}
/** One step of the eased level 0..1 of a control: it moves to `hovered ? 1 : 0` over `FADE_MS` from where it was; no motion means at once. `soft` starts as slowly as it ends. */
export function glowStep(state: GlowState | undefined, hovered: boolean, now: number, motion: boolean, fadeMs = FADE_MS, soft = false): {state: GlowState; level: number; busy: boolean} {
  const to = hovered ? 1 : 0;
  if (!motion) return {state: {from: to, to, since: now}, level: to, busy: false};
  if (!state && !hovered) return {state: {from: 0, to: 0, since: -Infinity}, level: 0, busy: false};
  let current = state ?? {from: 0, to, since: now};
  let level = current.from + (current.to - current.from) * (soft ? swell : ease)(Math.min(1, (now - current.since) / fadeMs));
  if (current.to !== to) {current = {from: level, to, since: now}; level = current.from;}
  const done = (now - current.since) >= fadeMs;
  if (done) level = current.to;
  return {state: current, level, busy: !done};
}
const ease = (t: number): number => 1 - (1 - t) * (1 - t);
const swell = (t: number): number => t * t * (3 - 2 * t);
