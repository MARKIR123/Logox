import {diffLines, structuredPatch} from 'diff';
import {z} from 'zod';
import type {EditSpan} from '../EditTool/matchers.js';

const MAX_INPUT = 128 * 1024;
const MAX_CHANGES = 512;
const MAX_ROWS = 96;
const MAX_PREVIEW = 12 * 1024;
const count = z.number().int().nonnegative();
const hunk = z.strictObject({
  oldStart: count.positive(), newStart: count.positive(), oldLines: count, newLines: count,
  lines: z.array(z.string().max(MAX_PREVIEW)).max(MAX_ROWS),
});

/** Per-call evidence, never a lookup by path. Absent stats mean unknown, not zero. */
export const fileChangeSchema = z.strictObject({
  path: z.string().min(1), kind: z.enum(['create', 'overwrite', 'edit']), replacements: count.positive().optional(),
  stats: z.strictObject({added: count, removed: count}).optional(),
  hunks: z.array(hunk).max(MAX_ROWS).optional(), truncated: z.boolean().optional(),
});
export type FileChange = z.infer<typeof fileChangeSchema>;

function newlines(text: string, start = 0, end = text.length): number {
  let n = 0;
  for (let i = start; i < end; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/** Only changed lines, never context. Redact file text outside the edit spans, including inline prefixes and suffixes. */
function compare(change: FileChange, before: string, after: string, offset = 0, visible?: [string[], string[]]): FileChange {
  if (before.length + after.length > MAX_INPUT || newlines(before) + newlines(after) > 12000) return change;
  // A comparison failure must not turn a committed write into a failed tool call.
  let patch;
  try {patch = structuredPatch('', '', before, after, '', '', {context: 0, maxEditLength: MAX_CHANGES});}
  catch {return change;}
  if (!patch) return change;
  const stats = {added: 0, removed: 0};
  const hunks: NonNullable<FileChange['hunks']> = [];
  let budget = MAX_PREVIEW, rows = MAX_ROWS;
  for (const part of patch.hunks) {
    stats.added += part.newLines;
    stats.removed += part.oldLines;
    if (rows <= 0) continue;
    const lines: string[] = [];
    let old = part.oldStart - 1, next = part.newStart - 1;
    for (const raw of part.lines) {
      if (raw.startsWith('\\')) continue;
      const line = raw.startsWith('-') ? '-' + (visible?.[0][old++] ?? '…') : visible ? '+' + visible[1][next++] : raw.replace(/\r$/, '');
      budget -= Buffer.byteLength(JSON.stringify(line));
      if (budget < 0 || rows === 0) {rows = 0; break;}
      rows--;
      lines.push(line);
    }
    if (lines.length) hunks.push({...part, oldStart: part.oldStart + offset, newStart: part.newStart + offset, lines});
  }
  return {...change, stats, hunks, ...(MAX_ROWS - rows < stats.added + stats.removed || budget < 0 ? {truncated: true} : {})};
}

/** Script nodes can still show counts when a full preview exceeds its smaller budget. */
export function withScriptStats(change: FileChange, before: string | undefined, after: string): FileChange {
  if (change.stats || before === undefined || before.length + after.length > 2 * 1024 * 1024) return change;
  try {
    const changes = diffLines(before, after, {stripTrailingCr: true, maxEditLength: 2048, timeout: 40});
    if (!changes) return change;
    const stats = {added: 0, removed: 0};
    for (const part of changes) {
      if (part.added) stats.added += part.count;
      if (part.removed) stats.removed += part.count;
    }
    return {...change, stats};
  } catch {return change;}
}

/** null = new file; undefined = existing file without decodable text. */
export function recordWrite(path: string, content: string, before: string | null | undefined): FileChange {
  if (before === null) {
    const added = newlines(content) + (content && !content.endsWith('\n') ? 1 : 0);
    return {path, kind: 'create', stats: {added, removed: 0}};
  }
  const change: FileChange = {path, kind: 'overwrite'};
  if (before === undefined || before.length + content.length > MAX_INPUT) return change;
  return compare(change, before, content);
}

/** Diff just the affected whole-line window. A small edit remains cheap even near the end of a large file. */
export function recordEdit(path: string, text: string, spans: readonly EditSpan[], replacement: string): FileChange {
  const change: FileChange = {path, kind: 'edit', replacements: spans.length};
  if (spans.length > MAX_CHANGES || replacement.length * spans.length > MAX_INPUT) return change;
  const first = spans[0]!.start, last = spans.at(-1)!.end;
  const start = first ? text.lastIndexOf('\n', first - 1) + 1 : 0;
  const newline = text.indexOf('\n', last);
  const end = newline < 0 ? text.length : newline + 1;
  if (end - start > MAX_INPUT) return change;
  const inserted = replacement.replace(/\r\n/g, '\n');
  let pos = start, after = '', minus = '', plus = '';
  for (const span of spans) {
    const gap = text.slice(pos, span.start);
    const mask = gap.replace(/[^\n]+/g, '…');
    after += gap + inserted;
    minus += mask + text.slice(span.start, span.end);
    plus += mask + inserted;
    pos = span.end;
  }
  // Do not pull an identical following line into a whole-line deletion: a diff could move the deletion there.
  const stop = text[last - 1] === '\n' && (!after || after.endsWith('\n')) ? last : end;
  const tail = text.slice(pos, stop);
  const mask = tail.replace(/[^\n]+/g, '…');
  return compare(change, text.slice(start, stop), after + tail, newlines(text, 0, start), [(minus + mask).split('\n'), (plus + mask).split('\n')]);
}
