import {defineTool} from '../metadata.js';
import {diagnoseEdit} from './diagnostic.js';
import {EDIT_DESCRIPTION} from './prompt.js';
import {stat} from 'node:fs/promises';
import {z} from 'zod';
import {pathArg, type ToolResult} from '../types.js';
import {bytesOrMissing, type Snapshots} from '../snapshots.js';
import {normalizeAliases} from '../aliases.js';
import {formatRanges, mergeRanges, type LineRange} from '../file-views.js';
import {decodeText, encodeText, ENCODING_NAMES} from '../file-encoding.js';
import {editNoMatchRanges, editOmittedError, editUnseenError} from '../../prompts/runtime/file-changes.js';
import {findFallback, type EditSpan} from './matchers.js';
import {recordEdit, withScriptStats} from '../WriteTool/record.js';
import {WRITE_EDIT_RUN_DESCRIPTION} from '../ShellTool/prompt.js';

const editArgs = z.strictObject({
  file_path: pathArg.describe('The absolute path to the file to modify'),
  old_string: z.string().min(1).describe('The text to replace'),
  new_string: z.string().describe('The text to replace it with (must be different from old_string)'),
  replace_all: z.boolean().optional().describe('Replace all occurrences of old_string (default false)'),
  run: z.string().min(1).optional().describe(WRITE_EDIT_RUN_DESCRIPTION),
});

/** Deprecated aliases: `path`, `old_text`, `new_text` are accepted during the migration window. */
export const editSchema = z.preprocess(
  value => normalizeAliases(value, {path: 'file_path', old_text: 'old_string', new_text: 'new_string'}),
  editArgs,
);

export type EditArgs = z.infer<typeof editArgs>;

export async function executeEdit(
  args: EditArgs,
  canonicalPath: string,
  snapshots: Snapshots,
  activityId = 'task',
  signal: AbortSignal = new AbortController().signal,
  ownerId?: string,
  sessionId?: string,
  inScript = false,
  onSaved?: (bytes: Buffer, before: Buffer | null) => void,
): Promise<ToolResult> {
  return snapshots.withLock(canonicalPath, async () => {
    const size = await stat(canonicalPath).then(info => info.size).catch(error => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
    if (size > 32 * 1024 * 1024) throw new Error('File exceeds 32 MiB, use search to narrow scope');

    const before = await bytesOrMissing(canonicalPath);
    if (!before) throw new Error('File not found: ' + canonicalPath);
    if (before.length > 32 * 1024 * 1024) throw new Error('File exceeds 32 MiB. Use Grep to locate a small region and use an approved editing tool that supports larger files.');

    const decoded = decodeText(before);
    // A legacy encoding is only rewritten when it round-trips byte for byte, so an edit never changes text outside the match.
    if (decoded.encoding !== 'utf8' && !encodeText(decoded.text, decoded.encoding, decoded.bom).equals(before)) {
      throw new Error('File cannot be re-encoded as ' + ENCODING_NAMES[decoded.encoding] + ' without changing other bytes, no changes applied');
    }
    const normalized = decoded.text.replace(/\r\n/g, '\n');
    const old = args.old_string.replace(/\r\n/g, '\n');
    const replaceAll = args.replace_all ?? false;
    const first = normalized.indexOf(old);
    const spans: EditSpan[] = [];
    let replacement = args.new_string, note = '';

    if (first < 0) {
      const peer = snapshots.stalePeerWriter(canonicalPath, before, ownerId, sessionId);
      if (peer) {
        const changed = snapshots.views.unseenIn(canonicalPath, before, ownerId ?? '', sessionId);
        throw new Error(`No match found for old_string; file was updated by ${peer} since your last read — please Read the file again before editing` +
          (changed.length ? editNoMatchRanges(formatRanges(changed.slice(0, 12))) : ''));
      }
      // Only an old_string with no exact match reaches the fallbacks, and each accepts one place only (see `matchers.ts`).
      const found = findFallback(normalized, old, args.new_string.replace(/\r\n/g, '\n'), replaceAll);
      if (found?.kind === 'ambiguous') {
        throw new Error(`No match found for old_string exactly; ${found.count} places match after ${found.note}. Add surrounding context so it is unique, or re-read the file`);
      }
      if (!found) throw new Error(`No match found for old_string in ${JSON.stringify(canonicalPath)}. Use Grep with path and a distinctive fragment, then Read the matching lines. Copy the exact current text, including indentation, into old_string.`);
      spans.push(...found.spans);
      replacement = found.replacement;
      note = ' (matched after ' + found.note + ')';
    } else {
      if (!replaceAll && normalized.indexOf(old, first + 1) >= 0) {
        throw new Error('Multiple matches found; provide more context or set replace_all: true');
      }
      for (let at = first; at >= 0; at = replaceAll ? normalized.indexOf(old, at + old.length) : -1) spans.push({start: at, end: at + old.length});
    }
    // Lines another actor or process changed after this actor saw the file, whose content no note showed: do not edit blind over them.
    if (ownerId) {
      const unseen = snapshots.views.unseenIn(canonicalPath, before, ownerId, sessionId);
      const gaps = snapshots.views.omittedIn(canonicalPath, before, ownerId, sessionId);
      if (unseen.length || gaps.length) {
        const touched: LineRange[] = [], omitted: LineRange[] = [];
        let line = 1, position = 0;
        for (const span of spans) {
          for (let at = normalized.indexOf('\n', position); at >= 0 && at < span.start; at = normalized.indexOf('\n', at + 1)) line++;
          position = span.start;
          const last = line + normalized.slice(span.start, span.end).split('\n').length - 1;
          for (const range of unseen) if (range.from <= last && range.to >= line) touched.push(range);
          for (const range of gaps) if (range.from <= last && range.to >= line) omitted.push({from: Math.max(line, range.from), to: Math.min(last, range.to)});
        }
        if (touched.length) throw new Error(editUnseenError(canonicalPath, formatRanges(mergeRanges(touched).slice(0, 12))));
        if (omitted.length) throw new Error(editOmittedError(canonicalPath, formatRanges(mergeRanges(omitted).slice(0, 12))));
      }
    }

    // Match logical lines, but map offsets back to the original text before writing.
    const crlfs = decoded.text.matchAll(/\r\n/g);
    let nextCrlf = crlfs.next(), skipped = 0;
    const rawOffset = (offset: number): number => {
      while (!nextCrlf.done && nextCrlf.value.index < offset + skipped) {
        skipped++;
        nextCrlf = crlfs.next();
      }
      return offset + skipped;
    };
    const parts: string[] = [];
    let cursor = 0;
    for (const span of spans) {
      const start = rawOffset(span.start), end = rawOffset(span.end);
      let text = replacement;
      if (text.includes('\n')) {
        let lineEnd = decoded.text.indexOf('\n', start);
        if (lineEnd < 0) lineEnd = decoded.text.lastIndexOf('\n', start - 1);
        const newline = lineEnd > 0 && decoded.text[lineEnd - 1] === '\r' ? '\r\n' : '\n';
        text = text.replace(/\r?\n/g, newline);
      }
      parts.push(decoded.text.slice(cursor, start), text);
      cursor = end;
    }
    parts.push(decoded.text.slice(cursor));
    const updated = parts.join('');
    const after = encodeText(updated, decoded.encoding, decoded.bom);

    if (after.length > 32 * 1024 * 1024) throw new Error('Content exceeds 32 MiB');

    await snapshots.apply(canonicalPath, before, after, activityId, signal, ownerId, sessionId);
    onSaved?.(after, before);
    const change = recordEdit(canonicalPath, normalized, spans, replacement);
    return {
      facts: {file: inScript ? withScriptStats(change, decoded.text, updated) : change},
      text: (spans.length > 1 ? 'Applied ' + spans.length + ' replacements' : 'Applied') + note +
        (decoded.encoding === 'utf8' ? '' : ' (' + ENCODING_NAMES[decoded.encoding] + ' encoding kept)') + '.',
      isError: false,
    };
  });
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Edit', category: 'core', roles: 'all', terminalVisibility: 'card', description: 'Perform exact string replacement in a file'};
export const tool = defineTool({metadata, schema: editSchema, description: EDIT_DESCRIPTION, diagnose: diagnoseEdit});
