import type {Message} from '../../runtime/contracts.js';
import {classifyShellCommand, shellExecutable} from '../../tools/ShellTool/classify.js';
import {shellWords} from '../../permissions/shell.js';
import type {ToolCall} from '../../runtime/messages.js';
import {messageToolCall} from './tool-ui.js';
import {mergeableEditPath} from '../../tools/EditTool/UI.js';

export type ToolGroupCategory = 'search' | 'read' | 'list' | 'browse' | 'command';
export interface ToolGroup {
  readonly type: 'group';
  /** `browser`: a run of page actions (one `Browser` card); `explore`: reads, searches, listings and commands. */
  readonly kind: 'explore' | 'browser';
  readonly id: string;
  readonly messages: readonly Message[];
  readonly counts: Readonly<Partial<Record<ToolGroupCategory, number>>>;
  readonly targets: readonly string[];
  readonly elapsedMs: number;
  readonly running: boolean;
  readonly active?: {readonly label: string; readonly elapsedMs: number};
}
/** Consecutive Edit calls (and Write overwrites) of one actor on one file with nothing between them: one `Edit(a.css) ×4` row. */
export interface EditRun {readonly type: 'edits'; readonly id: string; readonly path: string; readonly messages: readonly Message[]}
/** Failed Plan calls followed by a successful Plan call of the same actor (no other tool call in between): one row with `(N retries)`. */
export interface PlanRun {readonly type: 'plan'; readonly id: string; readonly message: Message; readonly retries: readonly Message[]}
export type TimelineItem = {readonly type: 'message'; readonly message: Message} | ToolGroup | EditRun | PlanRun;

const categoryOrder: readonly ToolGroupCategory[] = ['search', 'read', 'list', 'browse', 'command'];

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
    const tool = text(args.tool);
    if (tool) return /^browser_/i.test(tool) || isPlaywright(text(args.server)) ? tool : undefined;
    return isPlaywright(text(args.server)) ? text(args.action) ?? 'list' : undefined; // e.g. listing the Playwright tools
  }
  if (lower.startsWith('mcp__') && (isPlaywright(lower.split('__')[1]) || lower.includes('__browser_'))) return lower;
  return undefined;
}

/** A browser call as the user sees it: the Playwright tool without its `browser_` prefix (`click`, `navigate`, `list`) and its arguments. */
export function browserAction(call: ToolCall): {readonly action: string; readonly args: Record<string, unknown>} | undefined {
  const args = parseArgs(call.arguments);
  const tool = browseTool(call.name, args);
  if (!tool) return undefined;
  const inner = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments as Record<string, unknown> : {};
  return {action: tool.replace(/^.*browser_/i, '').replace(/^mcp__.*?__/, '').toLowerCase(), args: call.name.toLowerCase() === 'mcp' ? inner : args};
}

const categoryCache = new WeakMap<Message, ToolGroupCategory | null>();
export function categorizeToolMessage(message: Message): ToolGroupCategory | undefined {
  if (message.kind !== 'tool') return undefined;
  const cached = categoryCache.get(message);
  if (cached !== undefined) return cached ?? undefined;
  const call = messageToolCall(message);
  if (!call) {categoryCache.set(message, null); return undefined;}
  const args = parseArgs(call.arguments);
  let result: ToolGroupCategory | undefined;
  switch (call.name.toLowerCase()) {
    case 'read': result = 'read'; break;
    case 'grep':
    case 'glob': result = 'search'; break;
    case 'shell': {
      const command = text(args.command);
      result = command === undefined ? 'command' : classifyShellCommand(command);
      break;
    }
    default: result = browseTool(call.name, args) ? 'browse' : undefined;
  }
  categoryCache.set(message, result ?? null);
  return result;
}

function leaf(value: string): string {
  const name = value.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? value;
  return name.length > 40 ? name.slice(0, 37) + '...' : name;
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

const targetCache = new WeakMap<Message, string | null>();
function callTarget(message: Message, category: ToolGroupCategory): string | undefined {
  if (category === 'command') return undefined; // command names only count in `ran N`, never as targets
  const cached = targetCache.get(message);
  if (cached !== undefined) return cached ?? undefined;
  const call = messageToolCall(message);
  if (!call) {targetCache.set(message, null); return undefined;}
  const args = parseArgs(call.arguments);
  let result: string | undefined;
  switch (category) {
    case 'browse': {
      const url = text(args.url);
      if (url) result = hostOf(url);
      else {
        const tool = browseTool(call.name, args);
        result = tool ? tool.replace(/^.*browser_/, '').replace(/^mcp__/, '') : undefined;
      }
      break;
    }
    default: {
      if (call.name.toLowerCase() === 'shell') result = text(args.command) ? shellTarget(String(args.command), category) : undefined;
      else {
        const file = text(args.file_path) ?? text(args.path);
        if (call.name.toLowerCase() === 'read' && file) result = leaf(file);
        else result = text(args.pattern) ?? (file ? leaf(file) : undefined);
      }
    }
  }
  targetCache.set(message, result ?? null);
  return result;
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

function isFailed(message: Message): boolean {
  return Boolean(message.step?.disposition) || message.step?.state === 'failed' || message.step?.state === 'cancelled';
}

/** Invisible or empty entries that never break a run: thinking, silent tools, empty assistant text (not a `⏵` heading row). */
function isNeutral(message: Message): boolean {
  if (message.kind === 'thinking') return true;
  if (message.kind === 'tool') return message.step?.terminalVisibility === 'silent' && !isFailed(message); // a failed one draws its own row
  return message.role === 'assistant' && !message.kind && !message.text.trim(); // a reply that is only a `⏵` line draws a step heading, so it ends a run
}

function buildGroup(messages: readonly Message[], now: number, kind: ToolGroup['kind']): ToolGroup {
  const counts: Partial<Record<ToolGroupCategory, number>> = {};
  const targets: string[] = [];
  let elapsedMs = 0, running = false;
  let active: ToolGroup['active'];
  for (const message of messages) {
    const category = categorizeToolMessage(message);
    if (!category || message.kind !== 'tool') continue;
    counts[category] = (counts[category] ?? 0) + 1;
    const target = callTarget(message, category);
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
  return {type: 'group', kind, id: messages[0]!.id + '-group', messages, counts, targets, elapsedMs, running,
    ...(active ? {active} : {})};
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
    const target = item.type === 'message' ? mergeableEditPath(item.message) : undefined;
    if (item.type === 'message' && target !== undefined) {
      if (run.length && (target !== path || item.message.ownerId !== run[0]!.ownerId)) flush();
      run.push(item.message); path = target;
    } else if (run.length && item.type === 'message' && isNeutral(item.message)) held.push(item);
    else {flush(); result.push(item);}
  }
  flush();
  return result;
}

function isPlanMessage(message: Message): boolean {
  if (message.kind !== 'tool') return false;
  return messageToolCall(message)?.name.toLowerCase() === 'plan';
}
function isPlanFailure(message: Message): boolean {
  return message.step?.state === 'failed' || message.step?.disposition === 'error';
}
function isPlanSuccess(message: Message): boolean {
  return (message.step?.state === 'completed' || message.step?.state === undefined) && !message.step?.disposition;
}

/** Folds failed Plan calls into the subsequent successful Plan call of the same actor when no other tool call or user turn intervened. */
function mergePlanRetries(items: readonly TimelineItem[]): TimelineItem[] {
  const result: TimelineItem[] = [];
  let pending: {failures: Message[]; items: TimelineItem[]; ownerId: string; activityId?: string} | undefined;
  const flush = () => {
    if (!pending) return;
    result.push(...pending.items);
    pending = undefined;
  };
  for (const item of items) {
    if (item.type !== 'message') {flush(); result.push(item); continue;}
    const msg = item.message;
    if (isPlanMessage(msg)) {
      if (pending && pending.ownerId !== msg.ownerId) flush();
      if (isPlanFailure(msg)) {
        if (!pending) pending = {failures: [msg], items: [item], ownerId: msg.ownerId, ...(msg.activityId ? {activityId: msg.activityId} : {})};
        else {pending.failures.push(msg); pending.items.push(item);}
        continue;
      }
      if (isPlanSuccess(msg)) {
        if (pending) {
          const failureSet = new Set(pending.failures);
          for (const held of pending.items) if (held.type !== 'message' || !failureSet.has(held.message)) result.push(held);
          result.push({type: 'plan', id: msg.id, message: msg, retries: pending.failures});
          pending = undefined;
        } else {
          result.push(item);
        }
        continue;
      }
      flush(); result.push(item); continue;
    }
    if (pending) {
      if (isNeutral(msg)) {pending.items.push(item); continue;}
      if (msg.role === 'assistant' && !msg.kind && msg.ownerId === pending.ownerId && (!msg.activityId || !pending.activityId || msg.activityId === pending.activityId)) {
        pending.items.push(item); continue;
      }
      flush();
    }
    result.push(item);
  }
  flush();
  return result;
}

export function groupToolMessages(messages: readonly Message[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const now = Date.now();
  let calls: Message[] = [];   // collapsible calls plus absorbed neutral messages, in order
  let runKind: ToolGroup['kind'] | undefined; // browser actions never mix with reads, searches and commands
  let callCount = 0;
  let pending: Message[] = []; // neutral messages after the last call, not yet known to be inside the group

  const flush = () => {
    // Two calls are the smallest explore group; every browser sequence is one.
    if (callCount >= (runKind === 'browser' ? 1 : 2)) items.push(buildGroup(calls, now, runKind ?? 'explore'));
    else for (const message of calls) items.push({type: 'message', message});
    for (const message of pending) items.push({type: 'message', message});
    calls = [];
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
      const category = categorizeToolMessage(message);
      if (category && !isFailed(message)) {
        const kind = category === 'browse' ? 'browser' : 'explore';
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
  return mergePlanRetries(mergeEdits(items));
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
    }
  }
  return parts.join(' · ');
}
