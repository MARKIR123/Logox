/**
 * Memory recall: for each new request (a human message to the Director, a brief or human message to a companion) a small side request picks the
 * memory records that request needs, from their one-line descriptions, and their text is appended to the actor's history as one `memory-recall`
 * context message. The selection runs beside the actor's own turn and never delays it: the first request after it settled carries the result.
 * With recall on, the system prompt lists no records (`../prompts/memory.ts:memorySection()`), so saving a record never changes a prompt prefix.
 */
import {stat} from 'node:fs/promises';
import type {HistoryEntry} from '../store/journal.js';
import {createRuntimeContextMessage, type RuntimeContextMessage} from '../runtime/context-updates.js';
import type {MemoryRecord, MemoryStore} from './memory.js';
import type {ResolvedModel} from './model.js';
import {RECALL_HEADER, RECALL_MAX_TOKENS, RECALL_SYSTEM_PROMPT, recallStaleNote, recallTruncatedNote} from './prompts.js';

/** At most this many records per request, this many bytes of one record, and this many recalled bytes in one actor's history. */
export const RECALL_PER_REQUEST = 5;
export const RECALL_RECORD_BYTES = 4096;
export const RECALL_RECORD_LINES = 200;
export const RECALL_SESSION_BYTES = 60 * 1024;
/** A request shorter than this (non-space characters, any script) is a reply such as "ok" or "继续" and recalls nothing. */
export const RECALL_MIN_CHARS = 6;
const DAY_MS = 86_400_000;

/** The request a recall answers: the latest human message or Director brief in the actor's history, when it is long enough and not a command. */
export function recallQuery(entries: readonly HistoryEntry[]): {index: number; text: string} | undefined {
  const index = entries.findLastIndex(entry => entry.role === 'user' && (entry.inputKind === 'human' || entry.inputKind === 'director'));
  if (index < 0) return undefined;
  const text = entries[index]!.text.trim();
  if (text.startsWith('/') || text.replace(/\s+/g, '').length < RECALL_MIN_CHARS) return undefined;
  return {index, text};
}

/** What the actor already has: records recalled before (and their bytes) and memory files it read itself. */
export function surfacedMemory(entries: readonly HistoryEntry[]): {paths: Set<string>; bytes: number; answered: Set<number>} {
  const paths = new Set<string>(), answered = new Set<number>();
  let bytes = 0;
  for (const entry of entries) {
    const message = entry.message;
    if (message?.role === 'context' && message.kind === 'memory-recall') {
      for (const path of (message.data?.paths as string[] | undefined) ?? []) paths.add(path);
      bytes += Buffer.byteLength(message.text);
      if (typeof message.data?.query === 'number') answered.add(message.data.query);
    }
    if (message?.role === 'assistant') for (const call of message.toolCalls ?? []) {
      if (call.name !== 'Read') continue;
      try {const path = (JSON.parse(call.arguments) as {file_path?: unknown}).file_path; if (typeof path === 'string') paths.add(path);} catch {/* not a path */}
    }
  }
  return {paths, bytes, answered};
}

/** The file names a selector answer names, in order, limited to known names. */
export function parseRecallAnswer(text: string, known: ReadonlySet<string>): string[] {
  const match = /\{[\s\S]*\}/.exec(text);
  let names: unknown;
  try {names = match ? (JSON.parse(match[0]) as {selected?: unknown}).selected : undefined;} catch {names = undefined;}
  if (!Array.isArray(names)) return [];
  return [...new Set(names.filter((name): name is string => typeof name === 'string' && known.has(name)))].slice(0, RECALL_PER_REQUEST);
}

const age = (days: number): string => days === 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago';
/** One record as the model reads it: path and age, a staleness note past one day, then its text within the line and byte limits. */
export function recallSection(record: MemoryRecord, mtimeMs: number, now: number): string {
  const days = Math.max(0, Math.floor((now - mtimeMs) / DAY_MS)), path = record.filePath ?? record.name + '.md';
  let body = record.content.split('\n').slice(0, RECALL_RECORD_LINES).join('\n');
  if (Buffer.byteLength(body) > RECALL_RECORD_BYTES) body = Buffer.from(body).subarray(0, RECALL_RECORD_BYTES).toString('utf8').replace(/�+$/, '');
  const cut = body !== record.content;
  return ['## ' + path + ' (' + record.type + ', saved ' + age(days) + ')', ...days > 1 ? [recallStaleNote(days)] : [], body, ...cut ? [recallTruncatedNote(path)] : []].join('\n');
}

interface Pending {readonly index: number; readonly excluded: string; readonly controller: AbortController; result?: RuntimeContextMessage | null}
export interface RecallDeps {
  readonly memory: Pick<MemoryStore, 'list'>;
  readonly model: () => Promise<ResolvedModel>;
  readonly now?: () => number;
  /** Charges the selector's usage (the Anamnesis meter). */
  readonly charge?: (usage: NonNullable<Awaited<ReturnType<ResolvedModel['respond']['respond']>>['usage']>, identity: string) => void | Promise<void>;
}

export class MemoryRecall {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly deps: RecallDeps) {}

  /**
   * Called whenever a request of `owner` is assembled. Starts a selection for a new query and returns nothing; once it settled, returns the context
   * message until the history holds it (the kernel stores what it sends, and other callers may assemble without sending), never for a query the
   * history already answered, and nothing once the session budget is spent.
   */
  next(owner: string, entries: readonly HistoryEntry[], boardPaths: readonly string[] = []): RuntimeContextMessage | undefined {
    const query = recallQuery(entries);
    // A topic can be added or redirected while selection is in flight. Never emit a second copy from that stale selection.
    const excluded = JSON.stringify(boardPaths);
    let current = this.pending.get(owner);
    if (current && (current.index !== query?.index || current.excluded !== excluded)) {current.controller.abort(); this.pending.delete(owner); current = undefined;}
    if (!query) return undefined;
    const surfaced = surfacedMemory(entries);
    if (surfaced.answered.has(query.index)) return undefined;
    if (!current) {
      if (surfaced.bytes >= RECALL_SESSION_BYTES) return undefined;
      for (const path of boardPaths) surfaced.paths.add(path);
      const started: Pending = {index: query.index, excluded, controller: new AbortController()};
      this.pending.set(owner, started);
      void this.select(query, surfaced.paths, started.controller.signal).then(result => {started.result = result;}, () => {started.result = null;});
      return undefined;
    }
    return current.result ?? undefined;
  }

  /** Stops every selection in flight (session close). */
  dispose(): void {
    for (const pending of this.pending.values()) pending.controller.abort();
    this.pending.clear();
  }

  private async select(query: {index: number; text: string}, surfaced: ReadonlySet<string>, signal: AbortSignal): Promise<RuntimeContextMessage | null> {
    const records = (await this.deps.memory.list()).filter(record => record.filePath && !surfaced.has(record.filePath));
    if (!records.length) return null;
    const now = this.deps.now?.() ?? Date.now();
    const dated = await Promise.all(records.map(async record => {
      let mtime = now;
      try {mtime = (await stat(record.filePath!)).mtimeMs;} catch {/* listed a moment ago */}
      return {record, mtime, file: record.name + '.md'};
    }));
    const manifest = dated.map(item => '- ' + item.file + ' [' + item.record.type + ', ' + age(Math.max(0, Math.floor((now - item.mtime) / DAY_MS))) + ']: ' + item.record.description).join('\n');
    const model = await this.deps.model();
    signal.throwIfAborted();
    const turn = await model.respond.respond({system: RECALL_SYSTEM_PROMPT, messages: [{role: 'user', text: 'Request:\n' + query.text + '\n\nRecords:\n' + manifest}],
      tools: [], maxTokens: RECALL_MAX_TOKENS, ...(model.effort ? {} : {thinking: false as const})}, () => {}, signal);
    if (turn.usage) await this.deps.charge?.(turn.usage, model.identity);
    const byFile = new Map(dated.map(item => [item.file, item]));
    const chosen = parseRecallAnswer(turn.message.text, new Set(byFile.keys())).map(file => byFile.get(file)!);
    if (!chosen.length || signal.aborted) return null;
    const text = [RECALL_HEADER, ...chosen.map(item => recallSection(item.record, item.mtime, now))].join('\n\n');
    return createRuntimeContextMessage('memory-recall', text, {query: query.index, paths: chosen.map(item => item.record.filePath!)});
  }
}
