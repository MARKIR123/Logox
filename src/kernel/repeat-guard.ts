import {createHash} from 'node:crypto';
import type {ToolCall} from '../runtime/messages.js';
import {canonicalToolName} from '../tools/types.js';
import {READ_UNCHANGED_NOTE} from '../tools/ReadTool/prompt.js';
import {WRITE_EDIT_RUN_RESULT} from '../tools/ShellTool/prompt.js';
import {LOOP_REPORT_NOTE, repeatedCallNote, repeatedCallWarning, REPEATED_FAILURE_NOTE} from '../prompts/runtime/recovery.js';
import {readPathKey} from '../context/supersession.js';
import {canonicalJson} from './execution-recovery.js';
import {BROWSER_CHECK} from '../extensions/browser-check.js';

export const LOOP_STREAK = 3;
const LOOP_WARNING = 5, LOOP_REPORT = 8, LOOP_STOP = 12;
/** Read selectors remembered per activity; the least recently read is forgotten first. */
export const READ_MEMORY_LIMIT = 64;
/**
 * Tools whose identical repetition is legitimate and never counts as a loop: polling a background job, a teammate or the roster, and
 * the coordination and protocol tools. External MCP tools (`mcp`, `mcp__<server>__<tool>`) are exempt as well: a page or service
 * they observe changes outside the model's view (see `exempt()`), and so is `BrowserCheck`, re-run unchanged after each edit.
 */
export const LOOP_EXEMPT_TOOLS: ReadonlySet<string> = new Set(['ShellJob', 'ReadActor', 'ListActors', 'SendMessage', 'AskUserQuestion', 'LoadTools']);
const WRITE_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write']);

function wroteFile(tool: string, result: {readonly text: string; readonly isError: boolean}): boolean {
  return WRITE_TOOLS.has(tool) && (!result.isError || result.text.startsWith('Updated ') && result.text.includes(WRITE_EDIT_RUN_RESULT));
}

function exempt(call: ToolCall): boolean {
  const canonical = canonicalToolName(call.name);
  return canonical ? LOOP_EXEMPT_TOOLS.has(canonical) : call.name.toLowerCase() === 'mcp' || call.name.toLowerCase().startsWith('mcp__') || call.name === BROWSER_CHECK;
}

/**
 * Per-activity watcher of the model's own repetition. It adds facts to a result (a read that returned exactly what the previous read of
 * the same range returned) and detects one loop (the same call, 3 times in a row, with the same result) so the loop can name itself once.
 * Every call must be observed in model order.
 */
export class RepeatGuard {
  private readonly reads = new Map<string, {key: string; text: string}>();
  private streak = {signature: '', count: 0};
  private failure: {target: string; path: string | undefined; signature: string; count: number} | undefined;
  private readonly failedThisReply = new Set<string>();

  constructor(private readonly cwd: string) {}

  reset(): void {this.streak = {signature: '', count: 0}; this.failure = undefined;}
  beginReply(): void {this.failedThisReply.clear();}
  get atStopLimit(): boolean {return this.streak.count >= LOOP_STOP;}

  /** Counts an error category at most once per model reply. Successful calls clear the same target. */
  failureNote(call: ToolCall, result: {readonly text: string; readonly isError: boolean}): string | undefined {
    const tool = canonicalToolName(call.name) ?? call.name;
    let args: unknown;
    try {args = JSON.parse(call.arguments);} catch {return undefined;}
    const path = args && typeof args === 'object' ? Reflect.get(args, 'file_path') ?? Reflect.get(args, 'path') : undefined;
    const command = args && typeof args === 'object' ? Reflect.get(args, 'command') : undefined;
    if (tool === 'Shell' && typeof command !== 'string') return undefined;
    const pathKey = tool !== 'Shell' && typeof path === 'string' ? readPathKey(this.cwd, path) : undefined;
    const target = JSON.stringify([tool, tool === 'Shell' ? command : pathKey]);
    if (!result.isError || wroteFile(tool, result)) {
      if (this.failure?.target === target || WRITE_TOOLS.has(tool) && pathKey !== undefined && this.failure?.path === pathKey) this.failure = undefined;
      return undefined;
    }
    const first = result.text.trimStart().split('\n', 1)[0]!.trim();
    const normalized = (typeof path === 'string' && path ? first.replaceAll(path, '<path>') : first).toLowerCase().replace(/\b\d+\b/g, '#').replace(/\s+/g, ' ');
    const signature = JSON.stringify([target, normalized]);
    if (this.failedThisReply.has(signature)) return undefined;
    this.failedThisReply.add(signature);
    this.failure = {target, path: pathKey, signature, count: this.failure?.signature === signature ? this.failure.count + 1 : 1};
    return this.failure.count === LOOP_STREAK ? REPEATED_FAILURE_NOTE : undefined;
  }

  /** The note to append to a successful text `Read` result that equals the previous result of the same selector, with no Edit or Write of that file in between. */
  readNote(call: ToolCall, result: {readonly text: string; readonly isError: boolean; readonly images?: readonly unknown[] | undefined}): string | undefined {
    const canonical = canonicalToolName(call.name);
    let args: Record<string, unknown>;
    try {args = JSON.parse(call.arguments) as Record<string, unknown>;} catch {return undefined;}
    const path = args && typeof args === 'object' ? args.file_path ?? args.path : undefined;
    if (typeof path !== 'string' || !path) return undefined;
    const key = readPathKey(this.cwd, path);
    if (canonical && WRITE_TOOLS.has(canonical)) {
      for (const [selector, entry] of this.reads) if (entry.key === key) this.reads.delete(selector);
      return undefined;
    }
    if (canonical !== 'Read' || result.isError || result.images?.length) return undefined;
    const selector = JSON.stringify([key, args.offset ?? null, args.limit ?? null]);
    const previous = this.reads.get(selector);
    this.reads.delete(selector);
    this.reads.set(selector, {key, text: result.text});
    if (this.reads.size > READ_MEMORY_LIMIT) this.reads.delete(this.reads.keys().next().value!);
    return previous?.text === result.text ? READ_UNCHANGED_NOTE : undefined;
  }

  /** The reminder for a call that completes a streak of identical calls with unchanged results; once per streak. A waiting Director is left alone, as with the Automa note. */
  loopNote(call: ToolCall, result: {readonly text: string; readonly isError: boolean}, directorWaiting: boolean): string | undefined {
    const tool = canonicalToolName(call.name) ?? call.name;
    if (directorWaiting || exempt(call) || wroteFile(tool, result)) {this.streak = {signature: '', count: 0}; return undefined;}
    let args: unknown;
    try {args = canonicalJson(JSON.parse(call.arguments));} catch {args = call.arguments;}
    const signature = createHash('sha256').update(JSON.stringify([canonicalToolName(call.name) ?? call.name, args, result.isError, result.text])).digest('hex');
    const count = signature === this.streak.signature ? this.streak.count + 1 : 1;
    this.streak = {signature, count};
    if (count === LOOP_STREAK) return repeatedCallNote(tool, count);
    if (count === LOOP_WARNING) {
      const text = JSON.stringify(args);
      return repeatedCallWarning(tool, count, text.length > 240 ? text.slice(0, 239) + '…' : text);
    }
    if (count === LOOP_REPORT) return LOOP_REPORT_NOTE;
    return undefined;
  }
}
