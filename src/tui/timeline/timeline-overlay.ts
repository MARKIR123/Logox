// Only sticky headers overlay content. The jump control lives in the composer's top rule.
import {isFoldRow, turnMessageId, unseenMessageId} from './fold-id.js';
import type {MutableRefObject} from 'react';
import {mixHex} from '../appearance/colors.js';
import {accentFor} from '../appearance/accent.js';
import {palette} from '../appearance/theme.js';
import {displayWidth as stringWidth, safeText, segmenter as graphemes} from '../terminal/text.js';
import {railCell, rowSegments} from './row-presentation.js';
import type {SceneRow, SceneSegment} from './scene.js';
import {viewport, type Anchor, type Row} from './viewport.js';

/** Hover ids of the two controls; the plane's hover fade and the mouse router both key on them. */
export const JUMP_ID = '__jump_bottom__';
export const STICKY_ID = '__sticky_message__';
/** The hover fade lasts this long; the plane steps it on its own clock (about four frames). */
export const FADE_MS = 150;
/** Boundary navigation glow & radial color-bleed fade length (sticky turn header + composer jump). */
export const NAV_FADE_MS = 180;
/** Minimum viewport height required to draw the sticky turn header's bottom hairline separator. */
export const STICKY_RULE_MIN_HEIGHT = 14;
/** Ten-cell smooth nonlinear radial falloff weights from nearest to farthest. */
export const HALO_WEIGHTS = [1.00, 0.88, 0.75, 0.61, 0.48, 0.36, 0.25, 0.16, 0.09, 0.04] as const;

/** Actor-colored radial bleed on one rule cell: luminous actor highlight near the control, tapering through the actor hue into `ruleColor`. */
export function haloColor(color: string, ruleColor: string, weight: number, glow: number): string {
  const t = weight * glow;
  const peak = mixHex(palette.strong, color, 0.38);
  const body = mixHex(color, ruleColor, Math.min(1, t * 1.6));
  return mixHex(peak, body, t);
}

export interface TimelineView {readonly rows: readonly Row[]; readonly start: number; readonly following: boolean}
export interface OverlayInfo {
  /** Index in the full row list of the pinned user message's header, when the sticky header is shown. */
  readonly sticky?: number;
  /** Undefined at the bottom, zero when scrolled away without new messages. */
  readonly unseen?: number;
}
export interface OverlaidView extends TimelineView {readonly overlay: OverlayInfo}

/** True while the reading position is above the end of the timeline. */
export function scrolledUp(rows: readonly Row[], height: number, anchor: Anchor | null): boolean {
  return viewport(rows, height, anchor).start < Math.max(0, rows.length - height);
}

/** Rows that appeared since the person left the bottom, counted as distinct messages (a message's cards share its id). */
export function unseenCount(rows: readonly Row[], baseline: number): number {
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
    if (last && last.color === part.color && last.bg === part.bg && last.bold === part.bold && last.italic === part.italic && last.underline === part.underline) out[out.length - 1] = {...last, text: last.text + part.text};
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

/** Drawing and hit testing use the same half-open interval, centered in the rule and clamping left only to clear perched actors. */
export function rulePill(timelineWidth: number, perch: {readonly x: number} | undefined, unseen: number,
  windowColor?: string): RulePill | undefined {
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
      const x = Math.max(1, Math.min(idealX, maxX));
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
export function stickyIndex(rows: readonly Row[], start: number, active?: {speaker?: SceneRow}): number {
  if (start <= 0) return -1;
  let head = -1;
  for (let i = Math.min(start, rows.length - 1); i >= 0; i--) {
    const row = rows[i] as SceneRow;
    if (row.turnStart) {head = i; break;}
    if (active && !active.speaker && row.railGlyph) active.speaker = row;
  }
  if (head < 0 || head >= start) return -1;
  // The message is visible while any of its rows is: its body rows follow the header and share the message id.
  const body = turnMessageId(rows[head]!.messageId);
  let end = head;
  while (end + 1 < rows.length && rows[end + 1]!.messageId === body) end++;
  return end >= start ? -1 : head;
}
/** The pinned message as one line of text: the body rows joined, whitespace collapsed. */
function messageText(rows: readonly Row[], head: number): string {
  const body = turnMessageId(rows[head]!.messageId);
  const parts: string[] = [];
  for (let i = head + 1; i < rows.length && rows[i]!.messageId === body && parts.length < 8; i++) parts.push(rows[i]!.text);
  return safeText(parts.join(' ')).replace(/\s+/g, ' ').trim();
}
function stickyRows(rows: readonly Row[], head: number, width: number, withRule: boolean, speaker?: SceneRow, windowColor?: string): Row[] {
  const header = rows[head] as SceneRow;
  const name = merge(rowSegments(header).filter(segment => segment.text.trim()));
  const jump = '↑ Jump';
  const hint = width >= 48 ? jump : '';
  const actor = speaker && rowSegments(speaker).find(piece => piece.text.trim());
  const glyph = speaker?.railGlyph;
  const accent = windowColor ? accentFor(windowColor) : (speaker?.railColor || accentFor(undefined));
  const peak = mixHex(palette.strong, accent, 0.45);
  // Reserve the hint even when hidden so narrowing the window never brings a dropped name back.
  const dockRoom = width - widthOf(name) - stringWidth(railCell(header).text) - stringWidth(jump) - 6;
  // Keep a readable slice of the pinned question before docking the full name or just the glyph.
  const tag = actor && glyph && glyph !== '❯' && glyph !== '»'
    ? [glyph + ' ' + actor.text.trim(), glyph].find(value => stringWidth(value) + 28 <= dockRoom) : undefined;
  const tagWidth = tag ? stringWidth(tag) + 2 : 0;
  const lead = [railCell(header), ...name].map(({bg: _bg, ...segment}) => segment);
  const room = width - widthOf(lead) - 2 - tagWidth - (hint ? stringWidth(hint) + 2 : 0);
  let text = messageText(rows, head);
  if (room < 4) text = '';
  else if (stringWidth(text) > room) {
    let clipped = '';
    for (const {segment} of graphemes.segment(text)) {if (stringWidth(clipped + segment) > room - 1) break; clipped += segment;}
    text = clipped.replace(/\s+$/, '') + '…';
  }
  const leadWidth = widthOf(lead);
  const bodyWidth = text ? 2 + stringWidth(text) : 0;
  const used = leadWidth + bodyWidth;
  const showHint = Boolean(hint && used + tagWidth + stringWidth(hint) + 2 <= width);
  const hintWidth = showHint ? stringWidth(hint) : 0;
  const jumpStart = showHint ? width - hintWidth - 1 : -1;
  const jumpEnd = showHint ? width - 1 : -1;

  const paintHeader = (level: number): readonly SceneSegment[] => {
    const restBody = mixHex(palette.fg, palette.muted, 0.75);
    const bodyColor = mixHex(palette.strong, restBody, level);
    const body: SceneSegment[] = text ? [{text: '  '}, {text, color: bodyColor}] : [];
    const tail: SceneSegment[] = [];
    if (tag) tail.push({text: tag, color: actor?.color ?? speaker!.railColor, bold: true}, {text: '  '});
    if (showHint) {
      const arrowColor = mixHex(peak, mixHex(accent, palette.bg, 0.72), level);
      const labelColor = mixHex(peak, palette.muted, level);
      const bold = level > 0.5;
      tail.push({text: '↑', color: arrowColor, bold}, {text: ' Jump', color: labelColor, bold}, {text: ' '});
    }
    return merge([...lead, ...body, {text: ' '.repeat(Math.max(0, width - used - widthOf(tail)))}, ...tail]);
  };

  const headerRow = {
    messageId: STICKY_ID, line: 0, text: '', railColor: '', gutterCols: 0, softWrap: false, noSelect: true, ownHover: true, tone: 'body',
    segments: paintHeader(0), hover: {foldId: STICKY_ID, startCol: 0, endCol: width},
    hits: [{startCol: 0, endCol: width, action: {kind: 'jump_message', value: header.messageId}}],
    glow: {id: STICKY_ID, fadeMs: NAV_FADE_MS, paint: paintHeader},
  } as SceneRow;

  if (!withRule) return [headerRow];

  const center = showHint ? (jumpStart + jumpEnd - 1) / 2 : Math.max(0, width - 1);
  const paintRule = (level: number): readonly SceneSegment[] => {
    if (width <= 0) return [];
    if (level <= 0) return [{text: '─'.repeat(width), color: palette.line}];
    const parts: SceneSegment[] = [];
    for (let col = 0; col < width; col++) {
      const dist = Math.floor(Math.abs(col - center));
      const weight = dist < HALO_WEIGHTS.length ? HALO_WEIGHTS[dist]! : 0;
      parts.push({text: '─', color: weight > 0 ? haloColor(accent, palette.line, weight, level) : palette.line});
    }
    return merge(parts);
  };

  const ruleRow = {
    messageId: STICKY_ID, line: 1, text: '─'.repeat(Math.max(0, width)), railColor: '', gutterCols: 0, softWrap: false, noSelect: true, ownHover: true, tone: 'body',
    segments: paintRule(0),
    glow: {id: STICKY_ID, fadeMs: NAV_FADE_MS, paint: paintRule},
  } as SceneRow;

  return [headerRow, ruleRow];
}

/**
 * Index of the header of an open chat block (`SceneRow.foldHead`: a released report, a peer message) whose body is still in view at row `start` while the header
 * itself is above it; else -1. The search stops at the user turn that began the exchange.
 */
export function foldStickyIndex(rows: readonly Row[], start: number): number {
  if (start <= 0) return -1;
  for (let i = Math.min(start, rows.length) - 1; i >= 0; i--) {
    const row = rows[i] as SceneRow;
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
function foldStickyRow(rows: readonly Row[], head: number, width: number): Row {
  const header = rows[head] as SceneRow;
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
  readonly rows: readonly Row[];
  readonly height: number;
  readonly width: number;
  readonly anchor: Anchor | null;
  /** Rows of the list at the moment the person left the bottom (see `unseenCount`); ignored at the bottom. */
  readonly baseline?: number;
  /** Active window accent color; drives the sticky turn header highlight and hairline radial glow. */
  readonly windowColor?: string | undefined;
}
/** The viewport of the timeline with only the sticky header laid over its visible rows. */
export function overlayView({rows, height, width, anchor, baseline, windowColor}: OverlayInput): OverlaidView {
  const view = viewport(rows, height, anchor);
  const away = view.start < Math.max(0, rows.length - height);
  // An open block being read pins its own header; otherwise the user message that began the exchange.
  const fold = foldStickyIndex(rows, view.start);
  const active: {speaker?: SceneRow} = {};
  const head = fold >= 0 ? fold : stickyIndex(rows, view.start, active);
  const overlay = away ? {unseen: baseline === undefined ? 0 : unseenCount(rows, baseline)} : {};
  if (head < 0 || height < 3 || !view.rows.length) return {...view, overlay};
  const shown = [...view.rows];
  if (fold >= 0) {
    shown[0] = foldStickyRow(rows, fold, width);
  } else {
    const pinned = stickyRows(rows, head, width, height >= STICKY_RULE_MIN_HEIGHT && shown.length >= 2, active.speaker, windowColor);
    shown.splice(0, pinned.length, ...pinned);
  }
  return {...view, rows: shown, overlay: {...overlay, sticky: head}};
}
/** `overlayView` that also keeps the "new below" baseline per window: set while the reading position is at the end. */
export function timelineView(rows: readonly Row[], height: number, width: number, anchor: Anchor | null, baselines: MutableRefObject<Record<string, number>>, windowId: string, windowColor?: string): OverlaidView {
  const view = viewport(rows, height, anchor);
  const away = view.start < Math.max(0, rows.length - height);
  const known = baselines.current[windowId];
  if (!away || known === undefined) baselines.current[windowId] = rows.length;
  return overlayView({rows, height, width, anchor, windowColor, ...(away && known !== undefined ? {baseline: Math.min(known, rows.length)} : {})});
}

// ---------- the hover fade ------------------------------------------------------------------------------------------------------------

export interface GlowState {readonly from: number; readonly to: number; readonly since: number}
/** One step of the eased level 0..1 of a control: it moves to `hovered ? 1 : 0` over `FADE_MS` from where it was; no motion means at once. */
export function glowStep(state: GlowState | undefined, hovered: boolean, now: number, motion: boolean, fadeMs = FADE_MS): {state: GlowState; level: number; busy: boolean} {
  const to = hovered ? 1 : 0;
  if (!motion) return {state: {from: to, to, since: now}, level: to, busy: false};
  if (!state && !hovered) return {state: {from: 0, to: 0, since: -Infinity}, level: 0, busy: false};
  let current = state ?? {from: 0, to, since: now};
  let level = current.from + (current.to - current.from) * ease(Math.min(1, (now - current.since) / fadeMs));
  if (current.to !== to) {current = {from: level, to, since: now}; level = current.from;}
  const done = (now - current.since) >= fadeMs;
  if (done) level = current.to;
  return {state: current, level, busy: !done};
}
const ease = (t: number): number => 1 - (1 - t) * (1 - t);
