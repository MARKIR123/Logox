import {defineTool} from '../metadata.js';
import {diagnoseRead} from './diagnostic.js';
import {isUtf8} from 'node:buffer';
import {stat} from 'node:fs/promises';
import {z} from 'zod';
import {pathArg, type ToolResult} from '../types.js';
import {bytesOrMissing, type Snapshots} from '../snapshots.js';
import {normalizeAliases} from '../aliases.js';
import {decodeText} from '../file-encoding.js';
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
function textPage(source: string | Buffer, offset: number, limit: number) {
  const newline = typeof source === 'string' ? (at: number) => source.indexOf('\n', at) : (at: number) => source.indexOf(10, at);
  const lines: string[] = [], numbered: string[] = [];
  if (!source.length) return {text: 'Empty file.', lines};
  let start = 0, bytes = 0;
  for (let line = 1; line < offset; line++) {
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

const imageMimes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export async function executeRead(args: ReadArgs, canonicalPath: string, snapshots?: Snapshots, ownerId?: string, sessionId?: string, activityId?: string): Promise<ToolResult> {
  const size = await stat(canonicalPath).then(info => info.size).catch(error => {
    if (error.code === 'ENOENT') return 0;
    throw error;
  });
  if (size > 32 * 1024 * 1024) throw new Error('File exceeds 32 MiB, use search to narrow scope');

  const bytes = await bytesOrMissing(canonicalPath);
  if (!bytes) throw new Error('File not found: ' + args.file_path);
  if (bytes.length > 32 * 1024 * 1024) throw new Error('File exceeds 32 MiB, use search to narrow scope');

  const ext = canonicalPath.slice(canonicalPath.lastIndexOf('.')).toLowerCase();
  const mime = imageMimes[ext];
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

  const offset = args.offset ?? 1;
  // Only validated UTF-8 can be paged on LF bytes. Check even the part beyond the requested range.
  const source = bytes.length > OUTPUT_BYTES && isUtf8(bytes) && !bytes.includes(0)
    ? bytes.subarray(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0)
    : decodeText(bytes).text;
  const {text, ...page} = textPage(source, offset, args.limit ?? 2000);
  snapshots?.observe(canonicalPath, bytes, ownerId, sessionId, {from: offset, to: offset + page.lines.length - 1}, activityId);
  return {text, isError: false, scriptData: page, facts: {read: {kind: 'text', offset, lines: page.lines.length,
    ...(page.nextOffset ? {nextOffset: page.nextOffset} : {})}}};
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Read', category: 'core', roles: 'all', terminalVisibility: 'card', readOnly: true, description: 'Read local file contents and inspect visual images'};
export const tool = defineTool({metadata, schema: readSchema, description: READ_DESCRIPTION, diagnose: diagnoseRead});
