import {createHash} from 'node:crypto';
import {readFile, realpath, stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {ModelMessage, ToolCall} from '../runtime/messages.js';
import {canonicalToolName} from '../tools/types.js';
import {restoredFileText, restoredTruncationText} from '../prompts/compaction.js';
import {estimateText} from './budget.js';
import {readPathKey} from './supersession.js';
import type {RestoredFile} from './contracts.js';

/** Most files one fold re-attaches. Folded rounds rarely hinge on more than a handful of files, and each one costs a section of the request. */
export const RESTORE_FILES = 5;
/** Estimated tokens one re-attached file may take (about 400 lines of code); the rest is cut off with a marker that says how to `Read` it. */
export const RESTORE_FILE_TOKENS = 5000;
/** Estimated tokens all re-attached files may take together. */
export const RESTORE_TOTAL_TOKENS = 25_000;
/** The re-attached files never take more than this share of the low watermark, so a small window is not refilled by the files it just folded away. */
export const RESTORE_LOW_FRACTION = 0.2;
/** A file larger than this is never re-attached (it is also the size beyond which `Read` refuses a whole result). */
export const RESTORE_MAX_BYTES = 256 * 1024;
/** A file whose share of the budget is smaller than this is not worth a section. */
const RESTORE_MIN_TOKENS = 200;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|ico|pdf)$/i;
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write']);

/** What the Edit guard is told about a re-attached file: the bytes the model was shown (the first `shown` lines of them). */
export interface RestoredRead {readonly path: string; readonly bytes: Buffer; readonly shown: number}
interface Touch {readonly key: string; readonly path: string; readonly index: number; readonly write: boolean; readonly callId: string}

/** Files `Read`, `Edit` or `Write` touched successfully, one entry per call, in ledger order. */
function touches(messages: readonly ModelMessage[], cwd: string): Touch[] {
  const calls = new Map<string, ToolCall>(), result: Touch[] = [];
  messages.forEach((message, index) => {
    if (message.role === 'assistant' && !message.contextExcluded && !message.toolsExcluded) for (const call of message.toolCalls ?? []) calls.set(call.id, call);
    if (message.role !== 'tool' || (message.isError && !message.fileWritten) || message.unexecuted) return;
    const call = calls.get(message.callId), name = call ? canonicalToolName(call.name) : undefined;
    if (!call || !name || !FILE_TOOLS.has(name)) return;
    let args: unknown;
    try {args = JSON.parse(call.arguments);} catch {return;}
    const record = args && typeof args === 'object' ? args as Record<string, unknown> : {}, path = record.file_path ?? record.path;
    if (typeof path !== 'string' || !path) return;
    result.push({key: readPathKey(cwd, path), path: resolve(cwd, path), index, write: name !== 'Read', callId: call.id});
  });
  return result;
}

/**
 * The files to re-attach, most recently touched first: `Read`, `Edit` or `Write` in the folded part of the ledger and not in view in the kept part. A kept `Edit`
 * or `Write` shows the model its own text, and a kept `Read` shows the file unless its result was archived or superseded (`shown` says so).
 */
export function restoreCandidates(messages: readonly ModelMessage[], cwd: string, folded: (index: number) => boolean, shown: (callId: string, index: number) => boolean): string[] {
  const visible = new Set<string>(), last = new Map<string, Touch>();
  for (const touch of touches(messages, cwd)) {
    if (!folded(touch.index)) {if (touch.write || shown(touch.callId, touch.index)) visible.add(touch.key);}
    else last.set(touch.key, touch);
  }
  return [...last.values()].filter(touch => !visible.has(touch.key)).sort((a, b) => b.index - a.index).map(touch => touch.path);
}

/** Offloaded tool output (`<tmp>/logox-scratchpad/.../tool-results/`) is not a source file; the model already has a pointer to it. */
function isOffloadedOutput(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').toLowerCase();
  return normalized.includes('/logox-scratchpad/') && normalized.includes('/tool-results/');
}

/** `N: line` numbering as `Read` prints it, cut after the last line that still fits `budget` estimated tokens. */
function numbered(text: string, budget: number): {body: string; shown: number; total: number} {
  const lines = text.split(/\r?\n/), out: string[] = [];
  let used = 0;
  for (const [index, line] of lines.entries()) {
    const row = (index + 1) + ': ' + line, cost = estimateText(row) + 1;
    if (used + cost > budget) break;
    used += cost; out.push(row);
  }
  return {body: out.join('\n'), shown: out.length, total: lines.length};
}

/**
 * Reads the candidates as they are now and renders them, in order, until `files` sections or `tokens` estimated tokens are used. A file that is gone or
 * not a regular file, binary or not UTF-8, an image, over `RESTORE_MAX_BYTES` or offloaded tool output is skipped and does not count. The result is stored
 * with the folded view and replayed byte for byte, so it is computed once per fold and the disk is never read for it again.
 */
export async function snapshotFiles(paths: readonly string[], tokens: number, files = RESTORE_FILES, perFile = RESTORE_FILE_TOKENS): Promise<{files: RestoredFile[]; reads: RestoredRead[]}> {
  const kept: RestoredFile[] = [], reads: RestoredRead[] = [];
  let left = tokens;
  for (const wanted of paths) {
    if (kept.length >= files || left < RESTORE_MIN_TOKENS) break;
    if (IMAGE_FILE.test(wanted) || isOffloadedOutput(wanted)) continue;
    try {
      const path = await realpath(wanted);
      if (isOffloadedOutput(path)) continue;
      const info = await stat(path);
      if (!info.isFile() || info.size === 0 || info.size > RESTORE_MAX_BYTES) continue;
      const bytes = await readFile(path);
      if (bytes.length > RESTORE_MAX_BYTES || bytes.includes(0)) continue;
      const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
      const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bom ? bytes.subarray(3) : bytes);
      const share = Math.min(perFile, left), fixed = estimateText(restoredFileText(path, '') + restoredTruncationText(path, 99999, 99999));
      const {body, shown, total} = numbered(text, share - fixed);
      if (!shown) continue;
      const rendered = body + (shown < total ? '\n' + restoredTruncationText(path, shown, total) : '');
      left -= estimateText(restoredFileText(path, rendered));
      kept.push({path, hash: createHash('sha256').update(bytes).digest('hex'), shown, total, text: rendered});
      reads.push({path, bytes, shown});
    } catch {continue;}
  }
  return {files: kept, reads};
}
