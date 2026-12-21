import {join, posix, win32} from 'node:path';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import type {ImageBlock, ToolCall} from '../runtime/messages.js';
import {canonicalToolName, type ToolResult} from '../tools/types.js';
import {effectSummary} from '../tools/facts.js';
import {readContinuation} from '../tools/ReadTool/prompt.js';

/**
 * Returns the scratchpad directory path for the current session.
 * Path format: <tmpdir>/logox-scratchpad/<cwd-hash>/<sessionId>/
 * This isolates temporary files completely from the user's project directory.
 * It is the session tree: permissions auto-approve all of it and actors may read each other's files.
 */
export function getScratchpadDir(cwd: string, sessionId: string): string {
  const cwdHash = createHash('sha256').update(cwd).digest('hex').slice(0, 12);
  return join(tmpdir(), 'logox-scratchpad', cwdHash, sessionId);
}

/**
 * Returns one actor's private working directory inside the session scratchpad: <session tree>/<actorId>/.
 * Actors write here so concurrent scripts never collide on a file name.
 */
/** Where the composer keeps images the human pasted or dropped, as `image-<N>.<ext>`; `[Image #N]` in a message names one (`src/context/images.ts`). */
export function pastedImageDir(cwd: string, sessionId: string): string {
  return join(getScratchpadDir(cwd, sessionId), 'pasted');
}

export function getActorScratchpadDir(cwd: string, sessionId: string, actorId: string): string {
  return join(getScratchpadDir(cwd, sessionId), actorId.replace(/[^\w.-]/g, '_') || 'actor');
}

/**
 * Ensures the scratchpad directory exists on disk.
 */
export async function ensureScratchpadDir(cwd: string, sessionId: string): Promise<string> {
  const dir = getScratchpadDir(cwd, sessionId);
  await mkdir(dir, {recursive: true});
  return dir;
}

export async function ensureActorScratchpadDir(cwd: string, sessionId: string, actorId: string): Promise<string> {
  const dir = getActorScratchpadDir(cwd, sessionId, actorId);
  await mkdir(dir, {recursive: true});
  return dir;
}

export type PathResolver = (path: string) => string;

/**
 * Canonical form of a path for comparison: the deepest existing ancestor is resolved through the filesystem (8.3 short names such as
 * `ADMINI~1`, symlinks, drive-letter case) and the not-yet-existing remainder is appended. Forward slashes; lowercased on Windows.
 */
export function canonicalPath(path: string, resolve: PathResolver = realpathSync.native, windows = process.platform === 'win32'): string {
  const finish = (value: string) => {const slashed = value.replaceAll('\\', '/'); return windows ? slashed.toLowerCase() : slashed;};
  let head = path, tail = '';
  for (;;) {
    try {return finish(tail ? (windows ? win32 : posix).join(resolve(head), tail) : resolve(head));}
    catch {
      const parent = (windows ? win32 : posix).dirname(head);
      if (parent === head) return finish(path);
      const name = head.slice(Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\')) + 1);
      tail = tail ? name + '/' + tail : name;
      head = parent;
    }
  }
}

/**
 * Checks if a path is inside the scratchpad directory. Both sides are canonicalized first, so a Windows short-name alias
 * (`C:\Users\ADMINI~1\...` for `C:\Users\Administrator\...`) or a symlink cannot defeat or fake the match.
 */
export function isScratchpadPath(path: string, scratchpadDir: string, resolve: PathResolver = realpathSync.native, windows = process.platform === 'win32'): boolean {
  const normalized = canonicalPath(path, resolve, windows);
  const target = canonicalPath(scratchpadDir, resolve, windows);
  return normalized === target || normalized.startsWith(target.endsWith('/') ? target : target + '/');
}

/**
 * Cleans up scratchpad directory.
 */
export async function cleanScratchpadDir(cwd: string, sessionId: string): Promise<void> {
  const dir = getScratchpadDir(cwd, sessionId);
  await rm(dir, {recursive: true, force: true}).catch(() => {});
}

/** A single tool result longer than this many characters is offloaded to `tool-results/`. */
export const TOOL_OUTPUT_LIMIT = 32768;
/** The tool results of one assistant turn (parallel calls) may total at most this many characters; the largest are offloaded until they fit. */
export const TURN_TOOL_RESULTS_LIMIT = 200_000;

/** The call an offloaded result came from: the tool name and its raw JSON arguments, named in the index so the model knows what the file holds. */
export interface OutputSource {tool: string; arguments?: string | undefined}
const INDEX_HEAD_CHARS = 1536;
const INDEX_TAIL_CHARS = 512;
const INDEX_SUMMARY_CHARS = 120;

/** One line naming what a call was about (command, path, URL, pattern), at most about 120 characters; empty when the arguments say nothing readable. */
export function summarizeArguments(raw: string | undefined): string {
  if (!raw) return '';
  let text: string | undefined;
  try {
    const args: unknown = JSON.parse(raw);
    if (args && typeof args === 'object') {
      const record = args as Record<string, unknown>, pick = (key: string) => typeof record[key] === 'string' && record[key] ? record[key] as string : undefined;
      const pattern = pick('pattern'), where = pick('path') ?? pick('file_path');
      text = pick('command') ?? (pattern && where ? pattern + ' in ' + where : undefined) ?? pick('file_path') ?? pick('path') ?? pick('url') ?? pattern ??
        Object.values(record).find((value): value is string => typeof value === 'string' && value.length > 0);
    } else if (typeof args === 'string') text = args;
  } catch {text = raw;}
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > INDEX_SUMMARY_CHARS ? flat.slice(0, INDEX_SUMMARY_CHARS - 1) + '…' : flat;
}

/**
 * The text that replaces an offloaded result: what it was, how big, where the full text is, and a few lines from each end cut at line
 * boundaries (a line longer than its share is cut with `…`). The line numbers are those of the saved file.
 */
export function persistedIndex(text: string, file: string, source?: OutputSource): string {
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const total = lines.length;
  let size = 0, head = 0;
  while (head < total && size + lines[head]!.length + (head ? 1 : 0) <= INDEX_HEAD_CHARS) {size += lines[head]!.length + (head ? 1 : 0); head++;}
  let first = lines.slice(0, head).join('\n');
  if (head === 0) {head = 1; first = lines[0]!.slice(0, INDEX_HEAD_CHARS) + '…';}
  let last = '', tailStart = total + 1;
  if (head < total) {
    let index = total - 1;
    size = 0;
    while (index >= head && size + lines[index]!.length + (index < total - 1 ? 1 : 0) <= INDEX_TAIL_CHARS) {size += lines[index]!.length + (index < total - 1 ? 1 : 0); index--;}
    if (index === total - 1) {tailStart = total; last = '…' + lines[total - 1]!.slice(-INDEX_TAIL_CHARS);}
    else {tailStart = index + 2; last = lines.slice(index + 1).join('\n');}
  }
  const summary = summarizeArguments(source?.arguments);
  return ['<persisted-output>',
    ...(source ? ['Tool: ' + source.tool + (summary ? ' ' + summary : '')] : []),
    `Size: ${(Buffer.byteLength(text) / 1024).toFixed(1)} KB, ${total} line${total === 1 ? '' : 's'}. Full output: ${file}`,
    'Read or Grep the saved output instead of re-running.',
    `First lines (1-${head}):`, first, '...',
    ...(tailStart <= total ? [`Last lines (${tailStart}-${total}):`, last] : []),
    '</persisted-output>'].join('\n');
}

async function saveArtifact(dir: string, callId: string | undefined, suffix: string, content: string | Buffer): Promise<string> {
  await mkdir(dir, {recursive: true});
  // Provider ids can repeat across turns. A path already present in history must keep its original bytes.
  const stem = callId && /^[\w.-]{1,100}$/.test(callId) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(callId) ? callId : randomUUID();
  let file = join(dir, stem + suffix);
  try {await writeFile(file, content, {flag: 'wx'});}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    file = join(dir, randomUUID() + suffix);
    await writeFile(file, content, {flag: 'wx'});
  }
  return file;
}

function resultRoot(cwd: string, sessionId?: string, ownerId?: string): string {
  return sessionId && ownerId ? getActorScratchpadDir(cwd, sessionId, ownerId) : getScratchpadDir(cwd, sessionId || 'unscoped');
}

export function persistToolOutput(text: string, cwd: string, sessionId?: string, ownerId?: string, callId?: string): Promise<string> {
  return saveArtifact(join(resultRoot(cwd, sessionId, ownerId), 'tool-results'), callId, '.txt', text);
}

interface SettledOutput {text: string; file?: string; images?: ImageBlock[]}

/** Only replace a complete inline receipt. A saved index or image note must survive unchanged. */
export function inlineReceipt(result: ToolResult, output: SettledOutput): ToolResult['inline'] {
  return !output.file && output.text === result.text ? result.inline : undefined;
}

function isIndex(text: string): boolean {
  return text.length <= TOOL_OUTPUT_LIMIT && text.startsWith('<persisted-output>\n') && text.endsWith('\n</persisted-output>');
}

async function offload(text: string, cwd: string, callId: string, sessionId?: string, ownerId?: string, source?: OutputSource): Promise<SettledOutput> {
  try {
    const file = await persistToolOutput(text, cwd, sessionId, ownerId, callId);
    return {text: persistedIndex(text, file, source), file};
  } catch {
    return {text};
  }
}

/** Persists large tool results to disk and returns an index in their place (see `persistedIndex`). */
export async function maybePersistLargeOutput(text: string, cwd: string, callId: string, sessionId?: string, ownerId?: string, limit = TOOL_OUTPUT_LIMIT, source?: OutputSource): Promise<string> {
  if (text.length <= limit || isIndex(text)) return text;
  return (await offload(text, cwd, callId, sessionId, ownerId, source)).text;
}

const IMAGE_EXTENSIONS: Record<string, string> = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif'};

/**
 * Gives every image of one tool result a file on disk, decided once when the result is created. An image that already names its
 * source file keeps that path; any other is written to the calling actor's `images/` directory. The text gains one `[image: <path>]`
 * line per image whose path it does not already contain, so the path is visible to the model for the life of the history.
 */
export async function saveToolImages(text: string, images: readonly ImageBlock[] | undefined, cwd: string, callId: string, sessionId?: string, ownerId?: string):
  Promise<{text: string; images?: ImageBlock[]}> {
  if (!images?.length) return {text};
  const dir = join(resultRoot(cwd, sessionId, ownerId), 'images');
  const saved: ImageBlock[] = [];
  const notes: string[] = [];
  for (const [index, image] of images.entries()) {
    let path = image.path;
    if (!path) {
      try {
        path = await saveArtifact(dir, callId, `-${index + 1}.${IMAGE_EXTENSIONS[image.mimeType] ?? 'img'}`, Buffer.from(image.data, 'base64'));
      } catch {path = undefined;}
    }
    saved.push(path ? {...image, path} : image);
    if (path && !text.includes(path)) notes.push(`[image: ${path}]`);
  }
  return {text: notes.length ? text + '\n' + notes.join('\n') : text, images: saved};
}

interface PendingOutput {
  callId: string;
  text: string;
  inlineBytes?: number;
  images?: readonly ImageBlock[] | undefined;
  tool?: string;
  arguments?: string;
  notice?: string;
}

/** The saved file is the full receipt, not necessarily the full set of matches or the entire source. */
function indexNotice(result: ToolResult): string {
  const {read, search} = result.facts ?? {};
  if (read?.kind === 'text') return read.nextOffset ? readContinuation(read.nextOffset) : '';
  if (!search) return effectSummary(result);
  const unit = search.mode === 'content' ? search.matches + ' matching records, ' + search.context + ' context'
    : search.files + ' files';
  return '\nSaved: ' + unit + (search.limited ? '; limited, narrow search' : '') +
    (search.clipped ? '; ' + search.clipped + ' clipped' : '') + '.';
}

/** Only this projection participates in output budgeting, for actors, workers and Script children. */
export function outputForCall(call: ToolCall, result: ToolResult): PendingOutput {
  return {callId: call.id, tool: canonicalToolName(call.name) ?? call.name, arguments: call.arguments,
    text: result.text, images: result.images, notice: indexNotice(result)};
}

/**
 * Settles the results of one assistant turn at creation: images get their files, each result over the per-tool limit is offloaded,
 * and when the turn's results still total more than `TURN_TOOL_RESULTS_LIMIT` the largest remaining ones are offloaded as well.
 * The outcome is stored with the result and never recomputed, so history bytes stay fixed.
 */
export async function settleToolResults(items: readonly PendingOutput[],
  cwd: string, sessionId?: string, ownerId?: string, turnLimit = TURN_TOOL_RESULTS_LIMIT): Promise<SettledOutput[]> {
  const outputs: SettledOutput[] = [];
  let total = 0;
  for (const item of items) {
    const output = await saveToolImages(item.text, item.images, cwd, item.callId, sessionId, ownerId);
    outputs.push(output);
    total += output.text.length;
  }
  const largestFirst = items.map((item, index) => ({item, index})).sort((a, b) => b.item.text.length - a.item.text.length);
  for (const {item, index} of largestFirst) {
    if (total <= turnLimit && item.text.length <= TOOL_OUTPUT_LIMIT &&
        (item.inlineBytes === undefined || Buffer.byteLength(item.text) <= item.inlineBytes)) continue;
    if (isIndex(item.text) || !item.text) continue;
    const source = item.tool ? {tool: item.tool, arguments: item.arguments} : undefined;
    const saved = await offload(item.text, cwd, item.callId, sessionId, ownerId, source);
    if (!saved.file) continue;
    const output = outputs[index]!;
    const notes = output.images?.flatMap(image => image.path && !saved.text.includes(image.path) ? ['\n[image: ' + image.path + ']'] : []).join('') ?? '';
    const continuation = item.notice ?? '';
    const preview = saved.text + notes + (continuation && saved.text.endsWith(continuation + '\n</persisted-output>') ? '' : continuation);
    const text = preview.length < output.text.length ? preview : compactIndex(saved.file, output.images) + continuation;
    if (text.length >= output.text.length) continue;
    total += text.length - output.text.length;
    outputs[index] = {...output, text, file: saved.file};
  }
  // Many parallel results can exhaust the budget on previews alone. Retain the path and all image references.
  for (const {item, index} of largestFirst) {
    if (total <= turnLimit) break;
    const output = outputs[index]!;
    if (!output.file) continue;
    const text = compactIndex(output.file, output.images) + (item.notice ?? '');
    total += text.length - output.text.length;
    output.text = text;
  }
  return outputs;
}

function compactIndex(file: string, images?: ImageBlock[]): string {
  return ['<persisted-output>', 'Full output: ' + file, '</persisted-output>',
    ...(images ?? []).flatMap(image => image.path ? ['[image: ' + image.path + ']'] : [])].join('\n');
}

/** A turn can be executed and journaled in several groups. Leave room for later indexes without touching earlier messages. */
export class TurnOutputBudget {
  private remaining = TURN_TOOL_RESULTS_LIMIT;

  allowance(groupSize: number, pending: number): number {
    const reserve = Math.min(3072, Math.floor(this.remaining / (groupSize + pending)));
    return this.remaining - pending * reserve;
  }

  charge(text: string): void {this.remaining = Math.max(0, this.remaining - text.length);}
}

export {getScratchpadPromptSection} from '../prompts/runtime/scratchpad.js';
