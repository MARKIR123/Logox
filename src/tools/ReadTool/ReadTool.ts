import {defineTool} from '../metadata.js';
import {diagnoseRead} from './diagnostic.js';
import {isUtf8} from 'node:buffer';
import {open, stat, type FileHandle} from 'node:fs/promises';
import {z} from 'zod';
import {pathArg, type ToolResult} from '../types.js';
import {bytesOrMissing, type Snapshots} from '../snapshots.js';
import {normalizeAliases} from '../aliases.js';
import {decodeText} from '../file-encoding.js';
import {VIEW_FILE_BYTES} from '../file-views.js';
import {hasCompletePngData} from './png-data.js';
import {READ_DESCRIPTION, readContinuation} from './prompt.js';
import {imageSize} from './image-size.js';

const readArgs = z.strictObject({
  file_path: pathArg.describe('The absolute path to the file to read'),
  offset: z.number().int().positive().optional().describe('The line number to start reading from (1-indexed). Only provide if the file is too large to read at once.'),
  limit: z.number().int().min(1).max(2000).optional().describe('The number of lines to read. Only provide if the file is too large to read at once.'),
});

/** Deprecated alias: `path` is accepted during the migration window. */
export const readSchema = z.preprocess(value => normalizeAliases(value, {path: 'file_path'}), readArgs);

export type ReadArgs = z.infer<typeof readArgs>;

const OUTPUT_BYTES = 256 * 1024;

/** Select a whole-line page in one pass, counting the UTF-8 bytes of line numbers and the continuation notice. */
function textPage(source: string | Buffer, offset: number, limit: number, firstLine = 1) {
  const newline = typeof source === 'string' ? (at: number) => source.indexOf('\n', at) : (at: number) => source.indexOf(10, at);
  const lines: string[] = [], numbered: string[] = [];
  if (!source.length) return {text: 'Empty file.', lines};
  let start = 0, bytes = 0;
  for (let line = firstLine; line < offset; line++) {
    const end = newline(start);
    if (end < 0) return {text: 'Offset past EOF.', lines};
    start = end + 1;
  }
  while (lines.length < limit) {
    const end = newline(start);
    let stop = end < 0 ? source.length : end;
    if (end > start && (source[end - 1] === '\r' || source[end - 1] === 13)) stop--;
    const prefix = (offset + lines.length) + ': ';
    const length = typeof source === 'string' ? Buffer.byteLength(source.slice(start, stop)) : stop - start;
    bytes += prefix.length + length + Number(lines.length > 0);
    if (bytes + (end < 0 ? 0 : readContinuation(offset + lines.length + 1).length) > OUTPUT_BYTES) {
      if (!lines.length) throw new Error('Read output exceeds 256 KiB at line ' + offset + '. Use a bounded extraction for this oversized line.');
      break;
    }
    const line = typeof source === 'string' ? source.slice(start, stop) : source.toString('utf8', start, stop);
    lines.push(line);
    numbered.push(prefix + line);
    if (end < 0) return {text: numbered.join('\n'), lines};
    start = end + 1;
  }
  const nextOffset = offset + lines.length;
  return {text: numbered.join('\n') + readContinuation(nextOffset), lines, nextOffset};
}

// Read at most the original extent, even when an active ledger keeps growing. Discard skipped
// lines without accumulating them. A full page plus one chunk suffices even for a single huge line:
// UTF-8 output bytes are never fewer than the decoded UTF-16 code units.
async function largePage(file: FileHandle, size: number, offset: number, limit: number, signal?: AbortSignal) {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  async function scan(legacy: boolean): Promise<string | null | undefined> {
    let decoder: TextDecoder | undefined, utf16 = false, line = 1, page = '', breaks = 0;
    for (let position = 0; position < size;) {
      signal?.throwIfAborted();
      const {bytesRead} = await file.read(chunk, 0, Math.min(chunk.length, size - position), position);
      if (!bytesRead) throw new Error('File truncated during Read. Retry the requested range.');
      position += bytesRead;
      const bytes = chunk.subarray(0, bytesRead);
      if (!decoder) {
        const bom = bytes.length >= 2 ? bytes.readUInt16LE() : 0;
        utf16 = bom === 0xfeff || bom === 0xfffe;
        decoder = new TextDecoder(utf16 ? (bom === 0xfeff ? 'utf-16le' : 'utf-16be') : legacy ? 'gb18030' : 'utf-8', {fatal: true});
      }
      if (!utf16 && bytes.includes(0)) throw new Error('Binary files are not supported');
      let text: string;
      try {text = decoder.decode(bytes, {stream: position < size});} catch {
        if (utf16) throw new Error('File is not valid UTF-16');
        if (!legacy) return undefined;
        throw new Error('File is not valid UTF-8 or GB18030 text');
      }
      let start = 0;
      while (line < offset) {
        const end = text.indexOf('\n', start);
        if (end < 0) break;
        start = end + 1;
        line++;
      }
      if (line < offset) continue;
      page += text.slice(start);
      for (let at = text.indexOf('\n', start); at >= 0; at = text.indexOf('\n', at + 1)) {
        if (++breaks === limit) return page;
      }
      if (page.length >= OUTPUT_BYTES) break;
    }
    return line < offset ? null : page;
  }
  const initial = await scan(false);
  const page = initial === undefined ? await scan(true) : initial;
  if (page === '') return {text: offset + ': ', lines: ['']};
  if (!page) {
    return {text: 'Offset past EOF.', lines: []};
  }
  return textPage(page, offset, limit, offset);
}

const imageMimes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export async function executeRead(args: ReadArgs, canonicalPath: string, snapshots?: Snapshots, ownerId?: string, sessionId?: string, activityId?: string,
  onMarkdownRead?: (bytes: Buffer, complete: boolean) => void, signal?: AbortSignal): Promise<ToolResult> {
  const size = await stat(canonicalPath).then(info => info.size).catch(error => {
    if (error.code === 'ENOENT') return 0;
    throw error;
  });
  const ext = canonicalPath.slice(canonicalPath.lastIndexOf('.')).toLowerCase();
  const mime = imageMimes[ext];
  const offset = args.offset ?? 1;
  if (mime && size > 10 * 1024 * 1024) throw new Error('Image exceeds 10 MiB limit');
  if (size > VIEW_FILE_BYTES) {
    // No complete version was observed: never register an edit baseline or credit a skill read.
    const file = await open(canonicalPath, 'r');
    try {return textResult(offset, await largePage(file, size, offset, args.limit ?? 2000, signal));}
    finally {await file.close();}
  }
  const bytes = await bytesOrMissing(canonicalPath);
  if (!bytes) throw new Error('File not found: ' + args.file_path);
  if (bytes.length > VIEW_FILE_BYTES) throw new Error('File grew during Read. Retry the requested range.');

  if (mime) {
    snapshots?.observe(canonicalPath, bytes, ownerId, sessionId, null);
    if (bytes.length > 10 * 1024 * 1024) throw new Error('Image exceeds 10 MiB limit');
    if (ext === '.png' && !await hasCompletePngData(bytes)) {
      throw new Error('Invalid or incomplete PNG image: ' + args.file_path + '. Regenerate the image before reading it again.');
    }
    return {
      text: `[Image file: ${args.file_path}, size: ${bytes.length} bytes, format: ${mime}]`,
      isError: false,
      facts: {read: {kind: 'image', bytes: bytes.length, mimeType: mime, ...imageSize(bytes)}},
      images: [{data: bytes.toString('base64'), mimeType: mime, path: canonicalPath}],
    };
  }

  // Only validated UTF-8 can be paged on LF bytes. Check even the part beyond the requested range.
  const source = bytes.length > OUTPUT_BYTES && isUtf8(bytes) && !bytes.includes(0)
    ? bytes.subarray(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0)
    : decodeText(bytes).text;
  const {text, ...page} = textPage(source, offset, args.limit ?? 2000);
  snapshots?.observe(canonicalPath, bytes, ownerId, sessionId, {from: offset, to: offset + page.lines.length - 1}, activityId);
  if (ext === '.md' && page.lines.length && onMarkdownRead) {
    try {onMarkdownRead(bytes, offset === 1 && !page.nextOffset);} catch {}
  }
  return textResult(offset, {text, ...page});
}

function textResult(offset: number, {text, ...page}: ReturnType<typeof textPage>): ToolResult {
  return {text, isError: false, scriptData: page, facts: {read: {kind: 'text', offset, lines: page.lines.length,
    ...(page.nextOffset ? {nextOffset: page.nextOffset} : {})}}};
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Read', category: 'core', roles: 'all', terminalVisibility: 'card', readOnly: true, description: 'Read local file contents and inspect visual images'};
export const tool = defineTool({metadata, schema: readSchema, description: READ_DESCRIPTION, diagnose: diagnoseRead});
