import {defineTool} from '../metadata.js';
import {diagnoseWrite} from './diagnostic.js';
import {mkdir, stat, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {z} from 'zod';
import {pathArg, type ToolResult} from '../types.js';
import {bytesOrMissing, type Snapshots} from '../snapshots.js';
import {normalizeAliases} from '../aliases.js';
import {decodeText, encodeText, type TextEncoding} from '../file-encoding.js';
import {recordWrite, withScriptStats} from './record.js';
import {WRITE_EDIT_RUN_DESCRIPTION} from '../ShellTool/prompt.js';
import {WRITE_DESCRIPTION, WRITE_OVERWRITE_DESCRIPTION, WRITE_LARGE_FILE_NOTICE, WRITE_LARGE_FILE_SAVED, WRITE_LARGE_FILE_BYTES, WRITE_LARGE_FILE_LINES} from './prompt.js';

const writeArgs = z.strictObject({
  file_path: pathArg.describe('The absolute path to the file to write'),
  content: z.string().describe('The content to write to the file'),
  overwrite: z.boolean().optional().describe(WRITE_OVERWRITE_DESCRIPTION),
  run: z.string().min(1).optional().describe(WRITE_EDIT_RUN_DESCRIPTION),
});

/** Deprecated alias: `path` is accepted during the migration window. */
export const writeSchema = z.preprocess(value => normalizeAliases(value, {path: 'file_path'}), writeArgs);

export type WriteArgs = z.infer<typeof writeArgs>;

function lineCount(bytes: Buffer): number {
  let lines = 1;
  for (const byte of bytes) if (byte === 10) lines++;
  return lines;
}

/** Keeps the refused content so the caller can re-apply it with Edit instead of regenerating it. Returns the suffix for the refusal text. */
async function saveRefused(scratchDir: string | undefined, target: string, content: string): Promise<string> {
  if (!scratchDir) return '';
  try {
    const directory = join(scratchDir, 'rejected-writes');
    await mkdir(directory, {recursive: true});
    const file = join(directory, Date.now() + '-' + basename(target));
    await writeFile(file, content, 'utf8');
    return WRITE_LARGE_FILE_SAVED + file;
  } catch {return '';}
}

export async function executeWrite(
  args: WriteArgs,
  canonicalPath: string,
  snapshots: Snapshots,
  activityId = 'task',
  signal: AbortSignal = new AbortController().signal,
  ownerId?: string,
  /** The caller's scratchpad directory: a refused large-file write saves the attempted content here. */
  scratchDir?: string,
  sessionId?: string,
  inScript = false,
  onSaved?: (bytes: Buffer, before: Buffer | null) => void,
): Promise<ToolResult> {
  return snapshots.withLock(canonicalPath, async () => {
    const size = await stat(canonicalPath).then(info => info.size).catch(error => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
    if (size > 32 * 1024 * 1024) throw new Error('File exceeds 32 MiB. Use Grep to find the section you need and use a file-specific tool for changes.');

    const before = await bytesOrMissing(canonicalPath);
    if (before && before.length > 32 * 1024 * 1024) throw new Error('File exceeds 32 MiB. Use Grep to find the section you need and use a file-specific tool for changes.');
    const peer = snapshots.stalePeerWriter(canonicalPath, before, ownerId, sessionId);
    if (peer) {
      throw new Error(`File was modified by ${peer} since your last read. Please Read the latest file content (or use Edit for targeted changes) before overwriting.`);
    }

    if (before && !args.overwrite && (before.length > WRITE_LARGE_FILE_BYTES || lineCount(before) > WRITE_LARGE_FILE_LINES)) {
      throw new Error(WRITE_LARGE_FILE_NOTICE + await saveRefused(scratchDir, canonicalPath, args.content));
    }

    // An existing file keeps its encoding and BOM (UTF-16, GB18030); a new file, or one that is not text, is written as UTF-8.
    let encoding: TextEncoding = 'utf8', bom = false;
    let previous: string | undefined;
    if (before) try {({encoding, bom, text: previous} = decodeText(before));} catch {/* binary or unknown: replaced as UTF-8 */}
    const after = encoding === 'utf8' && !bom ? Buffer.from(args.content) : encodeText(args.content, encoding, bom);
    if (after.length > 32 * 1024 * 1024) throw new Error('Content exceeds 32 MiB. Split the output into smaller files or use a file-specific generator.');

    await snapshots.apply(canonicalPath, before, after, activityId, signal, ownerId, sessionId);
    onSaved?.(after, before);
    const change = recordWrite(canonicalPath, args.content, before ? previous : null);
    return {
      facts: {file: inScript ? withScriptStats(change, previous, args.content) : change},
      text: before ? 'Overwritten.' : 'Created.',
      isError: false,
    };
  });
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Write', category: 'core', roles: 'all', terminalVisibility: 'card', description: 'Write or overwrite file contents completely'};
export const tool = defineTool({metadata, schema: writeSchema, description: WRITE_DESCRIPTION, diagnose: diagnoseWrite});
