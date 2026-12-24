/**
 * Retro Modern's exchange block. One dispatch, question or outside request is one block: it stays where it was sent and takes in everything said about it later.
 * Closed it is its title and its ledger (`ledger.ts`): one `⎿` row for every turn of the task, under the member's name. The end of a row is the title of its report,
 * or the start of the message behind it, and leads there. Open, the same rows stand in the same order and column, each with its text below, and the work done
 * in between stands where it happened. An open card lies on one sheet in a breath of its member's colour, from the title to the last row: that is how far it reaches,
 * and a click anywhere on it that hits nothing else folds it. On the sheet only what was handed over has a colour of its own. Folded, there is no sheet.
 *
 * `⎿` marks a turn of the task; talk on the way has none and stays inside the open card.
 * The caller proves which messages belong here (`Delivery.sourceActivityId` / `targetActivityId`); this module never guesses.
 */
import {contrastRatio} from '../../config/theme-legibility.js';
import {themeRevision} from '../../config/theme-palette.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {expandedTint, mixHex} from '../appearance/colors.js';
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {clipEllipsis, displayWidth} from '../terminal/text.js';
import type {LedgerRow, LedgerTone} from './ledger.js';
import {dressProse} from './prose.js';
import {CORNER} from '../timeline/corner-core.js';
import {expanderId, peerBodyId} from '../timeline/fold-id.js';
import {stopControl, type StopState} from '../timeline/stop-control.js';
import {contentSpan, patchRow, tintHits, type FrameWrap, type RowBuilder, type SceneAction, type SceneRow, type SceneSegment} from '../timeline/scene.js';

export interface ExchangeBlock {
  readonly id: string;
  /** Whom the block is with: an actor id, or a name from outside the ensemble (`outside`). */
  readonly with: string;
  readonly outside?: boolean;
  /** Who sent the brief: an actor id, or the outside name when the request came in. */
  readonly from: string;
  /** The task's own name; never the first line of the brief. */
  readonly title: string;
  readonly brief: string;
  readonly briefClock: string;
  /** Short facts, the blocking dependency first (`Waits for …`, `3 checks`, `owns …`). */
  readonly facts?: readonly string[];
  readonly ledger: readonly LedgerRow[];
  /** Set while it can be stopped: the control takes the clock's place in the title row. */
  readonly stop?: StopState;
  readonly open: boolean;
  /** The whole brief shows (fold `expanderId(id)`). */
  readonly briefOpen?: boolean;
  /** The work done before a ledger row (by its id; `''` after the last one), drawn into the given frame of the open card. */
  readonly work?: ReadonlyMap<string, (frame: FrameWrap) => void>;
  /** Its activity, for opening the member's window. */
  readonly activityId?: string;
}

const NAME_COLS = 12, CLOCK_COLS = 7;
/** Below this many columns the closed block keeps only the badge in front, and the clock goes. */
const NARROW = 56;
/** Where the words and the work inside a card start: under the first letter after the corner. */
const INSET = 4;
/** Rows of a closed brief; the rest is one `Show all` away. */
const BRIEF_ROWS = 2;
/** Turns a closed block shows; when there are more, the oldest give way to one row that counts them. */
const TURNS = 6;

const readableCache = new Map<string, string>();
let readableTheme = -1;
/** `color`, moved toward the theme's strongest text until it reads on `bg`, or reaches the contrast in `least`. */
export function readable(color: string, bg: string, least = 4.5): string {
  const rev = themeRevision();
  if (readableTheme !== rev || readableCache.size > 40_000) {readableCache.clear(); readableTheme = rev;}
  const key = color + bg + least, known = readableCache.get(key);
  if (known) return known;
  for (let share = 0; share < 1; share += 0.1) {
    const next = share ? mixHex(palette.strong, color, share) : color;
    if (contrastRatio(next, bg) >= least) {readableCache.set(key, next); return next;}
  }
  readableCache.set(key, palette.strong);
  return palette.strong;
}
/**
 * A person's colour as a dye. Their text colour is bright; laid thinly into the page it turns grey, so it is first made deep (night) or soft (day) with its
 * hue kept, and then laid in thickly.
 */
function dye(color: string, light: boolean): string {
  const c = [1, 3, 5].map(at => Number.parseInt(color.slice(at, at + 2), 16)), grey = c[0]! * 0.3 + c[1]! * 0.59 + c[2]! * 0.11;
  const rich = c.map(value => Math.max(0, grey + (value - grey) * (light ? 0.8 : 1.6))), scale = (light ? 192 : 116) / Math.max(1, ...rich);
  const pure = '#' + rich.map(value => Math.round(value * scale).toString(16).padStart(2, '0')).join('');
  return light ? mixHex(pure, palette.bg, 0.62) : pure;
}
const bandCache = new Map<string, string>();
let bandTheme = -1;
/** The background of a block: the person's colour (`user` is the human, dyed more thinly than an actor), or plain grey for somebody outside. It steps back when text would stop reading on it. */
export function blockBand(owner: string | undefined, roles?: ActorStyles, lit = false): string {
  const rev = themeRevision();
  if (bandTheme !== rev || bandCache.size > 1024) {bandCache.clear(); bandTheme = rev;}
  const human = owner === 'user';
  const base = owner ? (human ? palette.user : ownerStyle(owner, roles)?.color ?? palette.accent) : palette.fg;
  const key = (owner ?? '') + '\0' + base + '\0' + (lit ? '1' : '0');
  const known = bandCache.get(key);
  if (known) return known;
  const light = isLightTheme();
  const color = owner ? dye(base, light) : palette.fg;
  let share = (owner ? human ? light ? 0.3 : 0.52 : light ? 0.62 : 0.54 : 0.12) + (lit ? 0.08 : 0);
  let band = mixHex(color, palette.bg, share);
  while (share > 0.04 && contrastRatio(palette.fg, band) < 6) band = mixHex(color, palette.bg, share -= 0.04);
  bandCache.set(key, band);
  return band;
}

/** The sheet under an open card: the member's colour, so thin that every ink still reads on it. */
export function cardSheet(owner: string | undefined, roles?: ActorStyles): string {
  const light = isLightTheme(), color = owner ? dye(ownerStyle(owner, roles)?.color ?? palette.accent, light) : palette.fg;
  return mixHex(color, palette.bg, owner ? light ? 0.26 : 0.2 : 0.06);
}

/** The fold id of a row's link, for its hover. */
export const linkId = (row: Pick<LedgerRow, 'id'>): string => row.id + '-link';

const sum = (pieces: readonly SceneSegment[]) => pieces.reduce((cols, piece) => cols + displayWidth(piece.text), 0);
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

export function pushExchangeBlock(builder: RowBuilder, block: ExchangeBlock, roles?: ActorStyles): void {
  const moreId = expanderId(block.id), hovered = builder.hoveredFoldId, turns = block.ledger.filter(row => row.turn);
  const lit = hovered !== null && (hovered === block.id || hovered === moreId || turns.some(row => linkId(row) === hovered));
  // The page, or the band of whoever is speaking: every colour below is made readable on it.
  const page = block.open ? cardSheet(block.outside ? undefined : block.with, roles) : palette.bg;
  let ground = page;
  const grounds: string[] = [];
  const color = block.outside ? palette.muted : ownerColor(block.with, roles);
  const quiet = () => readable(palette.muted, ground), text = palette.fg;
  const width = Math.max(1, builder.contentWidth - 2), narrow = width < NARROW;
  const frame: FrameWrap = {leftSegments: [], rightSegments: builder.contentWidth > 2 ? [{text: '  '}] : [], leftCols: 0, rightCols: builder.contentWidth > 2 ? 2 : 0, innerWidth: width, surfaceColor: color};
  // A card inside the card stands in its middle: as much of the sheet to its right as to its left, where the rail's columns count too.
  const margin = narrow ? 2 : builder.baseGutterCols + INSET - 1, inner = Math.max(1, builder.contentWidth - INSET - margin - 1);
  const inset: FrameWrap = {...frame, leftSegments: [{text: ' '.repeat(INSET - 1)}, {text: ' '}], rightSegments: [{text: ' '}, {text: ' '.repeat(margin)}], leftCols: INSET, rightCols: margin + 1, innerWidth: inner};
  const first = builder.rows.length;

  // The card answers the pointer with a breath of light: all of it when folded, its title when open.
  if (lit) ground = mixHex(palette.fg, page, 0.08);
  const head = ground;
  const face = (who: string, short = false): SceneSegment[] => {
    const style = ownerStyle(who, roles);
    if (!style) return [{text: '◇ ' + (short ? '' : clipEllipsis(flat(who), Math.max(1, width - 2))), color: quiet(), bold: true}];
    const ink = readable(ownerColor(who, roles), ground);
    return [{text: style.symbol + ' ', color: ink}, ...short ? [] : [{text: style.name, color: ink, bold: true}]];
  };
  /** One row: `left`, then `right` docked at the edge; the last left piece gives way first. */
  const line = (id: string, left: readonly SceneSegment[], right: readonly SceneSegment[] = [], width = frame.innerWidth): void => {
    const docked = sum(right), pieces = [...left], last = pieces.pop();
    if (last) {
      const room = width - sum(pieces) - (docked ? docked + 2 : 0);
      const fitted = room > 0 ? clipEllipsis(last.text, room, {collapse: false}) : '';
      if (fitted) pieces.push({...last, text: fitted});
    }
    const space = width - sum(pieces) - docked;
    builder.pushFramedLine(id, color, space >= 0 && docked ? [...pieces, {text: ' '.repeat(space)}, ...right] : pieces, frame);
  };
  const clock = (value: string): SceneSegment[] => narrow || !value ? [] : [{text: value.padStart(CLOCK_COLS), color: quiet()}];
  /** Name column of a closed row, always followed by the words. */
  const column = narrow ? 3 : Math.max(NAME_COLS, Math.min(sum(face(block.with)) + 2, 20));
  const named = (who: string | undefined): SceneSegment[] => {
    if (!who) return [{text: ' '.repeat(column)}];
    const pieces = face(who, narrow), used = sum(pieces);
    // A long outside name may not push the words out of their column.
    if (used >= column) return [{text: clipEllipsis(pieces.map(piece => piece.text).join(''), column - 1).padEnd(column), color: pieces[0]!.color ?? quiet(), bold: true}];
    return [...pieces, {text: ' '.repeat(column - used)}];
  };

  const toneOf = (tone: LedgerTone | undefined, rest: string) => tone ? readable(tone === 'attention' ? palette.highlight : tone === 'warning' ? palette.warning : palette.error, ground) : rest;
  const stop = block.stop && (block.open || lit || block.stop.focused || block.stop.hovered || block.stop.disabled) ? block.stop : undefined;
  const control = stop && stopControl(stop, text, block.id + ':stop', {gutterCols: builder.baseGutterCols, innerWidth: width});
  const docked = control ? [stop?.focused || stop?.hovered ? control.segment : {...control.segment, color: quiet()}] : clock(block.briefClock), mark = block.open && !narrow ? ' ▾' : '';
  const title = clipEllipsis(flat(block.title), Math.max(1, width - column - displayWidth(mark) - (docked.length ? sum(docked) + 2 : 0)), {collapse: false});
  line(block.id, [...named(block.with), {text: title, color: text, bold: true, selectionKey: block.id + ':title', selectionOffset: 0}, ...mark ? [{text: mark, color: lit ? text : quiet()}] : []], docked);
  if (control) builder.rows[first] = patchRow(builder.rows[first]!, {controls: [{...control.region, disabled: stop!.disabled, action: {kind: 'stop_actor', foldId: block.activityId ?? block.id, owner: block.with}}]});

  /** What somebody is working on now carries the passing light (`timeline/row-presentation.ts:decorateRow`). */
  const glow = (row: LedgerRow): Partial<SceneSegment> => row.live ? {selectionKey: row.id + ':live', selectionOffset: 0} : {};
  /**
   * What a ledger row says before its gist, the same folded and open: the corner stands under the first letter of the member's name, and somebody else's turn and
   * every message say whose they are. The newest turn stands out, the ones before it step back.
   */
  const says = (row: LedgerRow): SceneSegment[] => {
    const now = row === turns.at(-1), tone = row.tone && (now || row.tone === 'error') ? row.tone : undefined, pieces: SceneSegment[] = [{text: '  '}, row.turn ? {text: CORNER + ' ', color: quiet()} : {text: '  '}];
    if (row.who !== block.with || !row.turn || !row.label) pieces.push({text: clipEllipsis(ownerStyle(row.who, roles)?.name ?? flat(row.who), Math.max(1, Math.floor(width / 3))), color: ownerStyle(row.who, roles) ? readable(ownerColor(row.who, roles), ground) : quiet(), bold: true},
      ...row.label ? [{text: ' · ', color: quiet()}] : []);
    if (row.label) pieces.push({text: row.label, ...(row.gist ? {} : glow(row)), color: toneOf(tone, now ? text : quiet()), ...(row.tone === 'attention' ? {bold: true} : {})});
    return pieces;
  };
  if (!block.open) {
    const hidden = turns.length > TURNS ? turns.length - TURNS + 1 : 0;
    if (hidden) line(block.id + '-earlier', [{text: '  '}, {text: CORNER + ' ', color: quiet()}, {text: hidden + ' earlier', color: quiet()}]);
    for (const row of turns.slice(hidden)) {
      const at = builder.rows.length, own = linkId(row), before = [...says(row), {text: ' · ', color: quiet()}], start = sum(before);
      // The hit is as wide as the words that are really drawn, so a clipped title answers in every cell and nowhere else.
      const gist = width - start >= 4 ? clipEllipsis(flat(row.gist ?? ''), width - start) : '';
      if (!gist) {line(row.id, says(row)); continue;}
      if (!row.body) {line(row.id, [...before, {text: gist, color: quiet(), ...glow(row)}]); continue;}
      line(row.id, [...before, {text: gist, color: text, underline: true, bold: hovered === own}]);
      const startCol = builder.baseGutterCols + start, span = {startCol, endCol: startCol + displayWidth(gist)};
      builder.rows[at] = patchRow(builder.rows[at]!, {hover: {foldId: own, ...span}, hits: [{...span, action: {kind: 'jump_message', value: row.id, openFold: block.id}}]});
    }
    while (grounds.length < builder.rows.length - first) grounds.push(ground);
  }
  if (block.open) {
    ground = page;
    /** A gap of the page that still belongs to the card. */
    const gap = (id: string) => {
      ground = page;
      line(id, [{text: ' '}]);
      while (grounds.length < builder.rows.length - first) grounds.push(ground);
    };
    /** Who says it and when, with the words below: on a band when `filled`, else on the page. */
    const said = (id: string, who: string, head: () => readonly SceneSegment[], body?: () => void, filled = false) => {
      gap(id);
      line(id, head(), [], INSET + inner);
      while (grounds.length < builder.rows.length - first) grounds.push(ground);
      if (filled) ground = blockBand(ownerStyle(who, roles) ? who : undefined, roles);
      body?.();
      while (grounds.length < builder.rows.length - first) grounds.push(ground);
      ground = page;
    };
    const words = (id: string, body: string, ink: string): void => {
      const at = builder.rows.length;
      builder.pushMarkdown(id, body, color, inset, readable(color, ground), ink);
      // A closing table or list leaves an empty row that would only make the band longer.
      while (builder.rows.length > at + 1 && !builder.rows.at(-1)!.text.trim() && !builder.rows.at(-1)!.image) builder.rows.pop();
      dressProse(builder.rows, at, ground);
      for (let index = at; index < builder.rows.length; index++) {
        const row = builder.rows[index]!, segments = row.segments?.map(piece => piece.color ? {...piece, color: readable(piece.color, ground)} : piece);
        builder.rows[index] = patchRow(row, segments ? {segments, displayText: segments.map(piece => piece.text).join('')} : {});
      }
    };
    const steps = new Map([1, 2, 3, 4].map(depth => [expandedTint(color, depth), expandedTint(color, 1) === palette.bg ? page : mixHex(palette.fg, page, 0.04 + 0.03 * depth)]).reverse() as [string, string][]);
    const worked = (before: string) => {
      const draw = block.work?.get(before);
      if (!draw) return;
      // What a call paints for the page is laid on the sheet instead: an open call is one step brighter than the card, as wide as a report.
      const at = builder.rows.length;
      draw(inset);
      for (let index = at; index < builder.rows.length; index++) {
        const row = builder.rows[index]!, open = row.segments?.some(piece => piece.bg && steps.has(piece.bg));
        const fill = open ? steps.get(expandedTint(color, 1))! : page;
        grounds[index - first] = fill;
        // Dim words stay as dim as they are on the page, and no dimmer.
        if (row.segments) builder.rows[index] = patchRow(row, {segments: row.segments.map(piece => {
          const bg = piece.bg && (steps.get(piece.bg) ?? piece.bg);
          return {...piece, ...(bg ? {bg} : {}), ...(piece.color ? {color: readable(piece.color, bg ?? fill, Math.min(4.5, contrastRatio(piece.color, piece.bg ?? palette.bg)))} : {})};
        })});
      }
      while (grounds.length < builder.rows.length - first) grounds.push(ground);
    };
    said(block.id, block.from, () => says({id: block.id, who: block.from, label: ['Brief', block.briefClock].filter(Boolean).join(' · '), turn: false}), () => {
      const briefAt = builder.rows.length;
      words(block.id + '-brief', block.brief, readable(mixHex(text, palette.muted, 0.7), ground));
      const long = builder.rows.length - briefAt > BRIEF_ROWS;
      if (long && !block.briefOpen) {
        builder.rows.length = briefAt + BRIEF_ROWS;
        while (builder.rows.length > briefAt + 1 && !builder.rows.at(-1)!.text.trim()) builder.rows.pop();
      }
      if (block.facts?.length || long) {
        const label = block.briefOpen ? 'Show less' : 'Show all', at = builder.rows.length;
        const facts = clipEllipsis((block.facts ?? []).join('   '), Math.max(1, inner - (long ? label.length + 3 : 0)), {collapse: false}), lead = '    ' + facts + (facts && long ? '   ' : '');
        builder.pushFramedLine(moreId, color, [{text: lead, color: quiet()}, ...long ? [{text: label, color: text, bold: true, underline: builder.hoveredFoldId === moreId}] : []], frame);
        if (long) {
          const row = builder.rows[at]!, startCol = row.gutterCols + displayWidth(lead), span = {startCol, endCol: startCol + label.length};
          builder.rows[at] = patchRow(row, {hover: {foldId: moreId, ...span}, hits: [{...span, action: {kind: 'toggle_fold', foldId: moreId}}]});
        }
      }
    });
    for (const row of block.ledger) {
      worked(row.id);
      said(row.id, row.who, () => [...says(row), ...row.gist && (row.titled || !row.body) ? [{text: ' · ', color: quiet()}, {text: flat(row.gist), ...(row.titled ? {color: text, bold: true} : {color: quiet(), ...glow(row)})}] : []],
        row.body ? () => words(peerBodyId(row.id), row.body!, text) : undefined, row.result);
    }
    worked('');
    // The sheet closes with an empty row, so that its last card has an edge below as well.
    gap(block.id + '-end');
  }

  const action: SceneAction = block.outside ? {kind: 'toggle_fold', foldId: block.id}
    : {kind: 'actor_summary', foldId: block.id, owner: block.with, ...(block.activityId ? {value: block.activityId} : {})};
  // An open card has a ground of its own; only a folded one stands on the page.
  const live = block.ledger.some(row => row.live);
  const lamp = (at: number): Partial<SceneRow> => block.open || block.outside || at > 5 ? {} : {lamp: {who: block.with, color, at, member: true, live}};
  /** The sheet, and from the inset on the band of a report or an open call; code and diffs keep their own ground. */
  const sheet = (row: SceneRow, fill: string, title: boolean): SceneSegment[] => {
    let column = 0;
    return (row.segments ?? [{text: row.text}]).map(piece => {
      const at = column; column += displayWidth(piece.text);
      return {...piece, bg: !title && (at < INSET - 1 || at >= builder.contentWidth - margin) ? page : piece.bg ?? fill};
    });
  };
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    const fill = index === first ? head : grounds[index - first] ?? page;
    const working = row.segments?.some(piece => piece.selectionKey?.endsWith(':live'));
    builder.rows[index] = patchRow(row, {railGlyph: ' ', ...lamp(index - first), ...(working ? {animation: {active: true, live: true, actorColor: color}} : {}), ...(block.open ? {segments: sheet(row, fill, index === first), band: {color: index === first ? head : page, from: 0, to: 0, rail: true, open: true}}
      : fill !== palette.bg ? {band: {color: fill, from: 0, to: builder.contentWidth, rail: true, open: true}} : {}),
      ...(row.hover ? {} : {hover: {foldId: block.id, startCol: 0, endCol: builder.width}}),
      hits: [...row.hits ?? (row.action ? [{...contentSpan(row), action: row.action}] : []), ...!block.open ? [{startCol: 0, endCol: builder.width, action}] : tintHits(0, builder.width, action)],
      ...(index === first && block.open ? {foldHead: block.id} : {})});
  }
}
