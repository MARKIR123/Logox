import {clipEllipsis} from '../terminal/text.js';
import {toolGroupFoldId, toolRunFoldId} from './fold-id.js';
import type {Message} from '../../runtime/contracts.js';
import {classifyShellCommand, shellExecutable} from '../../tools/ShellTool/classify.js';
import {shellWords} from '../../permissions/shell.js';
import type {ToolCall} from '../../runtime/messages.js';
import {messageToolCall} from './tool-ui.js';
import {defaultToolRegistry} from '../../tools/registry.js';
import {summaryHeading} from './thinking-groups.js';
import {mergeableEditPath} from '../../tools/EditTool/UI.js';

export type ToolGroupCategory = 'search' | 'read' | 'list' | 'browse' | 'command' | 'edit';
export interface ToolGroup {
  readonly type: 'group';
  /** `browser`: a run of page actions (one `Browser` card); `explore`: reads, searches, listings and commands; `run`: every tool row between two pieces of text (`items`). */
  readonly kind: 'explore' | 'browser' | 'run';
  readonly id: string;
  readonly messages: readonly Message[];
  readonly counts: Readonly<Partial<Record<ToolGroupCategory, number>>>;
  readonly targets: readonly string[];
  /** Calls on a memory folder (`memoryKind`), counted apart from `counts`: distinct memory files recalled (Read) and written (Write/Edit), and searches (Grep/Glob). */
  readonly memory?: MemoryCounts | undefined;
  readonly elapsedMs: number;
  readonly running: boolean;
  readonly active?: {readonly label: string; readonly elapsedMs: number};
  /** Screenshots (image Reads) the browser group absorbed: the file names, in order. */
  readonly shots?: readonly string[];
  /** `run` only: the rows as they draw inside the group (the inner merges still apply) and what the header says. */
  readonly items?: readonly TimelineItem[];
  readonly summary?: RunSummary;
  /** Only the final native heading moves to this row. The original thought still belongs to its round. */
  readonly heading?: string;
  readonly headingMessage?: Message;
  /** Default fold state, independent of whether a particular tool is running. */
  readonly live?: boolean;
  /** `run` only: everything the collapsed header depends on, for layout cache keys. */
  readonly sig?: string;
}
export interface MemoryCounts {readonly recalled: number; readonly wrote: number; readonly searched: number}
export interface RunSummary {
  readonly calls: number;
  readonly files: readonly {readonly path: string; readonly added?: number; readonly removed?: number}[];
  readonly browser: number;
  readonly shots: number;
  readonly failed: number;
  readonly denied: number;
}
/** Consecutive Edit calls (and Write overwrites) of one actor on one file with nothing between them: one `Edit(a.css) ×4` row. */
export interface EditRun {readonly type: 'edits'; readonly id: string; readonly path: string; readonly messages: readonly Message[]}
export type TimelineItem = {readonly type: 'message'; readonly message: Message} | ToolGroup | EditRun;

const categoryOrder: readonly ToolGroupCategory[] = ['search', 'read', 'list', 'browse', 'command', 'edit'];

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const isPlaywright = (server: string | undefined) => server !== undefined && /playwright/i.test(server);

/** Name of a browser MCP call: any Playwright-server tool or any `browser_*` tool, via the generic `mcp` tool or a direct `mcp__server__tool` name. */
function browseTool(name: string, args: Record<string, unknown>): string | undefined {
  const lower = name.toLowerCase();
  if (lower === 'mcp') {
    if (args.action === 'list' || args.action === 'servers') return undefined;
    const tool = text(args.tool);
    return tool && (/^browser_/i.test(tool) || isPlaywright(text(args.server))) ? tool : undefined;
  }
  if (lower.startsWith('mcp__') && (isPlaywright(lower.split('__')[1]) || lower.includes('__browser_'))) return lower;
  return undefined;
}

/** A browser call as the user sees it: the Playwright tool without its `browser_` prefix (`click`, `navigate`) and its arguments. */
export function browserAction(call: ToolCall): {readonly action: string; readonly args: Record<string, unknown>} | undefined {
  const args = parseArgs(call.arguments);
  const tool = browseTool(call.name, args);
  if (!tool) return undefined;
  const inner = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments as Record<string, unknown> : {};
  return {action: tool.replace(/^.*browser_/i, '').replace(/^mcp__.*?__/, '').toLowerCase(), args: call.name.toLowerCase() === 'mcp' ? inner : args};
}

// Repeated short commands in restored tool runs share the same pure classification.
const commands = new Map<string, ToolGroupCategory>();
function commandCategory(command: string): ToolGroupCategory {
  const known = commands.get(command);
  if (known) return known;
  const category = classifyShellCommand(command);
  if (command.length <= 256) {
    if (commands.size >= 128) commands.clear();
    commands.set(command, category);
  }
  return category;
}

const categoryCache = new WeakMap<Message, ToolGroupCategory | null>();
export function categorizeToolMessage(message: Message): ToolGroupCategory | undefined {
  if (message.kind !== 'tool') return undefined;
  const cached = categoryCache.get(message);
  if (cached !== undefined) return cached ?? undefined;
  const call = messageToolCall(message);
  if (!call) {categoryCache.set(message, null); return undefined;}
  let result: ToolGroupCategory | undefined;
  switch (call.name.toLowerCase()) {
    case 'read': result = 'read'; break;
    case 'grep':
    case 'glob': result = 'search'; break;
    case 'shell': {
      const command = text(parseArgs(call.arguments).command);
      result = command === undefined ? 'command' : commandCategory(command);
      break;
    }
    default: result = browseTool(call.name, parseArgs(call.arguments)) ? 'browse' : undefined;
  }
  categoryCache.set(message, result ?? null);
  return result;
}

const MEMORY_FOLDER = /(?:^|[\\/])\.logox[\\/]memory(?:[\\/]|$)/;
/** What one call does to the memory folders (`<project>/.logox/memory`, `~/.logox/memory`): Read recalls, Write/Edit writes, Grep/Glob aimed at one searches. */
export function memoryKind(message: Message): 'recalled' | 'wrote' | 'searched' | undefined {
  return memoryCall(message)?.kind;
}
const memoryCache = new WeakMap<Message, {kind: 'recalled' | 'wrote' | 'searched'; file: string} | null>();
function memoryCall(message: Message): {kind: 'recalled' | 'wrote' | 'searched'; file: string} | undefined {
  if (message.kind !== 'tool') return undefined;
  const cached = memoryCache.get(message);
  if (cached !== undefined) return cached ?? undefined;
  const call = messageToolCall(message);
  const args = call ? parseArgs(call.arguments) : {};
  const file = text(args.file_path) ?? text(args.path);
  const name = call?.name.toLowerCase();
  let result: {kind: 'recalled' | 'wrote' | 'searched'; file: string} | null = null;
  if (file && MEMORY_FOLDER.test(file) && (name === 'read' || name === 'write' || name === 'edit')) result = {kind: name === 'read' ? 'recalled' : 'wrote', file};
  else if ((name === 'grep' || name === 'glob') && [file, text(args.pattern), text(args.glob)].some(value => value !== undefined && MEMORY_FOLDER.test(value))) result = {kind: 'searched', file: file ?? ''};
  memoryCache.set(message, result);
  return result ?? undefined;
}

export function leaf(value: string): string {
  return value.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? value;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function shellComment(command: string): string | undefined {
  const match = /^\s*#\s*(.+)/.exec(command);
  return match?.[1]?.trim() || undefined;
}

function shellTarget(command: string, category: ToolGroupCategory): string | undefined {
  const stripped = command.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#')).join('\n');
  const first = shellWords(stripped.split(/&&|\|\||[;|\n]/)[0] ?? '').words;
  if (!first.length) return undefined;
  if (category === 'command') return shellExecutable(first[0]!) || undefined;
  const last = [...first.slice(1)].reverse().find(word => !word.startsWith('-') && !word.startsWith('$'));
  return last ? leaf(last) : undefined;
}

const targetCache = new WeakMap<ToolCall, string>();
/** Stable at submission. Groups prefer a browser host or the file a shell command inspected. */
export function toolTarget(call: ToolCall, category?: ToolGroupCategory): string {
  if (!category && targetCache.has(call)) return targetCache.get(call)!;
  const args = parseArgs(call.arguments), name = call.name.toLowerCase();
  const file = text(args.file_path) ?? text(args.path);
  let target: string | undefined;
  if (name === 'shell') {
    const command = text(args.command);
    if (command) target = category ? shellTarget(command, category) : shellComment(command) ?? shellTarget(command, 'command');
  } else if (name === 'mcp' || name.startsWith('mcp__')) {
    const url = text(args.url);
    const action = browseTool(call.name, args) ?? text(args.tool) ?? text(args.action) ?? name.split('__')[2];
    target = category === 'browse' && url ? hostOf(url) : action?.replace(/^mcp__.*?__/, '').replace(/^browser_/, '');
    if (!category && target) target = target.charAt(0).toUpperCase() + target.slice(1).replace(/_/g, ' ');
  } else if (name === 'grep' || name === 'glob') target = text(args.pattern) ?? text(args.glob) ?? (file && leaf(file));
  else if (file) target = leaf(file);
  const clipped = clipEllipsis(target ?? '', 40);
  if (!category) targetCache.set(call, clipped);
  return clipped;
}

const groupTargets = new WeakMap<Message, string | null>();
function callTarget(message: Message, category: ToolGroupCategory): string | undefined {
  if (category === 'command') return undefined;
  const cached = groupTargets.get(message);
  if (cached !== undefined) return cached ?? undefined;
  const call = messageToolCall(message);
  const target = call && toolTarget(call, category);
  groupTargets.set(message, target || null);
  return target || undefined;
}

function activeLabel(message: Message): string | undefined {
  const call = messageToolCall(message);
  if (!call) return undefined;
  const args = parseArgs(call.arguments);
  const name = call.name.toLowerCase();
  const clip = (value: string) => value.length > 80 ? value.slice(0, 77) + '...' : value;
  if (name === 'shell') {
    const command = text(args.command);
    if (!command) return 'Shell';
    const comment = shellComment(command);
    if (comment) return clip(comment);
    return clip('$ ' + (command.split(/\r?\n/).find(line => line.trim() && !line.trim().startsWith('#'))?.trim() ?? command.trim()));
  }
  if (name === 'read') return 'Read ' + leaf(text(args.file_path) ?? text(args.path) ?? '');
  if (name === 'grep' || name === 'glob') return `${name === 'grep' ? 'Grep' : 'Glob'} ${clip(text(args.pattern) ?? '')}`.trim();
  const tool = browseTool(call.name, args);
  return tool ? 'Browse ' + clip(text(args.url) ? hostOf(String(args.url)) : tool.replace(/^.*browser_/, '')) : undefined;
}

function notExecuted(message: Message): boolean {
  return message.step?.disposition === 'denied' || message.step?.disposition === 'skipped' || message.step?.state === 'cancelled';
}

export function isFailed(message: Message): boolean {
  return Boolean(message.step?.disposition) || message.step?.state === 'failed' || message.step?.state === 'cancelled';
}

function silentTool(message: Message): boolean {
  return (message.step?.terminalVisibility ?? defaultToolRegistry.getTerminalVisibility(messageToolCall(message)?.name ?? '')) === 'silent';
}

/** A visible intent heading starts a new run; ordinary thinking is invisible here. */
export function isNeutral(message: Message): boolean {
  if (message.kind === 'thinking') return !summaryHeading(message);
  if (message.kind === 'tool') return silentTool(message) && !isFailed(message) && message.step?.state !== 'waiting' && !message.step?.auto; // a failed one draws its own row
  return message.role === 'assistant' && !message.kind && !message.text.trim();
}

const independent = new Set(['SendMessage', 'Actor', 'Automa', 'CancelActor', 'AskUserQuestion', 'Plan', 'Reload', 'ListActors', 'CraftActor', 'ReadActor']);

/** Keep conversations and substantive Scripts visible. A clean read-only
 * exploration may join a run. Never bury a live approval or a caught error. */
export function standsAlone(message: Message, titled = false): boolean {
  if (message.kind !== 'tool') return false;
  const name = messageToolCall(message)?.name;
  if (message.step?.state === 'waiting' || message.step?.auto || message.step?.terminalVisibility === 'notice' || silentTool(message)) return true;
  if (message.step?.facts?.outbound) return true;
  // Background commands own independently folding receipts, even under a native heading.
  if (name === 'Shell' && message.step?.facts?.command?.jobId) return true;
  if (name !== 'Script') return !name || independent.has(name);
  const calls = message.step?.script;
  // A titled Script can share its intent with adjacent tools unless it owns a nested issue.
  if (titled) return !!calls?.some(row => row.state !== 'completed' && row.state !== 'running');
  return message.step?.state !== 'completed' || !calls?.length ||
    calls.some(row => row.state !== 'completed' || !['Read', 'Glob', 'Grep'].includes(row.call.name));
}

const imageExtensions = /.(?:png|jpe?g|gif|webp)$/i;
/** A Read of an image file: the screenshot an actor just took, or any picture it looked at. */
export function imageReadPath(message: Message): string | undefined {
  const call = messageToolCall(message);
  if (message.kind !== 'tool' || call?.name.toLowerCase() !== 'read') return undefined;
  const args = parseArgs(call.arguments);
  const file = text(args.file_path) ?? text(args.path);
  return file && imageExtensions.test(file) ? file : undefined;
}

function buildGroup(messages: readonly Message[], now: number, kind: ToolGroup['kind'], shots: readonly string[] = []): ToolGroup {
  const counts: Partial<Record<ToolGroupCategory, number>> = {};
  const targets: string[] = [];
  const memoryFiles = {recalled: new Set<string>(), wrote: new Set<string>()};
  let searchedMemory = 0;
  let elapsedMs = 0, running = false;
  let active: ToolGroup['active'];
  for (const message of messages) {
    const category = kind === 'run' ? workCategory(message) : categorizeToolMessage(message), memory = memoryCall(message);
    if (message.kind !== 'tool' || isNeutral(message) || (kind !== 'run' && !category && memory?.kind !== 'wrote')) continue;
    if (memory) {
      if (memory.kind === 'searched') searchedMemory++; else memoryFiles[memory.kind].add(memory.file);
    } else if (category) counts[category] = (counts[category] ?? 0) + 1;
    const target = category ? callTarget(message, category) : undefined;
    if (target && !targets.includes(target)) targets.push(target);
    elapsedMs += message.step?.elapsedMs ?? 0;
    if (message.step?.state === 'running') {
      running = true;
      const label = activeLabel(message);
      if (label) {
        const since = message.step.runningSince;
        active = {label, elapsedMs: since ? Math.max(message.step.elapsedMs, now - since) : message.step.elapsedMs};
      }
    }
  }
  const memory = {recalled: memoryFiles.recalled.size, wrote: memoryFiles.wrote.size, searched: searchedMemory};
  return {type: 'group', kind, id: toolGroupFoldId(messages[0]!.id), messages, counts, targets, elapsedMs, running,
    ...(memory.recalled || memory.wrote || memory.searched ? {memory} : {}), ...(active ? {active} : {}), ...(shots.length ? {shots} : {})};
}

/** Folds runs of mergeable edits (same owner, same file, nothing drawn between them) into one `edits` item; neutral rows draw nothing and do not break a run. */
function mergeEdits(items: readonly TimelineItem[]): TimelineItem[] {
  const result: TimelineItem[] = [];
  let run: Message[] = [], path = '', held: TimelineItem[] = [];
  const flush = () => {
    if (run.length > 1) result.push({type: 'edits', id: run[0]!.id + '-edits', path, messages: run});
    else for (const message of run) result.push({type: 'message', message});
    result.push(...held);
    run = []; held = []; path = '';
  };
  for (const item of items) {
    const target = item.type === 'message' && !notExecuted(item.message) ? mergeableEditPath(item.message) : undefined;
    if (item.type === 'message' && target !== undefined) {
      if (run.length && (target !== path || item.message.ownerId !== run[0]!.ownerId)) flush();
      run.push(item.message); path = target;
    } else if (run.length && item.type === 'message' && isNeutral(item.message)) held.push(item);
    else {flush(); result.push(item);}
  }
  flush();
  return result;
}

export function groupToolMessages(messages: readonly Message[], opts: {screenshots?: boolean} = {}): TimelineItem[] {
  const items: TimelineItem[] = [];
  const now = Date.now();
  let calls: Message[] = [];   // collapsible calls plus absorbed neutral messages, in order
  let runKind: ToolGroup['kind'] | undefined; // browser actions never mix with reads, searches and commands
  let callCount = 0;
  let pending: Message[] = []; // neutral messages after the last call, not yet known to be inside the group
  let shots: string[] = [];    // screenshots absorbed into the current browser group

  const flush = () => {
    // Two calls are the smallest explore group; every browser sequence is one.
    if (callCount >= (runKind === 'browser' ? 1 : 2)) items.push(buildGroup(calls, now, runKind ?? 'explore', shots));
    else for (const message of calls) items.push({type: 'message', message});
    for (const message of pending) items.push({type: 'message', message});
    calls = [];
    shots = [];
    runKind = undefined;
    callCount = 0;
    pending = [];
  };
  const emit = (message: Message) => items.push({type: 'message', message});

  for (const message of messages) {
    if ((message.role as string) === 'context') continue;
    if (isNeutral(message)) {
      if (callCount > 0) pending.push(message); else emit(message);
      continue;
    }
    if (message.kind === 'tool') {
      const category = categorizeToolMessage(message) ?? (memoryKind(message) === 'wrote' ? 'read' : undefined); // a memory write joins the group, counted as memory
      if (category && !isFailed(message) && !message.step?.facts?.command?.jobId) {
        // The screenshot an actor just took and then Reads belongs to the Browser row it follows.
        const shot = runKind === 'browser' && opts.screenshots !== false ? imageReadPath(message) : undefined;
        const kind = category === 'browse' || shot ? 'browser' : 'explore';
        if (shot) shots.push(leaf(shot));
        if (runKind && runKind !== kind) flush();
        runKind = kind;
        calls.push(...pending, message);
        pending = [];
        callCount++;
        continue;
      }
      flush();
      emit(message);
      continue;
    }
    flush();
    emit(message);
  }
  flush();
  return mergeEdits(items);
}

export function summarizeGroup(group: ToolGroup): string {
  const parts: string[] = [];
  for (const category of categoryOrder) {
    const n = group.counts[category];
    if (!n) continue;
    switch (category) {
      case 'search': parts.push(`searched ${n}`); break;
      case 'read': parts.push(`read ${n} ${n === 1 ? 'file' : 'files'}`); break;
      case 'list': parts.push(`listed ${n}`); break;
      case 'browse': parts.push(`browsed ${n}`); break;
      case 'command': parts.push(`ran ${n}`); break;
      case 'edit': parts.push(`edited ${n}`); break;
    }
  }
  return [...parts, ...memoryParts(group.memory, false, false).map(part => part.text)].join(' · ');
}

/** Memory calls in a group header: `recalled 2 memories`, `wrote 1 memory`, `searched memories`; present tense (`Recalling`, `Writing`, `Searching`) while running; `capital` for the header row, whose verbs are capitalised. */
export function memoryParts(memory: MemoryCounts | undefined, running: boolean, capital: boolean): {readonly kind: 'recalled' | 'wrote' | 'searched'; readonly text: string}[] {
  if (!memory) return [];
  const noun = (count: number) => count + (count === 1 ? ' memory' : ' memories');
  const cased = (verb: string) => capital || running ? verb : verb.toLowerCase();
  return [
    ...(memory.recalled ? [{kind: 'recalled' as const, text: cased(running ? 'Recalling ' : 'Recalled ') + noun(memory.recalled)}] : []),
    ...(memory.wrote ? [{kind: 'wrote' as const, text: cased(running ? 'Writing ' : 'Wrote ') + noun(memory.wrote)}] : []),
    ...(memory.searched ? [{kind: 'searched' as const, text: cased(running ? 'Searching' : 'Searched') + ' memories'}] : []),
  ];
}

/** A saved file takes precedence over a follow-up command, even when that command failed. */
function workCategory(message: Message): ToolGroupCategory | undefined {
  if (message.kind !== 'tool') return;
  const name = messageToolCall(message)?.name;
  if (message.step?.facts?.file || name === 'Write' || name === 'Edit') return 'edit';
  if (name === 'ShellJob') return 'command';
  if (name === 'WebSearch' || name === 'WebFetch') return 'search';
  return categorizeToolMessage(message);
}
export function summarizeRun(messages: readonly Message[]): RunSummary {
  const files = new Map<string, RunSummary['files'][number]>();
  function saved(file: NonNullable<NonNullable<Message['step']>['facts']>['file']) {
    if (!file) return;
    const {path, stats} = file, prev = files.get(path);
    if (!stats || (prev && prev.added === undefined)) files.set(path, {path});
    else files.set(path, {path, added: (prev?.added ?? 0) + stats.added, removed: (prev?.removed ?? 0) + stats.removed});
  }
  let calls = 0, browser = 0, imageReads = 0, screenshotActions = 0, failed = 0, denied = 0;
  for (const message of messages) {
    if (message.kind !== 'tool' || isNeutral(message)) continue;
    calls++;
    saved(message.step?.facts?.file);
    for (const child of message.step?.script ?? []) saved(child.facts?.file);
    if (isFailed(message)) {
      if (message.step?.disposition === 'denied') denied++;
      else if (!notExecuted(message)) failed++;
      continue;
    }

    if (categorizeToolMessage(message) === 'browse') {
      browser++;
      const call = messageToolCall(message);
      if (call && browserAction(call)?.action.includes('screenshot')) screenshotActions++;
    }
    if (imageReadPath(message)) imageReads++;
  }
  return {calls, files: [...files.values()], browser, shots: imageReads || screenshotActions, failed, denied};
}

// Grouping needs boundaries and identities. Counts, targets and nested rows
// belong to the card and can wait until a settled group enters the viewport.
function runGroup(messages: readonly Message[], live: boolean, headingMessage?: Message): ToolGroup {
  if (live || messages.some(m => m.step?.state === 'running')) return describeRun(messages, live, headingMessage);
  let details: ToolGroup | undefined;
  const read = () => details ??= describeRun(messages, live, headingMessage);
  const heading = headingMessage && summaryHeading(headingMessage)?.title;
  return {
    type: 'group', kind: 'run', id: toolRunFoldId(messages[0]!.id), messages, live, running: false,
    ...(heading && headingMessage ? {heading, headingMessage} : {}),
    get counts() {return read().counts;},
    get targets() {return read().targets;},
    get memory() {return read().memory;},
    get elapsedMs() {return read().elapsedMs;},
    get summary() {return read().summary!;},
    get sig() {return read().sig!;},
    get items() {return read().items!;},
  };
}

function describeRun(messages: readonly Message[], live: boolean, headingMessage?: Message): ToolGroup {
  const summary = summarizeRun(messages);
  const heading = headingMessage && summaryHeading(headingMessage)?.title;
  const base = buildGroup(messages, Date.now(), 'run');
  const sig = JSON.stringify([heading, live, base.counts, base.memory, summary]);
  return {...base, id: toolRunFoldId(messages[0]!.id), live, summary, sig,
    items: messages.map(message => ({type: 'message', message})),
    ...(heading && headingMessage ? {heading, headingMessage} : {})};
}

function sameWork(a: Message, b: Message): boolean {
  return a.ownerId === b.ownerId && a.activityId === b.activityId && a.sessionId === b.sessionId;
}

/** A native title binds the following calls across categories. Otherwise split on a change of
 * work after two similar calls, not every time an isolated read and edit alternate. Never
 * repartition a closed group when another tool arrives. Browser sequences keep their own UI. */
export function groupTimeline(messages: readonly Message[], opts: {live?: boolean; ended?: boolean; verbose?: boolean} = {}): TimelineItem[] {
  if (opts.verbose) return groupToolMessages(messages, {screenshots: false});
  const out: TimelineItem[] = [];
  let run: Message[] = [], pending: Message[] = [];
  let heading: Message | undefined;
  let phase: 'explore' | 'edit' | 'command' | 'browse' | undefined;
  let streak = 0;
  const emit = (message: Message) => out.push({type: 'message', message});
  const close = (tail = false) => {
    if (run.length) {
      const live = tail && !opts.ended && (opts.live === true || run.some(m => m.step?.state === 'running'));
      if (!heading && phase === 'browse') {
        const shots = run.flatMap(m => {
          const image = !isNeutral(m) && imageReadPath(m);
          return image ? [leaf(image)] : [];
        });
        out.push(buildGroup(run, Date.now(), 'browser', shots));
      } else if (!heading && run.length > 1 && phase === 'edit' && mergeableEditPath(run[0]!)) {
        // One complete same-file diff already has its own fold, line totals and per-edit hunks.
        const merged = mergeEdits(run.map(message => ({type: 'message', message})));
        if (merged[0]?.type === 'edits' && merged.slice(1).every(item => item.type === 'message' && isNeutral(item.message))) out.push(...merged);
        else out.push(runGroup(run, live));
      } else if (heading || run.length > 1) out.push(runGroup(run, live, heading));
      else emit(run[0]!);
    }
    pending.forEach(emit);
    run = []; pending = []; heading = undefined; phase = undefined; streak = 0;
  };
  for (const message of messages) {
    if ((message.role as string) === 'context') continue;
    if (run.length && !sameWork(run[0]!, message)) close();
    if (isNeutral(message) && !message.step?.recovered) {
      if (run.length) pending.push(message); else emit(message);
      continue;
    }
    const prev = run.length ? undefined : out.at(-1);
    const preceding = prev?.type === 'message' && sameWork(prev.message, message) && !prev.message.step?.recovered && summaryHeading(prev.message)
      ? prev.message : undefined;
    if (message.kind !== 'tool' || standsAlone(message, !!(heading || preceding)) || message.step?.state === 'cancelled' || message.step?.disposition === 'skipped') {
      close(); emit(message); continue;
    }
    const category = workCategory(message);
    const next = category === 'browse' || (phase === 'browse' && imageReadPath(message)) ? 'browse'
      : category === 'command' || category === 'edit' ? category : 'explore';
    if (!heading && phase && phase !== next && (phase === 'browse' || next === 'browse' || streak >= 2)) close();
    if (preceding) {heading = preceding; out.pop();}
    // Browser rows have no failure counters: leave an unsuccessful action visible.
    if (!heading && next === 'browse' && isFailed(message)) {close(); emit(message); continue;}
    streak = phase === next ? streak + 1 : 1;
    phase = next;
    run.push(...pending, message);
    pending = [];
  }
  close(true);
  return out;
}
