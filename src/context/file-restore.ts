import {createHash} from 'node:crypto';
import {readFile, realpath, stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {ModelMessage, ToolCall} from '../runtime/messages.js';
import {canonicalToolName} from '../tools/types.js';
import {mergeRanges, type LineRange} from '../tools/file-views.js';
import {RESTORED_FILES_HEADER, RESTORED_UNKNOWN, RESTORED_WRITE, restoredFileText, restoredLocation} from '../prompts/compaction.js';
import {estimateText} from './budget.js';
import {readPathKey} from './supersession.js';
import type {RestoredFile} from './contracts.js';

/** Keep small pieces of evidence, not an arbitrary prefix of each file. Caps include paths and location notes. */
export const RESTORE_FILES = 5;
export const RESTORE_FILE_TOKENS = 1000;
export const RESTORE_TOTAL_TOKENS = 3000;
export const RESTORE_LOW_FRACTION = 0.2;
export const RESTORE_MAX_BYTES = 256 * 1024;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|ico|pdf)$/i;
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write']);

type Receipt = Extract<ModelMessage, {role: 'tool'}>;
interface Page extends LineRange {readonly text: string}
interface Candidate {path: string; pages: Page[]; kept: Page[]; written: boolean}
/** Only for the live Edit guard. The disk baseline is not a claim that the entire file was read. */
export interface RestoredRead {readonly path: string; readonly bytes: Buffer; readonly ranges: readonly LineRange[]}

function pageOf(message: Receipt): Page | undefined {
  const read = message.read;
  if (read?.kind !== 'text' || !read.lines || message.readRef) return undefined;
  const to = read.offset + read.lines - 1;
  if (!Number.isSafeInteger(to)) return undefined;
  return {from: read.offset, to, text: message.text};
}

/** Gather actual pages, not requested limits. Keep only evidence since the last write to this path. */
export function restoreCandidates(messages: readonly ModelMessage[], cwd: string, folded: (index: number) => boolean, shown: (callId: string, index: number) => boolean): Candidate[] {
  const calls = new Map<string, ToolCall>(), candidates = new Map<string, Candidate>();
  const visible = new Map<string, Page[] | 'written'>();
  messages.forEach((message, index) => {
    if (message.role === 'assistant' && !message.contextExcluded && !message.toolsExcluded) for (const call of message.toolCalls ?? []) calls.set(call.id, call);
    if (message.role !== 'tool' || (message.isError && !message.fileWritten) || message.unexecuted) return;
    const call = calls.get(message.callId), name = call ? canonicalToolName(call.name) : undefined;
    if (!call || !name || !FILE_TOOLS.has(name)) return;
    let args: unknown;
    try {args = JSON.parse(call.arguments);} catch {return;}
    const record = args && typeof args === 'object' ? args as Record<string, unknown> : {}, path = record.file_path ?? record.path;
    if (typeof path !== 'string' || !path) return;
    const key = readPathKey(cwd, path), write = name !== 'Read';
    if (!write && (message.readRef || message.read?.kind === 'image' || message.read?.lines === 0)) return;
    const page = !write && pageOf(message);
    if (!folded(index)) {
      const kept = visible.get(key);
      if (write) visible.set(key, 'written');
      else if (page && kept !== 'written' && shown(call.id, index)) {
        const pages = kept ?? [];
        pages.push(page);
        visible.set(key, pages);
      }
      return;
    }
    const item: Candidate = candidates.get(key) ?? {path: resolve(cwd, path), pages: [], kept: [], written: false};
    if (write) {item.written = true; item.pages.length = 0;}
    if (page) item.pages.push(page);
    candidates.delete(key);
    candidates.set(key, item);
  });
  const result: Candidate[] = [];
  for (const [key, item] of candidates) {
    const kept = visible.get(key);
    if (kept === 'written' || kept && !item.pages.length) continue;
    item.kept = kept ?? [];
    result.push(item);
  }
  return result.reverse();
}

function isOffloadedOutput(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').toLowerCase();
  return normalized.includes('/logox-scratchpad/') && normalized.includes('/tool-results/');
}

/** Read facts describe a page even if only an offload pointer reached the model. Compare its numbered body
 * at the original coordinates, including the last line boundary. Never infer whole-file equality from it. */
function matches(page: Page, lines: readonly string[]): boolean {
  if (page.to > lines.length) return false;
  let at = 0;
  for (let n = page.from; n <= page.to; n++) {
    const row = n + ': ' + lines[n - 1];
    if (!page.text.startsWith(row, at)) return false;
    at += row.length;
    if (at !== page.text.length && page.text[at] !== '\n') return false;
    at++;
  }
  return true;
}

/** Newest evidence wins. Subtract visible and already accounted-for lines without joining across gaps. */
function excerpts(item: Candidate, lines: readonly string[], budget: number) {
  const kept = item.kept.filter(page => matches(page, lines));
  const ranges: LineRange[] = kept.map(({from, to}) => ({from, to}));
  const covered = new Set<number>();
  for (const page of kept) for (let n = page.from; n <= page.to; n++) covered.add(n);
  const parts: string[] = [];
  // Keep one recent locator for each reason. A long history can otherwise repeat the same warning for dozens of old pages.
  const located = new Set<boolean>();
  let shown = 0;
  if (!item.pages.length) parts.push(item.written ? RESTORED_WRITE : RESTORED_UNKNOWN);
  for (let i = item.pages.length - 1; i >= 0 && budget > 0; i--) {
    const page = item.pages[i]!, verified = matches(page, lines);
    for (let n = page.from; n <= page.to;) {
      if (covered.has(n)) {n++; continue;}
      const from = n;
      while (n <= page.to && !covered.has(n)) {covered.add(n); n++;}
      const to = n - 1;
      const rows = verified ? lines.slice(from - 1, to).map((line, j) => (from + j) + ': ' + line).join('\n') : '';
      const inline = verified && estimateText(rows) + 1 <= budget;
      if (!inline && located.has(verified)) continue;
      const piece = inline ? rows : restoredLocation(from, to, verified);
      const cost = estimateText(piece) + 1;
      if (cost > budget) break;
      parts.push(piece);
      budget -= cost;
      if (inline) {ranges.push({from, to}); shown += to - from + 1;}
      else located.add(verified);
    }
  }
  return {text: parts.join('\n'), shown, ranges: mergeRanges(ranges)};
}

/** Snapshot once per fold. Stored text replays unchanged; only the live guard gets the bytes and visible ranges. */
export async function snapshotFiles(candidates: readonly Candidate[], tokens: number, files = RESTORE_FILES): Promise<{files: RestoredFile[]; reads: RestoredRead[]}> {
  const kept: RestoredFile[] = [], reads: RestoredRead[] = [];
  let left = Math.min(tokens, RESTORE_TOTAL_TOKENS) - estimateText(RESTORED_FILES_HEADER), sections = 0;
  for (const item of candidates) {
    if (sections >= files || left <= 0) break;
    if (IMAGE_FILE.test(item.path) || isOffloadedOutput(item.path)) continue;
    try {
      const path = await realpath(item.path);
      if (isOffloadedOutput(path) || IMAGE_FILE.test(path)) continue;
      const info = await stat(path);
      if (!info.isFile() || info.size === 0 || info.size > RESTORE_MAX_BYTES) continue;
      const bytes = await readFile(path);
      if (!bytes.length || bytes.length > RESTORE_MAX_BYTES || bytes.includes(0)) continue;
      const lines = new TextDecoder('utf-8', {fatal: true}).decode(bytes).split(/\r?\n/);
      const share = Math.min(RESTORE_FILE_TOKENS, left);
      const {text, shown, ranges} = excerpts(item, lines, share - estimateText(restoredFileText(path, '')));
      const cost = estimateText(restoredFileText(path, text));
      if (!text || cost > share) continue;
      // Charge the original slot and budget. Removing a duplicate must not bring a different file into view.
      sections++; left -= cost;
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (kept.some(file => file.path === path && file.hash === hash && file.text === text)) continue;
      kept.push({path, hash, shown, total: lines.length, text});
      reads.push({path, bytes, ranges});
    } catch {continue;}
  }
  return {files: kept, reads};
}
