import {displayWidth as stringWidth, safeText} from '../terminal/text.js';
import {layoutTable, type TableInputLine} from './markdown-table.js';

export interface MarkdownStyle {readonly bold?: boolean; readonly italic?: boolean; readonly code?: boolean; readonly muted?: boolean}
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
}
const graphemes = new Intl.Segmenter('zh', {granularity: 'grapheme'});
function glyphWidth(glyph: string): number {
  return stringWidth(glyph);
}

// Only complete inline delimiters are interpreted. An unfinished streaming tail stays readable.
function inline(text: string, offset: number, style: MarkdownStyle = {}): Piece[] {
  const result: Piece[] = [];
  const pattern = /(`+)([^`]+?)\1|\*\*([^\n]+?)\*\*|__([^\n]+?)__|\*([^*\n]+?)\*|_([^_\n]+?)_|\[([^\]\n]+)\]\(([^)\n]+)\)|\\([\\`*_|])/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    if (index > cursor) result.push({...style, text: text.slice(cursor, index), start: offset + cursor, end: offset + index});
    if (match[9]) {result.push({...style, text: match[9], start: offset + index, end: offset + index + match[0].length}); cursor = index + match[0].length; continue;}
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
}
const wrapCellsCache = new WeakMap<WrapCellSpec, readonly (readonly SourceCell[])[]>();

function computeWrapCells(spec: WrapCellSpec): readonly (readonly SourceCell[])[] {
  const cached = wrapCellsCache.get(spec);
  if (cached) return cached;
  const {source, pieces, width, offset, sourceEnd} = spec;
  const perLine: SourceCell[][] = [];
  let cells: SourceCell[] = [], used = 0;
  let end = offset;
  for (const piece of pieces) {
    const contentIndex = source.slice(piece.start, piece.end).indexOf(piece.text);
    if (isPlainAsciiNoTab(piece.text)) {
      const len = piece.text.length;
      for (let index = 0; index < len; index++) {
        if (used && used + 1 > width) {perLine.push(cells); cells = []; used = 0;}
        const cellStart = index === 0 ? piece.start : contentIndex >= 0 ? piece.start + contentIndex + index : end;
        const cellEnd = index === len - 1 ? piece.end : contentIndex >= 0 ? piece.start + contentIndex + index + 1 : cellStart;
        cells.push({column: used, width: 1, start: cellStart, end: cellEnd});
        used += 1; end = cellEnd;
      }
      continue;
    }
    const parts = [...graphemes.segment(piece.text)];
    for (const [index, part] of parts.entries()) {
      const displayed = part.segment === '\t' ? ' '.repeat(Math.min(width, 4)) : part.segment;
      const cellWidth = glyphWidth(displayed);
      if (used && used + cellWidth > width) {perLine.push(cells); cells = []; used = 0;}
      const cellStart = index === 0 ? piece.start : contentIndex >= 0 ? piece.start + contentIndex + part.index : end;
      const cellEnd = index === parts.length - 1 ? piece.end : contentIndex >= 0 ? piece.start + contentIndex + part.index + part.segment.length : cellStart;
      cells.push({column: used, width: cellWidth, start: cellStart, end: cellEnd});
      used += cellWidth; end = cellEnd;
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

function wrapPieces(source: string, pieces: readonly Piece[], width: number, offset: number, sourceEnd: number): MarkdownLine[] {
  const spec: WrapCellSpec = {source, pieces, width, offset, sourceEnd};
  if (pieces.length === 1) {
    const piece = pieces[0]!;
    const text = piece.text;
    if (!text.includes('\t') && stringWidth(text) <= width) {
      return [new LazyMarkdownLine(text, [piece], offset, sourceEnd, false, spec, 0)];
    }
  }
  const rows: MarkdownLine[] = [];
  let linePieces: (MarkdownStyle & {text: string})[] = [], used = 0;
  let start = offset, end = offset;
  const appendPiece = (piece: Piece, text: string) => {
    const last = linePieces.length > 0 ? linePieces[linePieces.length - 1] : undefined;
    if (last && last.bold === piece.bold && last.italic === piece.italic && last.code === piece.code && last.muted === piece.muted) last.text += text;
    else linePieces.push({...piece, text});
  };
  const flush = (softWrap: boolean) => {
    const text = linePieces.length === 1 ? linePieces[0]!.text : linePieces.map(piece => piece.text).join('');
    rows.push(new LazyMarkdownLine(text, linePieces, start, end, softWrap, spec, rows.length));
    linePieces = []; used = 0; start = end;
  };
  for (const piece of pieces) {
    const text = piece.text;
    if (!text.includes('\t')) {
      const pieceW = stringWidth(text);
      if (used + pieceW <= width) {
        appendPiece(piece, text);
        used += pieceW;
        end = piece.end;
        continue;
      }
      if (isPlainAsciiNoTab(text)) {
        const len = text.length;
        const contentIndex = source.slice(piece.start, piece.end).indexOf(text);
        let pos = 0;
        while (pos < len) {
          if (used >= width) flush(true);
          const room = width - used;
          const take = Math.min(room, len - pos);
          const chunk = take === len ? text : text.slice(pos, pos + take);
          appendPiece(piece, chunk);
          used += take;
          pos += take;
          end = pos === len ? piece.end : contentIndex >= 0 ? piece.start + contentIndex + pos : end;
        }
        continue;
      }
    }
    const contentIndex = source.slice(piece.start, piece.end).indexOf(text);
    const parts = [...graphemes.segment(text)];
    for (const [index, part] of parts.entries()) {
      const displayed = part.segment === '\t' ? ' '.repeat(Math.min(width, 4)) : part.segment;
      const cellWidth = glyphWidth(displayed);
      if (used && used + cellWidth > width) flush(true);
      // Transformations (list markers, tabs, fence labels) map to the whole original token.
      const cellStart = index === 0 ? piece.start : contentIndex >= 0 ? piece.start + contentIndex + part.index : end;
      const cellEnd = index === parts.length - 1 ? piece.end : contentIndex >= 0 ? piece.start + contentIndex + part.index + part.segment.length : cellStart;
      appendPiece(piece, displayed);
      used += cellWidth; end = cellEnd;
    }
  }
  end = sourceEnd;
  flush(false);
  return rows;
}

interface FenceState {readonly marker: string; readonly length: number}
interface CachedBlock {
  readonly offset: number;
  readonly endOffset: number;
  readonly raw: string;
  readonly fenceAfter: FenceState | undefined;
  readonly isTable: boolean;
  readonly rows: readonly MarkdownLine[];
}
interface MarkdownCacheEntry {
  readonly source: string;
  readonly width: number;
  readonly blocks: readonly CachedBlock[];
  readonly rows: readonly MarkdownLine[];
}
const MARKDOWN_CACHE_LIMIT = 12;
const markdownCache: MarkdownCacheEntry[] = [];

function findMarkdownPrefix(source: string, width: number): MarkdownCacheEntry | undefined {
  let best: MarkdownCacheEntry | undefined;
  for (let i = markdownCache.length - 1; i >= 0; i--) {
    const entry = markdownCache[i]!;
    if (entry.width !== width) continue;
    if (entry.source === source) return entry;
    if (source.length > entry.source.length && source.startsWith(entry.source)) {
      if (!best || entry.source.length > best.source.length) best = entry;
    }
  }
  return best;
}

function rememberMarkdown(entry: MarkdownCacheEntry): void {
  const existing = markdownCache.findIndex(item => item.width === entry.width && (item.source === entry.source || entry.source.startsWith(item.source)));
  if (existing >= 0) markdownCache.splice(existing, 1);
  else if (markdownCache.length >= MARKDOWN_CACHE_LIMIT) markdownCache.shift();
  markdownCache.push(entry);
}

/** A terminal view of common Markdown, with display cells mapped back to the untouched source. */
export function layoutMarkdown(source: string, width: number): readonly MarkdownLine[] {
  width = Math.max(1, width);
  const cached = findMarkdownPrefix(source, width);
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
      if (prev.isTable || prev.raw.includes('|')) keep--;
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
        blocks.push({offset, endOffset: lastTableLine.offset + lastTableLine.raw.length, raw, fenceAfter: undefined, isTable: true, rows: table.rows});
        for (const row of table.rows) rows.push(row);
        lineIndex += table.consumed - 1;
        continue;
      }
    }
    const text = safeText(raw);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    let pieces: Piece[];
    if (marker && (!fence || (marker[1]![0] === fence.marker && marker[1]!.length >= fence.length && !marker[2]!.trim()))) {
      const closing = Boolean(fence);
      fence = closing ? undefined : {marker: marker[1]![0]!, length: marker[1]!.length};
      // Keep the fence on one full-width row, even when its language label is long.
      let label = '', used = 0;
      if (!closing) for (const {segment} of graphemes.segment('── ' + (marker[2]!.trim() || 'code'))) {
        const size = glyphWidth(segment);
        if (used + size > width) break;
        label += segment; used += size;
      }
      const gap = label && used < width ? ' ' : '';
      const display = label + gap + '─'.repeat(width - used - gap.length);
      const fenceRow: MarkdownLine = {text: display, pieces: [{text: display, muted: true}],
        cells: label ? [{column: 0, width: used, start: offset, end: offset + raw.length}] : [],
        start: offset, end: offset + raw.length, softWrap: false, sourceBlock: {start: offset, end: offset + raw.length}};
      blocks.push({offset, endOffset: offset + raw.length, raw, fenceAfter: fence, isTable: false, rows: [fenceRow]});
      rows.push(fenceRow);
      continue;
    } else if (fence || (/^ {4}|^\t/.test(text) && !/^\s*(?:[-+*]|\d+[.)])\s+/.test(text))) {
      pieces = [];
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
      if (list || quote) pieces.unshift({text: list ? (list[1] ?? '') + (/\d/.test(prefix) ? prefix.trim() + ' ' : '• ') : '│ ', start: offset, end: offset + prefix.length, muted: true});
      else if (prefix && pieces.length) pieces[0] = {...pieces[0]!, start: offset};
      if (!pieces.length && raw.length) pieces = [{text, start: offset, end: offset + raw.length}];
    }
    const lineRows = wrapPieces(source, pieces, width, offset, offset + raw.length);
    blocks.push({offset, endOffset: offset + raw.length, raw, fenceAfter: fence, isTable: false, rows: lineRows});
    for (const row of lineRows) rows.push(row);
  }
  rememberMarkdown({source, width, blocks, rows});
  return rows;
}
