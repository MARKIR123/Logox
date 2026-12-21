/**
 * Pure Echoes layout: search over this window's rounds, the day-grouped diary list, the preview split into quotable passages, and the quote a passage
 * becomes. Nothing here reads history or state; `EchoesPage` owns input and calls these with the entries its host passed in (newest first).
 */
import {userLabel} from '../../config/user-profile.js';
import {palette} from '../appearance/theme.js';
import {accentFor} from '../appearance/accent.js';
import type {OverlaySegment} from '../components/hover-tooltip.js';
import {planGroupHeader} from '../components/group-header.js';
import {splitPassages} from './echoes-passages.js';
export {QUOTE_MAX, splitPassages} from './echoes-passages.js';
import {clipEllipsis, clipLine, displayWidth, safeText, wrapCells} from '../terminal/text.js';
import {echoesMatch, searchTerms, type EchoesDocument} from '../../runtime/echoes-search.js';
import type {EchoesEntry, EchoesQuote} from './echoes-types.js';

export type Segments = readonly OverlaySegment[];
/** Width of the right gutter that holds a passage's `Quote` control. */
export const QUOTE_GUTTER = 8;
export const QUOTE_LABEL = '❝ Quote';
const DAY = 86_400_000;

// ── search ─────────────────────────────────────────────────────────────────

const documents = new WeakMap<EchoesEntry, EchoesDocument>();
export {searchTerms};
export function filterEntries(entries: readonly EchoesEntry[], terms: readonly string[]): readonly EchoesEntry[] {
  if (!terms.length) return entries;
  return entries.filter(entry => {
    let doc = documents.get(entry);
    if (!doc) {
      doc = {number: entry.number, fields: [entry.title, entry.prompt, entry.answer, entry.summary, entry.owner]};
      documents.set(entry, doc);
    }
    return !!echoesMatch(doc, terms);
  });
}

// ── text helpers ───────────────────────────────────────────────────────────

const clean = (text: string) => safeText(text).replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
const firstLine = (text: string) => clean(text).split('\n').map(line => line.trim()).find(Boolean) ?? '';
/** The label of a round: its title, else the first line of the prompt. */
export function entryTitle(entry: EchoesEntry): string {
  return firstLine(entry.title) || firstLine(entry.prompt) || 'Untitled round';
}

/** Splits `text` into styled runs, marking every case-insensitive occurrence of a term. */
export function highlight(text: string, terms: readonly string[], base: OverlaySegment): OverlaySegment[] {
  if (!terms.length || !text) return text ? [{...base, text}] : [];
  const lower = text.toLowerCase(), marks: boolean[] = new Array(text.length).fill(false);
  for (const term of terms) {
    for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + Math.max(1, term.length))) {
      for (let i = at; i < at + term.length; i++) marks[i] = true;
    }
  }
  const out: OverlaySegment[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || marks[i] !== marks[start]) {
      const piece = text.slice(start, i);
      out.push(marks[start] ? {...base, text: piece, color: palette.highlight, bold: true} : {...base, text: piece});
      start = i;
    }
  }
  return out;
}

/** Pads (or clips) styled runs to exactly `width` cells. */
export function fit(segments: Segments, width: number): OverlaySegment[] {
  const out: OverlaySegment[] = [];
  let used = 0;
  for (const segment of segments) {
    if (used >= width) break;
    const room = width - used, cells = displayWidth(segment.text);
    const text = cells <= room ? segment.text : clipLine(segment.text, room);
    if (text) out.push({...segment, text});
    used += displayWidth(text);
  }
  if (used < width) out.push({text: ' '.repeat(width - used)});
  return out;
}

const pad2 = (value: number) => String(value).padStart(2, '0');
/** `14:02`, or five blanks when the round has no time. */
export function clock(time: number | undefined): string {
  if (time === undefined) return '     ';
  const date = new Date(time);
  return pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}
const startOfDay = (time: number) => {const date = new Date(time); date.setHours(0, 0, 0, 0); return date.getTime();};
/** `Today`, `Yesterday`, `Mon Dec 18` (with the year when it is not this year), or `Undated`. */
export function dayLabel(time: number | undefined, now: number): string {
  if (time === undefined) return 'Undated';
  const days = Math.round((startOfDay(now) - startOfDay(time)) / DAY);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const date = new Date(time), current = new Date(now);
  const label = date.toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric'}).replace(',', '');
  return date.getFullYear() === current.getFullYear() ? label : label + ' ' + date.getFullYear();
}

// ── list ───────────────────────────────────────────────────────────────────

export type ListRow =
  | {readonly kind: 'day'; readonly label: string; readonly count: number}
  | {readonly kind: 'entry'; readonly entry: EchoesEntry; readonly index: number};

/** The diary: rounds grouped under day headings, newest first. `index` is the round's position in `matches`. */
export function listRows(matches: readonly EchoesEntry[], now: number): ListRow[] {
  const rows: ListRow[] = [], labels = new Map<number, string>();
  let day: {kind: 'day'; label: string; count: number} | undefined;
  matches.forEach((entry, index) => {
    // Date formatting is the slow part of a long diary: one label per calendar day.
    const key = entry.time === undefined ? NaN : startOfDay(entry.time);
    let label = labels.get(key);
    if (label === undefined) labels.set(key, label = dayLabel(entry.time, now));
    if (!day || day.label !== label) {day = {kind: 'day', label, count: 0}; rows.push(day);}
    day.count++;
    rows.push({kind: 'entry', entry, index});
  });
  return rows;
}

/** The first offset that keeps `target` (and the heading right above it, when it fits) inside a `height`-row window. */
export function scrollTo(offset: number, target: number, height: number, total: number, headingAbove = false): number {
  if (height <= 0) return 0;
  const top = headingAbove && target > 0 ? target - 1 : target;
  let next = offset;
  if (top < next) next = top;
  if (target >= next + height) next = target - height + 1;
  return Math.max(0, Math.min(next, Math.max(0, total - height)));
}

/** A snippet of the first field that contains a term, centred on it, for rows whose title does not show the match. */
function snippet(entry: EchoesEntry, terms: readonly string[], room: number): string | undefined {
  if (!terms.length || room < 8) return undefined;
  const title = entryTitle(entry).toLowerCase();
  if (terms.every(term => title.includes(term))) return undefined;
  for (const field of [entry.prompt, entry.answer, entry.summary]) {
    const flat = clean(field).replace(/\s+/g, ' ').trim(), lower = flat.toLowerCase();
    const at = terms.map(term => lower.indexOf(term)).filter(index => index >= 0).sort((a, b) => a - b)[0];
    if (at === undefined) continue;
    const from = Math.max(0, at - Math.floor(room / 3));
    return (from > 0 ? '…' : '') + flat.slice(from);
  }
  return undefined;
}

export interface ListLook {readonly selected: boolean; readonly hovered: boolean; readonly focused: boolean; readonly windowColor: string}

/** One diary row: cursor slot, number, clock, title (and a snippet of the match), then a compact warning for interrupted rounds. */
export function entryRow(entry: EchoesEntry, terms: readonly string[], width: number, digits: number, look: ListLook): OverlaySegment[] {
  const color = accentFor(look.windowColor);
  const active = look.selected && look.focused, lead = look.selected ? '❯ ' : '  ';
  const titleColor = look.selected ? (look.focused ? color : palette.strong) : look.hovered ? color : palette.fg;
  const bold = look.selected || look.hovered;
  const number = String(entry.number).padStart(digits);
  const head: OverlaySegment[] = [{text: lead, color: active ? color : palette.muted, bold: true},
    {text: number + ' ', color: palette.muted}, {text: clock(entry.time) + '  ', color: palette.muted}];
  const tag = entry.interrupted ? ' ◌' : '';
  const used = displayWidth(head.map(part => part.text).join(''));
  const tagShown = tag && width - used - displayWidth(tag) >= 8 ? tag : '';
  const room = Math.max(0, width - used - displayWidth(tagShown));
  const title = clipEllipsis(entryTitle(entry), room);
  const body: OverlaySegment[] = highlight(title, terms, {text: '', color: titleColor, bold});
  const left = room - displayWidth(title);
  const more = snippet(entry, terms, left - 3);
  if (more && left > 6) body.push(...highlight(clipEllipsis('  ' + more, left, {collapse: false}), terms, {text: '', color: palette.muted}));
  const row = fit([...head, ...body], width - displayWidth(tagShown));
  return tagShown ? [...row, {text: tagShown, color: palette.warning}] : row;
}

/** A day heading in the shared `Label · count` form. */
export function dayRow(label: string, count: number, width: number): OverlaySegment[] {
  return fit(planGroupHeader({label, count, width}).segments, width);
}

// ── preview ────────────────────────────────────────────────────────────────

export type Section = 'You' | 'Assignment' | 'Reply' | 'Synopsis';
/** One quotable passage of a round: a paragraph, or a run of whole sentences of a long one. */
export interface Passage {readonly section: Section; readonly ordinal: number; readonly text: string}


/** The passages of a round in reading order: the prompt, the reply, then the synopsis when it says something the reply did not. */
export function entryPassages(entry: EchoesEntry): Passage[] {
  const sections: [Section, string][] = [[entry.assignment ? 'Assignment' : 'You', entry.prompt], ['Reply', entry.answer]];
  const summary = clean(entry.summary).trim();
  if (summary && !clean(entry.answer).includes(summary)) sections.push(['Synopsis', entry.summary]);
  const out: Passage[] = [];
  for (const [section, text] of sections) splitPassages(text).forEach((part, i) => out.push({section, ordinal: i + 1, text: part}));
  return out;
}

const sectionLabel = (section: Section, owner: string) => section === 'You' ? userLabel() : section === 'Assignment' ? section : section + ' · ' + owner;

/** The quote a passage becomes: the literal passage and where it came from. */
/** `Dec 19 02:48` (with the year when it is not this year): a quote outlives the day it was taken, so its date is never relative. */
export function stamp(time: number, now: number): string {
  const date = new Date(time);
  const day = date.toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
  return day + (date.getFullYear() === new Date(now).getFullYear() ? '' : ' ' + date.getFullYear()) + ' ' + clock(time);
}

export function quoteOf(entry: EchoesEntry, passage: Passage, now: number): EchoesQuote {
  const day = entry.time === undefined ? '' : ' · ' + stamp(entry.time, now);
  const who = passage.section === 'Assignment' ? 'Assignment to ' + entry.owner : passage.section === 'You' ? userLabel() : entry.owner + (passage.section === 'Synopsis' ? ' (synopsis)' : '');
  return {source: '#' + entry.number + ' · ' + who + day, text: passage.text};
}

/** Short name of a passage for footers on narrow screens: `#214 Reply ¶2 “first words…”`. */
export function passageName(entry: EchoesEntry, passage: Passage, width: number): string {
  const head = '#' + entry.number + ' ' + (passage.section === 'You' ? userLabel() : passage.section) + ' ¶' + passage.ordinal + ' ';
  const room = width - displayWidth(head) - 2;
  return room < 6 ? head.trimEnd() : head + '“' + clipEllipsis(passage.text.replace(/\s+/g, ' '), room) + '”';
}

export type PreviewLine =
  | {readonly kind: 'text'; readonly segments: Segments}
  | {readonly kind: 'passage'; readonly passage: number; readonly first: boolean; readonly segments: Segments};

export interface Preview {
  readonly lines: readonly PreviewLine[];
  readonly passages: readonly Passage[];
  /** First line of each passage. */
  readonly starts: readonly number[];
  /** Line count of each passage. */
  readonly spans: readonly number[];
  /** Whether rows reserve the right gutter for the `Quote` control. */
  readonly gutter: boolean;
}

/** The preview body of a round at `width` cells: heading, meta line, then each section with its passages wrapped under a two-cell lead. */
export function previewOf(entry: EchoesEntry, terms: readonly string[], width: number, now: number): Preview {
  const lines: PreviewLine[] = [], starts: number[] = [], spans: number[] = [];
  const text = (segments: Segments) => lines.push({kind: 'text', segments});
  const number = '#' + entry.number + '  ';
  text([{text: number, color: palette.muted}, ...highlight(clipEllipsis(entryTitle(entry), Math.max(1, width - number.length)), terms, {text: '', color: palette.strong, bold: true})]);
  const meta = [entry.time === undefined ? '' : dayLabel(entry.time, now) + ' ' + clock(entry.time), entry.owner].filter(Boolean).join(' · ');
  text([{text: clipEllipsis(meta, width), color: palette.muted}, ...(entry.interrupted ? [{text: ' · interrupted', color: palette.warning}] : [])]);
  const passages = entryPassages(entry);
  const gutter = width >= 40;
  const textWidth = Math.max(4, width - 2 - (gutter ? QUOTE_GUTTER : 0));
  let section: Section | undefined;
  passages.forEach((passage, index) => {
    if (passage.section !== section) {
      section = passage.section;
      text([]);
      text(planGroupHeader({label: sectionLabel(section, entry.owner), width}).segments);
    } else text([]);
    starts.push(lines.length);
    const rows = passage.text.split('\n').flatMap(line => wrapCells(line, textWidth, {trim: false}));
    rows.forEach((row, i) => lines.push({kind: 'passage', passage: index, first: i === 0,
      segments: highlight(row, terms, {text: '', color: passage.section === 'You' ? palette.strong : palette.fg})}));
    spans.push(rows.length);
  });
  if (!passages.length) {text([]); text([{text: 'This round has no text yet.', color: palette.muted}]);}
  return {lines, passages, starts, spans, gutter};
}

/** The passage to start on: the first that contains every term, else the first passage of the reply, else the first. */
export function initialPassage(passages: readonly Passage[], terms: readonly string[]): number {
  if (terms.length) {
    const hit = passages.findIndex(passage => {const lower = passage.text.toLowerCase(); return terms.every(term => lower.includes(term));});
    if (hit >= 0) return hit;
    const any = passages.findIndex(passage => {const lower = passage.text.toLowerCase(); return terms.some(term => lower.includes(term));});
    if (any >= 0) return any;
  }
  const reply = passages.findIndex(passage => passage.section === 'Reply');
  return reply >= 0 ? reply : 0;
}

/** One rendered preview row: lead bar for the current passage, text, and the `Quote` control on the current or hovered passage's first row. */
export function previewRow(line: PreviewLine | undefined, preview: Preview, width: number, look: {current: number; hovered?: number | undefined; quoteHovered: boolean; focused: boolean; windowColor: string}): OverlaySegment[] {
  if (!line) return fit([], width);
  if (line.kind === 'text') return fit(line.segments, width);
  const color = accentFor(look.windowColor), current = line.passage === look.current;
  const lead: OverlaySegment = current ? {text: '▎ ', color: look.focused ? color : palette.muted, bold: true}
    : {text: '  ', color: palette.muted};
  const showQuote = preview.gutter && line.first && (current || line.passage === look.hovered);
  const textWidth = width - 2 - (preview.gutter ? QUOTE_GUTTER : 0);
  const body = fit(line.segments, Math.max(0, textWidth));
  if (!preview.gutter) return [lead, ...body];
  const quote: OverlaySegment = showQuote
    ? {text: ' '.repeat(QUOTE_GUTTER - displayWidth(QUOTE_LABEL)) + QUOTE_LABEL, color: look.quoteHovered && (line.passage === look.hovered) ? color : palette.muted, bold: look.quoteHovered && line.passage === look.hovered}
    : {text: ' '.repeat(QUOTE_GUTTER)};
  return [lead, ...body, quote];
}

/** The passage whose rows overlap the window `[offset, offset + height)` nearest to `current`. */
export function visiblePassage(preview: Preview, current: number, offset: number, height: number): number {
  const visible = (index: number) => preview.starts[index]! < offset + height && preview.starts[index]! + preview.spans[index]! > offset;
  if (!preview.passages.length || visible(current)) return current;
  const shown = preview.passages.map((_, index) => index).filter(visible);
  if (!shown.length) return current;
  return shown.reduce((best, index) => Math.abs(index - current) < Math.abs(best - current) ? index : best);
}
