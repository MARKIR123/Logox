import {displayWidth as stringWidth, safeText, segmenter as graphemes} from '../terminal/text.js';
import {layoutTable, type TableInputLine} from './markdown-table.js';
import {latexToUnicode} from './latex.js';
import {renderMermaid} from './mermaid.js';

/** `button` marks the `Copy` label of a block's top rule (see `MarkdownLine.copy`). */
export interface MarkdownStyle {readonly bold?: boolean; readonly italic?: boolean; readonly code?: boolean; readonly muted?: boolean; readonly button?: boolean}
interface Piece extends MarkdownStyle {text: string; start: number; end: number}
export interface SourceCell {readonly column: number; readonly width: number; readonly start: number; readonly end: number}
export interface MarkdownLine {
  readonly text: string;
  readonly pieces: readonly (MarkdownStyle & {readonly text: string})[];
  readonly cells: readonly SourceCell[];
  readonly start: number;
  readonly end: number;
  readonly softWrap: boolean;
  readonly sourceBlock?: {readonly start: number; readonly end: number};
  readonly noSelect?: boolean;
  /**
   * The top rule of a code, math or mermaid block, or a table's top border: the columns of the `Copy` button, the text it copies and `key` (the block's
   * start offset, its hover id). The icon is persistent; the label is a paint-only overlay.
   */
  readonly copy?: BlockCopy & {readonly startCol: number; readonly endCol: number};
  /** Every row of a table: the `key` of its `copy`, so the whole table is one hover region. */
  readonly hoverKey?: number;
  /** The rule that opens or closes a code, math or mermaid block. It says so itself: the same characters may stand in somebody's text. */
  readonly fence?: 'open' | 'close';
}
export interface BlockCopy {readonly text: string; readonly label: string; readonly key: number}
function glyphWidth(glyph: string): number {
  return stringWidth(glyph);
}

// Only complete inline delimiters are interpreted. An unfinished streaming tail stays readable.
function inline(text: string, offset: number, style: MarkdownStyle = {}): Piece[] {
  const result: Piece[] = [];
  const pattern = /(`+)([^`]+?)\1|\*\*([^\n]+?)\*\*|__([^\n]+?)__|\*([^*\n]+?)\*|_([^_\n]+?)_|\[([^\]\n]+)\]\(([^)\n]+)\)|\\([\\`*_|])|\$\$(?!\s)([^\n$]+?)\$\$|(?<![\\$])\$(?!\s|[\d.,]+\$)([^\n$`]*?[^\s\\$`])\$(?!\d)|\\\(([^\n]+?)\\\)/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    if (index > cursor) result.push({...style, text: text.slice(cursor, index), start: offset + cursor, end: offset + index});
    if (match[9]) {result.push({...style, text: match[9], start: offset + index, end: offset + index + match[0].length}); cursor = index + match[0].length; continue;}
    const math = match[10] ?? match[11] ?? match[12];
    if (math !== undefined) {
      result.push({...style, code: true, text: latexToUnicode(math).replace(/\n/g, ' ') || match[0], start: offset + index, end: offset + index + match[0].length});
      cursor = index + match[0].length; continue;
    }
    const content = match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? match[7]!;
    const leading = match[1]?.length ?? (match[3] || match[4] ? 2 : 1);
    const nested = match[1]
      ? [{...style, code: true, text: content, start: offset + index + leading, end: offset + index + leading + content.length}]
      : inline(content, offset + index + leading, {...style,
        ...(match[3] || match[4] ? {bold: true} : {}), ...(match[5] || match[6] ? {italic: true} : {})});
    if (nested.length) {
      nested[0] = {...nested[0]!, start: offset + index};
      const matchEnd = offset + index + match[0].length;
      nested[nested.length - 1] = {...nested.at(-1)!, end: match[8] ? offset + index + content.length + 2 : matchEnd};
      result.push(...nested);
      if (match[8]) {
        const urlStart = offset + index + content.length + 2;
        result.push({text: ' ', start: urlStart, end: urlStart});
        result.push({text: '(' + match[8] + ')', start: urlStart, end: matchEnd, muted: true});
      }
    }
    cursor = index + match[0].length;
  }
  if (cursor < text.length) result.push({...style, text: text.slice(cursor), start: offset + cursor, end: offset + text.length});
  return result;
}

function isPlainAsciiNoTab(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

interface WrapCellSpec {
  readonly source: string;
  readonly pieces: readonly Piece[];
  readonly width: number;
  readonly offset: number;
  readonly sourceEnd: number;
  /** The unit (character, or grapheme) each line after the first begins with. */
  readonly starts: readonly number[];
}
const wrapCellsCache = new WeakMap<WrapCellSpec, readonly (readonly SourceCell[])[]>();

const shown = (glyph: string, width: number) => glyph === '\t' ? ' '.repeat(Math.min(width, 4)) : glyph;

function computeWrapCells(spec: WrapCellSpec): readonly (readonly SourceCell[])[] {
  const cached = wrapCellsCache.get(spec);
  if (cached) return cached;
  const {source, pieces, width, offset, sourceEnd, starts} = spec;
  const perLine: SourceCell[][] = [];
  let cells: SourceCell[] = [], used = 0, unit = 0, line = 0;
  let end = offset;
  const add = (cellWidth: number, start: number, cellEnd: number) => {
    if (unit++ === starts[line]) {perLine.push(cells); cells = []; used = 0; line++;}
    cells.push({column: used, width: cellWidth, start, end: cellEnd});
    used += cellWidth; end = cellEnd;
  };
  for (const piece of pieces) {
    const contentIndex = source.slice(piece.start, piece.end).indexOf(piece.text);
    if (isPlainAsciiNoTab(piece.text)) {
      const len = piece.text.length;
      for (let index = 0; index < len; index++) {
        const cellStart = index === 0 ? piece.start : contentIndex >= 0 ? piece.start + contentIndex + index : end;
        add(1, cellStart, index === len - 1 ? piece.end : contentIndex >= 0 ? piece.start + contentIndex + index + 1 : cellStart);
      }
      continue;
    }
    const parts = [...graphemes.segment(piece.text)];
    for (const [index, part] of parts.entries()) {
      const cellStart = index === 0 ? piece.start : contentIndex >= 0 ? piece.start + contentIndex + part.index : end;
      add(glyphWidth(shown(part.segment, width)), cellStart, index === parts.length - 1 ? piece.end : contentIndex >= 0 ? piece.start + contentIndex + part.index + part.segment.length : cellStart);
    }
  }
  if (cells.length) cells[cells.length - 1] = {...cells.at(-1)!, end: sourceEnd};
  perLine.push(cells);
  wrapCellsCache.set(spec, perLine);
  return perLine;
}

class LazyMarkdownLine implements MarkdownLine {
  readonly text: string;
  readonly pieces: readonly (MarkdownStyle & {readonly text: string})[];
  readonly start: number;
  readonly end: number;
  readonly softWrap: boolean;
  private readonly spec: WrapCellSpec;
  private readonly lineIndex: number;
  constructor(text: string, pieces: readonly (MarkdownStyle & {readonly text: string})[], start: number, end: number, softWrap: boolean, spec: WrapCellSpec, lineIndex: number) {
    this.text = text;
    this.pieces = pieces;
    this.start = start;
    this.end = end;
    this.softWrap = softWrap;
    this.spec = spec;
    this.lineIndex = lineIndex;
  }
  get cells(): readonly SourceCell[] {
    return computeWrapCells(this.spec)[this.lineIndex] ?? [];
  }
  toJSON() {
    return {text: this.text, pieces: this.pieces, cells: this.cells, start: this.start, end: this.end, softWrap: this.softWrap};
  }
}

/**
 * The unit each further line begins with. With `words`, a line ends after a space or beside a wide character; the space stays at the end of its line, so the
 * lines joined are still the whole text. A word wider than a line, and every line without `words`, breaks at the edge. `lead` units (a list or quote mark) never
 * stand alone.
 */
function lineStarts(widths: readonly number[], spaces: readonly boolean[], width: number, words: boolean, lead: number): number[] {
  const starts: number[] = [], count = widths.length;
  const mayBreak = (at: number) => !spaces[at] && widths[at]! > 0 && (spaces[at - 1]! || widths[at]! > 1 || widths[at - 1]! > 1);
  let ink = lead;
  while (ink < count && spaces[ink]) ink++;
  let begin = 0, used = 0, last = -1;
  for (let at = 0; at < count; at++) {
    if (words && at > ink && mayBreak(at)) last = at;
    if (used && used + widths[at]! > width) {
      let next = at;
      if (last > begin && last < at) {
        let word = widths[last]!;
        for (let end = last + 1; end < count && word <= width && !mayBreak(end); end++) word += widths[end]!;
        if (word <= width) next = last;
      }
      starts.push(next);
      begin = next; used = 0;
      for (let unit = next; unit < at; unit++) used += widths[unit]!;
    }
    used += widths[at]!;
  }
  return starts;
}

/** Plain text by the same rule: a space stays at the end of its line, never at the start of the next. */
export function wrapWords(text: string, width: number): string[] {
  const parts = [...graphemes.segment(text)].map(part => part.segment);
  const starts = lineStarts(parts.map(glyphWidth), parts.map(part => !part.trim()), Math.max(1, width), true, 0);
  return [0, ...starts].map((from, line) => parts.slice(from, starts[line]).join(''));
}

function wrapPieces(source: string, pieces: readonly Piece[], width: number, offset: number, sourceEnd: number, words = true, lead = 0): MarkdownLine[] {
  const oneLine = () => {
    const joined: (MarkdownStyle & {text: string})[] = [];
    for (const piece of pieces) append(joined, piece, piece.text);
    const text = joined.length === 1 ? joined[0]!.text : joined.map(piece => piece.text).join('');
    return [new LazyMarkdownLine(text, joined, offset, sourceEnd, false, {source, pieces, width, offset, sourceEnd, starts: []}, 0)];
  };
  if (pieces.every(piece => !piece.text.includes('\t')) && pieces.reduce((sum, piece) => sum + stringWidth(piece.text), 0) <= width) return oneLine();

  const glyphs: string[][] = [], widths: number[] = [], spaces: boolean[] = [];
  for (const piece of pieces) {
    const ascii = isPlainAsciiNoTab(piece.text);
    const parts = ascii ? piece.text.split('') : [...graphemes.segment(piece.text)].map(part => part.segment);
    glyphs.push(parts);
    for (const part of parts) {widths.push(ascii ? 1 : glyphWidth(shown(part, width))); spaces.push(!part.trim());}
  }
  const starts = lineStarts(widths, spaces, width, words, lead), spec: WrapCellSpec = {source, pieces, width, offset, sourceEnd, starts};
  const rows: MarkdownLine[] = [];
  let line: (MarkdownStyle & {text: string})[] = [], unit = 0, start = offset, end = offset;
  const flush = (softWrap: boolean) => {
    rows.push(new LazyMarkdownLine(line.map(piece => piece.text).join(''), line, start, end, softWrap, spec, rows.length));
    line = []; start = end;
  };
  pieces.forEach((piece, n) => {
    const parts = glyphs[n]!, original = piece.text;
    // Transformations (list markers, tabs, fence labels) map to the whole original token.
    const contentIndex = source.slice(piece.start, piece.end).indexOf(original);
    let from = 0, chars = 0;
    while (from < parts.length) {
      if (unit === starts[rows.length]) flush(true);
      const next = starts[rows.length], to = next === undefined ? parts.length : Math.min(parts.length, from + next - unit);
      const text = parts.slice(from, to).join('');
      append(line, piece, text.replaceAll('\t', shown('\t', width)));
      chars += text.length;
      unit += to - from; from = to;
      end = to === parts.length ? piece.end : contentIndex >= 0 ? piece.start + contentIndex + chars : end;
    }
  });
  end = sourceEnd;
  flush(false);
  return rows;
}
function append(line: (MarkdownStyle & {text: string})[], piece: Piece, text: string): void {
  const last = line.at(-1);
  if (last && last.bold === piece.bold && last.italic === piece.italic && last.code === piece.code && last.muted === piece.muted) last.text += text;
  else line.push({...piece, text});
}

interface FenceState {readonly marker: string; readonly length: number}
interface CachedBlock {
  readonly offset: number;
  readonly endOffset: number;
  readonly raw: string;
  readonly fenceAfter: FenceState | undefined;
  readonly isTable: boolean;
  /** Inside an unclosed fence or a `$$` / `\[` block that may still close: re-laid out from its start when more text arrives. */
  readonly open: boolean;
  readonly rows: readonly MarkdownLine[];
}
interface MarkdownCacheEntry {
  readonly source: string;
  readonly width: number;
  readonly copy: boolean;
  readonly blocks: readonly CachedBlock[];
  readonly rows: readonly MarkdownLine[];
}
// Two overscanned windows can be live across a sidebar or terminal width change.
const MARKDOWN_CACHE_LIMIT = 32;
const markdownCache: MarkdownCacheEntry[] = [];

function findMarkdownPrefix(source: string, width: number, copy: boolean): MarkdownCacheEntry | undefined {
  let best: MarkdownCacheEntry | undefined;
  for (let i = markdownCache.length - 1; i >= 0; i--) {
    const entry = markdownCache[i]!;
    if (entry.width !== width || entry.copy !== copy) continue;
    if (entry.source === source) return entry;
    if (source.length > entry.source.length && source.startsWith(entry.source)) {
      if (!best || entry.source.length > best.source.length) best = entry;
    }
  }
  return best;
}

function rememberMarkdown(entry: MarkdownCacheEntry): void {
  const existing = markdownCache.findIndex(item => item.width === entry.width && item.copy === entry.copy && (item.source === entry.source || entry.source.startsWith(item.source)));
  if (existing >= 0) markdownCache.splice(existing, 1);
  else if (markdownCache.length >= MARKDOWN_CACHE_LIMIT) markdownCache.shift();
  markdownCache.push(entry);
}

export const COPY_ICON = '⧉';
const COPY_BUTTON = ' ' + COPY_ICON + ' ';
const COPY_HINT = ' Copy';
const TAIL_WIDTH = stringWidth(COPY_BUTTON) + 1;
const MIN_COPY_WIDTH = TAIL_WIDTH + COPY_HINT.length + 1;

/** Keep the last rule cell (or corner) and enough line to reveal the label without moving the icon. */
function ruleRow(label: string, width: number, payload: string | undefined, start: number, end: number): MarkdownLine {
  const head = 3 + stringWidth(label) + 1;
  if (payload !== undefined && width >= MIN_COPY_WIDTH) {
    const startCol = width - TAIL_WIDTH;
    const labelled = head + COPY_HINT.length <= startCol;
    const left = labelled ? '── ' + label + ' ' + '─'.repeat(startCol - head) : '─'.repeat(startCol);
    return {fence: 'open', text: left + COPY_BUTTON + '─', pieces: [{text: left, muted: true}, {text: COPY_BUTTON, button: true}, {text: '─', muted: true}],
      cells: labelled ? [{column: 0, width: head, start, end}] : [], start, end, softWrap: false, sourceBlock: {start, end},
      copy: {startCol, endCol: width - 1, text: payload, label, key: start}};
  }
  let left = '', used = 0;
  for (const {segment} of graphemes.segment('── ' + label)) {
    const size = glyphWidth(segment);
    if (used + size > width) break;
    left += segment; used += size;
  }
  const gap = left && used < width ? ' ' : '';
  const display = left + gap + '─'.repeat(width - used - gap.length);
  return {fence: 'open', text: display, pieces: [{text: display, muted: true}], cells: left ? [{column: 0, width: used, start, end}] : [],
    start, end, softWrap: false, sourceBlock: {start, end}};
}

/** A block's closing rule: a plain `─` line (the block's one `Copy` lives on its top rule). `source` rows map to a source range (a closing fence); the others are decoration that selection skips. */
function closeRule(width: number, start: number, end: number, source?: boolean): MarkdownLine {
  const text = '─'.repeat(width), mapped = source ? {sourceBlock: {start, end}} : {noSelect: true};
  return {fence: 'close', text, pieces: [{text, muted: true}], cells: [], start, end, softWrap: false, ...mapped};
}

/** Only the last five single-cell border glyphs change. Never index a wide language label by terminal column. */
export function borderWithCopy(line: MarkdownLine): MarkdownLine['pieces'] {
  const [left, button, corner] = line.pieces;
  return [{text: left!.text.slice(0, -COPY_HINT.length), muted: true}, {text: COPY_HINT + button!.text, button: true}, corner!];
}

/** A display-math block starting at `input[index]` (`$$ … $$` or `\[ … \]`, one line or several): its LaTeX and last line; 'open' while the end is not written yet. */
function mathBlockAt(input: readonly TableInputLine[], index: number): {readonly last: number; readonly latex: string} | 'open' | undefined {
  const first = input[index]!.raw.trim();
  for (const [open, close] of [['$$', '$$'], ['\\[', '\\]']] as const) {
    if (!first.startsWith(open)) continue;
    const rest = first.slice(open.length), at = rest.indexOf(close);
    if (at >= 0) return rest.slice(at + close.length).trim() ? undefined : {last: index, latex: rest.slice(0, at).trim()};
    const lines = [rest];
    for (let next = index + 1; next < input.length && next < index + 80; next++) {
      const text = input[next]!.raw.trim();
      if (!text) return next === input.length - 1 ? 'open' : undefined;
      const end = text.indexOf(close);
      if (end >= 0) return text.slice(end + close.length).trim() ? undefined : {last: next, latex: [...lines, text.slice(0, end)].join('\n').trim()};
      lines.push(text);
    }
    return index + 80 > input.length ? 'open' : undefined;
  }
  return undefined;
}

/** The line of the fence that closes the one at `input[index]` (undefined while unclosed). */
function fenceClose(input: readonly TableInputLine[], index: number, marker: string, length: number): number | undefined {
  for (let next = index + 1; next < input.length; next++) {
    const close = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(safeText(input[next]!.raw));
    if (close && close[1]![0] === marker && close[1]!.length >= length && !close[2]!.trim()) return next;
  }
  return undefined;
}

/** A terminal view of common Markdown, with display cells mapped back to the untouched source. `copy` adds the `Copy` button to the top rule of code, tables, math and mermaid blocks. */
export function layoutMarkdown(source: string, width: number, copy = false): readonly MarkdownLine[] {
  width = Math.max(1, width);
  // Short prose needs no block parser or streaming prefix lookup on a cold history mount.
  // Keep the normal wrapper for wide characters, selection offsets and line breaks.
  if (source.length <= width && /^[\p{L}\p{N}][\p{L}\p{N} ,!?，。！？]*$/u.test(source)) {
    return wrapPieces(source, [{text: source, start: 0, end: source.length}], width, 0, source.length);
  }
  const cached = findMarkdownPrefix(source, width, copy);
  if (cached && cached.source === source) return cached.rows;

  const blocks: CachedBlock[] = [];
  const rows: MarkdownLine[] = [];
  let offset = 0;
  let fence: FenceState | undefined;

  if (cached && cached.blocks.length > 1) {
    // Re-parse from at least the last line of the cached source, stepping back past any trailing table or pipe-bearing line
    // so newly appended delimiter rows (`| --- |`) can turn the preceding line into a table identically to a full parse.
    let keep = cached.blocks.length - 1;
    while (keep > 0) {
      const prev = cached.blocks[keep - 1]!;
      if (prev.open || prev.isTable || prev.raw.includes('|')) keep--;
      else break;
    }
    if (keep > 0) {
      for (let i = 0; i < keep; i++) {
        const block = cached.blocks[i]!;
        blocks.push(block);
        for (const row of block.rows) rows.push(row);
      }
      const lastKept = cached.blocks[keep - 1]!;
      offset = lastKept.endOffset + 1;
      fence = lastKept.fenceAfter;
    }
  }

  let pending = false; // an opener whose end is not written yet: it and everything after it stay open
  const input: TableInputLine[] = [];
  const tail = offset > 0 ? source.slice(offset) : source;
  for (const raw of tail.split('\n')) {input.push({raw, offset}); offset += raw.length + 1;}
  for (let lineIndex = 0; lineIndex < input.length; lineIndex++) {
    const {raw, offset} = input[lineIndex]!;
    if (!fence) {
      const table = layoutTable(input, lineIndex, width, (text, start, cellWidth, bold = false) =>
        wrapPieces(source, inline(safeText(text), start, bold ? {bold: true} : {}), cellWidth, start, start + text.length));
      if (table) {
        const lastTableLine = input[lineIndex + table.consumed - 1]!;
        const endOffset = lastTableLine.offset + lastTableLine.raw.length;
        // Table borders consist exclusively of single-cell box glyphs. Keep the corner and all body rows intact.
        const tableRows = table.rows, top = tableRows[0]!, tableWidth = stringWidth(top.text);
        if (copy && tableWidth >= MIN_COPY_WIDTH) {
          for (const row of tableRows) Object.assign(row, {hoverKey: offset});
          const startCol = tableWidth - TAIL_WIDTH, left = top.text.slice(0, startCol), corner = top.text.slice(-1);
          Object.assign(top, { // Keep the original border text for selection.
            pieces: [{text: left, muted: true}, {text: COPY_BUTTON, button: true}, {text: corner, muted: true}],
            copy: {startCol, endCol: tableWidth - 1, text: source.slice(offset, endOffset), label: 'table', key: offset}});
        }
        blocks.push({offset, endOffset, raw, fenceAfter: undefined, isTable: true, open: pending, rows: tableRows});
        for (const row of tableRows) rows.push(row);
        lineIndex += table.consumed - 1;
        continue;
      }
      const math = pending ? undefined : mathBlockAt(input, lineIndex);
      if (math === 'open') pending = true;
      else if (math) {
        const last = input[math.last]!, endOffset = last.offset + last.raw.length;
        const body = (latexToUnicode(math.latex) || math.latex).split('\n').filter(line => line.trim());
        const blockRows: MarkdownLine[] = [ruleRow('math', width, copy && math.latex ? math.latex : undefined, offset, endOffset)];
        for (const line of body) blockRows.push(...wrapPieces(source, [{text: line, code: true, start: offset, end: endOffset}], width, offset, endOffset, false));
        blockRows.push(closeRule(width, endOffset, endOffset));
        blocks.push({offset, endOffset, raw, fenceAfter: undefined, isTable: false, open: false, rows: blockRows});
        for (const row of blockRows) rows.push(row);
        lineIndex = math.last;
        continue;
      }
    }
    const text = safeText(raw);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    let pieces: Piece[], words = true, lead = 0;
    if (marker && (!fence || (marker[1]![0] === fence.marker && marker[1]!.length >= fence.length && !marker[2]!.trim()))) {
      const closing = Boolean(fence);
      const lang = marker[2]!.trim(), closeAt = closing ? undefined : fenceClose(input, lineIndex, marker[1]![0]!, marker[1]!.length);
      if (!closing && closeAt !== undefined && /^mermaid$/i.test(lang.split(/\s/)[0]!)) {
        // A closed mermaid fence becomes a diagram when it renders; otherwise it stays a code block below. Its rows map to the whole block.
        const last = input[closeAt]!, endOffset = last.offset + last.raw.length;
        const code = closeAt > lineIndex + 1 ? source.slice(input[lineIndex + 1]!.offset, input[closeAt - 1]!.offset + input[closeAt - 1]!.raw.length) : '';
        const diagram = renderMermaid(code, width);
        if (diagram) {
          const cell = (line: string): SourceCell[] => [{column: 0, width: stringWidth(line), start: offset, end: endOffset}];
          const blockRows: MarkdownLine[] = [ruleRow('mermaid', width, copy ? code : undefined, offset, endOffset),
            ...diagram.map((line): MarkdownLine => ({text: line, pieces: [{text: line}], cells: cell(line), start: offset, end: endOffset, softWrap: false, sourceBlock: {start: offset, end: endOffset}})),
            closeRule(width, endOffset, endOffset)];
          blocks.push({offset, endOffset, raw, fenceAfter: undefined, isTable: false, open: pending, rows: blockRows});
          for (const row of blockRows) rows.push(row);
          lineIndex = closeAt;
          continue;
        }
      }
      let fenceRow: MarkdownLine;
      if (closing) {
        fence = undefined;
        fenceRow = closeRule(width, offset, offset + raw.length, true);
      } else {
        // The opening rule stays on one full row, even when its language label is long; `Copy` appears once the fence is closed and holds code.
        const code = closeAt !== undefined && closeAt > lineIndex + 1 ? source.slice(input[lineIndex + 1]!.offset, input[closeAt - 1]!.offset + input[closeAt - 1]!.raw.length) : '';
        fenceRow = ruleRow(lang || 'code', width, copy && code.trim() ? code : undefined, offset, offset + raw.length);
        fence = {marker: marker[1]![0]!, length: marker[1]!.length};
      }
      blocks.push({offset, endOffset: offset + raw.length, raw, fenceAfter: fence, isTable: false, open: Boolean(fence) || pending, rows: [fenceRow]});
      rows.push(fenceRow);
      continue;
    } else if (fence || (/^ {4}|^\t/.test(text) && !/^\s*(?:[-+*]|\d+[.)])\s+/.test(text))) {
      pieces = []; words = false;
      let cursor = 0;
      for (const match of text.matchAll(/\t/g)) {
        if (match.index > cursor) pieces.push({text: text.slice(cursor, match.index), start: offset + cursor, end: offset + match.index, code: true});
        pieces.push({text: '    ', start: offset + match.index, end: offset + match.index + 1, code: true});
        cursor = match.index + 1;
      }
      if (cursor < text.length) pieces.push({text: text.slice(cursor), start: offset + cursor, end: offset + raw.length, code: true});
    } else {
      const heading = /^ {0,3}#{1,6}\s+/.exec(text);
      const list = /^(\s*)(?:[-+*]|\d+[.)])\s+/.exec(text);
      const quote = /^ {0,3}>\s?/.exec(text);
      const prefix = heading?.[0] ?? quote?.[0] ?? list?.[0] ?? '';
      pieces = inline(text.slice(prefix.length), offset + prefix.length, heading ? {bold: true} : quote ? {italic: true, muted: true} : {});
      if (list || quote) {
        const mark = list ? (list[1] ?? '') + (/\d/.test(prefix) ? prefix.trim() + ' ' : '• ') : '│ ';
        pieces.unshift({text: mark, start: offset, end: offset + prefix.length, muted: true});
        lead = mark.length;
      }
      else if (prefix && pieces.length) pieces[0] = {...pieces[0]!, start: offset};
      if (!pieces.length && raw.length) pieces = [{text, start: offset, end: offset + raw.length}];
    }
    const lineRows = wrapPieces(source, pieces, width, offset, offset + raw.length, words, lead);
    blocks.push({offset, endOffset: offset + raw.length, raw, fenceAfter: fence, isTable: false, open: Boolean(fence) || pending, rows: lineRows});
    for (const row of lineRows) rows.push(row);
  }
  rememberMarkdown({source, width, copy, blocks, rows});
  return rows;
}
