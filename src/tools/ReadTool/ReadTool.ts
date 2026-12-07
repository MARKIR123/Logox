import {stat} from 'node:fs/promises';
import {z} from 'zod';
import {pathArg, type ToolResult} from '../types.js';
import {bytesOrMissing, type Snapshots} from '../snapshots.js';
import {normalizeAliases} from '../aliases.js';
import {decodeText} from '../file-encoding.js';
import {hasCompletePngData} from './png-data.js';

const readArgs = z.strictObject({
  file_path: pathArg.describe('The absolute path to the file to read'),
  offset: z.number().int().positive().optional().describe('The line number to start reading from (1-indexed). Only provide if the file is too large to read at once.'),
  limit: z.number().int().min(1).max(2000).optional().describe('The number of lines to read. Only provide if the file is too large to read at once.'),
});

/** Deprecated alias: `path` is accepted during the migration window. */
export const readSchema = z.preprocess(value => normalizeAliases(value, {path: 'file_path'}), readArgs);

export type ReadArgs = z.infer<typeof readArgs>;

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
      text: `[Image file: ${args.file_path}, size: ${bytes.length} bytes, format: ${mime}. Visual content presented to model.]`,
      isError: false,
      images: [{data: bytes.toString('base64'), mimeType: mime, path: canonicalPath}],
    };
  }

  const offset = args.offset ?? 1;
  const limit = args.limit ?? 2000;
  const lines = decodeText(bytes).text.split(/\r?\n/);
  const text = lines.slice(offset - 1, offset - 1 + limit)
    .map((line, index) => (offset + index) + ': ' + line).join('\n') +
    (lines.length > offset - 1 + limit ? '\n(Remaining lines omitted)' : '');
  if (Buffer.byteLength(text, 'utf8') > 256 * 1024) {
    throw new Error('Read output exceeds 256 KiB. Use offset and limit to select fewer lines, or a bounded extraction for a single oversized line.');
  }
  snapshots?.observe(canonicalPath, bytes, ownerId, sessionId, {from: offset, to: offset + limit - 1}, activityId);
  return {text, isError: false};
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Read', category: 'core', roles: 'all', terminalVisibility: 'card', readOnly: true, description: 'Read local file contents and inspect visual images'};
