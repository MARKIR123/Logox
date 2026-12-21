/**
 * Splits Echoes preview text into quotable passages. Handles fenced code blocks
 * (keeping language tags, blank lines and whole lines), preserves original
 * indentation, and splits long prose at sentences, lines, words, then graphemes.
 */
import {graphemes} from '../input/editor.js';
import {safeText} from '../terminal/text.js';

/** The longest passage one quote carries; fenced blocks split only on whole lines. */
export const QUOTE_MAX = 320;

const CLOSERS = `"'’”)]」』`;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

const clean = (text: string) => safeText(text.replace(/\r\n?/g, '\n')).replace(/\t/g, '  ');
const isAsciiEnd = (ch: string) => ch === '.' || ch === '!' || ch === '?';
const isCjkEnd = (ch: string) => ch === '。' || ch === '！' || ch === '？';

function hardSplit(text: string, max: number): string[] {
  const out: string[] = [];
  let piece = '';
  for (const glyph of graphemes(text)) {
    if (piece && piece.length + glyph.length > max) {
      if (piece.trim()) out.push(piece.trimEnd());
      piece = '';
    }
    piece += glyph;
  }
  if (piece.trim()) out.push(piece.trimEnd());
  return out;
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n') {
      out.push(text.slice(start, i + 1));
      start = ++i;
      continue;
    }
    if (isAsciiEnd(ch) || isCjkEnd(ch)) {
      let hasCjk = isCjkEnd(ch);
      let end = i + 1;
      while (end < text.length && (isAsciiEnd(text[end]!) || isCjkEnd(text[end]!))) {
        if (isCjkEnd(text[end]!)) hasCjk = true;
        end++;
      }
      let close = end;
      while (close < text.length && CLOSERS.includes(text[close]!)) close++;
      if (hasCjk || close === text.length || /\s/.test(text[close]!)) {
        while (close < text.length && (text[close] === ' ' || text[close] === '\t')) close++;
        if (close < text.length && text[close] === '\n') close++;
        out.push(text.slice(start, close));
        start = i = close;
        continue;
      }
      i = close;
      continue;
    }
    i++;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function splitWords(line: string, max: number): string[] {
  const tokens = line.match(/^[ \t]*\S+[ \t]*|\S+[ \t]*/g);
  if (!tokens) return [];
  const out: string[] = [];
  let current = '';
  for (const token of tokens) {
    if (!current) {
      if (token.trimEnd().length <= max) current = token;
      else out.push(...hardSplit(token.trimEnd(), max));
      continue;
    }
    if ((current + token).trimEnd().length <= max) {
      current += token;
      continue;
    }
    if (current.trim()) out.push(current.trimEnd());
    const next = token.replace(/^[ \t]+/, '');
    if (next.trimEnd().length <= max) current = next;
    else {
      out.push(...hardSplit(next.trimEnd(), max));
      current = '';
    }
  }
  if (current.trim()) out.push(current.trimEnd());
  return out;
}

function splitLines(text: string, max: number): string[] {
  const parts = text.split('\n');
  const units = parts.map((line, idx) => (idx < parts.length - 1 ? line + '\n' : line));
  const out: string[] = [];
  let current = '';
  for (const unit of units) {
    if (!current) {
      if (unit.trimEnd().length <= max) current = unit;
      else out.push(...splitWords(unit.replace(/\n$/, ''), max));
      continue;
    }
    if ((current + unit).trimEnd().length <= max) {
      current += unit;
      continue;
    }
    if (current.trim()) out.push(current.trimEnd());
    if (unit.trimEnd().length <= max) current = unit;
    else {
      out.push(...splitWords(unit.replace(/\n$/, ''), max));
      current = '';
    }
  }
  if (current.trim()) out.push(current.trimEnd());
  return out;
}

function splitProse(paragraph: string, max: number): string[] {
  const body = paragraph.replace(/^\n+|\s+$/g, '');
  if (!body.trim()) return [];
  if (body.length <= max) return [body];
  const sentences = splitSentences(body);
  const out: string[] = [];
  let current = '';
  let afterNewline = true;
  const splitLong = (unit: string) =>
    unit.includes('\n') ? splitLines(unit, max) : splitWords(unit, max);
  for (const raw of sentences) {
    const unit = afterNewline ? raw : raw.replace(/^[ \t]+/, '');
    if (!unit.trim()) {
      afterNewline = raw.endsWith('\n');
      continue;
    }
    if (!current) {
      if (unit.trimEnd().length <= max) {
        current = unit;
        afterNewline = unit.endsWith('\n');
      } else {
        out.push(...splitLong(unit));
        afterNewline = raw.endsWith('\n');
      }
      continue;
    }
    if ((current + unit).trimEnd().length <= max) {
      current += unit;
      afterNewline = unit.endsWith('\n');
      continue;
    }
    if (current.trim()) out.push(current.trimEnd());
    const next = current.endsWith('\n') ? raw : raw.replace(/^[ \t]+/, '');
    if (next.trimEnd().length <= max) {
      current = next;
      afterNewline = next.endsWith('\n');
    } else {
      out.push(...splitLong(next));
      current = '';
      afterNewline = raw.endsWith('\n');
    }
  }
  if (current.trim()) out.push(current.trimEnd());
  return out;
}

function splitFence(open: string, body: readonly string[], close: string | undefined, max: number): string[] {
  const wrap = (lines: readonly string[]) =>
    [open, ...lines, ...(close !== undefined ? [close] : [])].join('\n');
  const whole = wrap(body);
  if (whole.length <= max || body.length === 0) return [whole];
  const out: string[] = [];
  let group: string[] = [];
  for (const line of body) {
    if (group.length === 0) {
      group = [line];
      if (wrap(group).length > max) {
        out.push(wrap(group));
        group = [];
      }
      continue;
    }
    if (wrap([...group, line]).length <= max) {
      group.push(line);
      continue;
    }
    out.push(wrap(group));
    group = [line];
    if (wrap(group).length > max) {
      out.push(wrap(group));
      group = [];
    }
  }
  if (group.length > 0) out.push(wrap(group));
  return out;
}

function matchFenceOpen(line: string): {marker: string; length: number} | undefined {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return undefined;
  const fence = match[1]!;
  const info = match[2]!;
  if (fence[0] === '`' && info.includes('`')) return undefined;
  return {marker: fence[0]!, length: fence.length};
}

function isFenceClose(line: string, marker: string, length: number): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  return Boolean(match && match[1]![0] === marker && match[1]!.length >= length);
}

/** Splits text into quotable passages of at most `max` characters where possible. */
export function splitPassages(text: string, max = QUOTE_MAX): string[] {
  const limit = Math.max(1, max);
  const lines = clean(text).split('\n');
  const out: string[] = [];
  let prose: string[] = [];
  const flushProse = () => {
    if (!prose.length) return;
    out.push(...splitProse(prose.join('\n'), limit));
    prose = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = matchFenceOpen(line);
    if (fence) {
      flushProse();
      const body: string[] = [];
      let close: string | undefined;
      i++;
      while (i < lines.length) {
        const inner = lines[i]!;
        if (isFenceClose(inner, fence.marker, fence.length)) {
          close = inner;
          i++;
          break;
        }
        body.push(inner);
        i++;
      }
      out.push(...splitFence(line, body, close, limit));
      continue;
    }
    if (/^[ \t]*$/.test(line)) {
      flushProse();
      i++;
      continue;
    }
    prose.push(line);
    i++;
  }
  flushProse();
  return out;
}
