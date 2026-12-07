import type {Message, Step} from '../../runtime/contracts.js';
import type {ToolCall} from '../../runtime/messages.js';
import {extractNarration} from '../../runtime/narration.js';
import {getToolUI, isVisibleToolMessage} from '../../tools/ui-registry.js';
import {messageToolCall} from './tool-ui.js';
import {messageCardTitle} from './tool-card.js';

/**
 * What an actor's card says it is doing right now, from facts the runtime already has. Two layers:
 * 1. always: the running tool (its own card title, plus a count when a batch runs several) or the thinking state, with a live clock;
 * 2. when the model offered it: the `⏵` line of its CURRENT reply (the reply that began after the latest request started).
 * A reply that wrote none leaves layer 1 alone, except in the gap where nothing runs and nothing thinks (between the tool calls of a reply): there the label derived from that reply's latest
 * tool call (`Reading src/a.ts`, the tool's own `stageLabel`) keeps the card from going blank. It is display only. Nothing here ever reminds or enforces. Reasoning text never feeds it.
 */
export interface LiveStatus {
  /** The current reply's own `⏵` line, when it wrote one. */
  readonly narration?: string;
  /** The fallback stage label derived from the reply's latest tool call; only when the reply wrote no `⏵` line and nothing is running or thinking. Never stored, never sent to a model. */
  readonly derived?: string;
  /** Layer 1: the running tool (`Read(a.ts) +2` for a batch) or, with no narration, the thinking or drafting state. */
  readonly activity?: string;
  /** When the clocked work started; the card draws `now - clockStart` live. Absent when there is nothing to time. */
  readonly clockStart?: number;
}

/** `Writing Edit(file.svg) · 14.2k chars`: what a request is doing while a tool call's arguments stream in. */
export function draftingLabel(drafting: NonNullable<Step['drafting']>): string {
  const file = drafting.target?.split(/[\\/]/).filter(Boolean).at(-1);
  const chars = drafting.chars < 1000 ? String(drafting.chars) : (drafting.chars / 1000).toFixed(drafting.chars < 100_000 ? 1 : 0) + 'k';
  return `Writing ${drafting.tool}${file ? '(' + file + ')' : ''} · ${chars} chars`;
}

/** Formats elapsed milliseconds as `m:ss` (e.g. `0:42`) for the live brief-check row. */
export function briefCheckClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** `Checking briefs · 0:42 · Read rig-contract.md` (or `thinking` before any tool runs). */
export function briefCheckLabel(briefCheck: NonNullable<Step['briefCheck']>, now = Date.now()): string {
  const detail = briefCheck.detail?.replace(/\s+/g, ' ').trim() || 'thinking';
  return `Checking briefs · ${briefCheckClock(now - briefCheck.startedAt)} · ${detail}`;
}

export interface RetryInfo {
  readonly attempt?: number;
  readonly max?: number;
  readonly waitSeconds?: number;
  readonly reason?: string;
}

/** Parses retry counter, wait seconds and concise reason from both `· Retrying` and legacy `. Retrying...` strings. */
export function parseRetryDetail(detail: string): RetryInfo {
  const counter = /Retrying(?: in (\d+)s)? \((\d+)\/(\d+)\)/i.exec(detail);
  const single = !counter ? /retrying(?: in (\d+)s)? \((\d+)\)/i.exec(detail) : null;
  const wait = counter?.[1] ?? single?.[1];
  const attempt = counter ? Number(counter[2]) : single ? Number(single[2]) : undefined;
  const max = counter ? Number(counter[3]) : undefined;
  const before = detail.split(/\s*(?:·|\.)\s*Retrying/i)[0]?.replace(/^\[Network\]\s*/i, '').trim() ?? '';
  const reason = before && !/^Connection interrupted$/i.test(before) ? before : undefined;
  return {
    ...(attempt !== undefined ? {attempt} : {}),
    ...(max !== undefined ? {max} : {}),
    ...(wait !== undefined ? {waitSeconds: Number(wait)} : {}),
    ...(reason ? {reason} : {}),
  };
}

/** `Reconnecting (1/5)`: the live state between a dropped request and the next attempt, from the counter of the agent loop's retry report. */
export function reconnectLabel(detail: string): string {
  const info = parseRetryDetail(detail);
  return info.attempt !== undefined ? `Reconnecting (${info.attempt}${info.max !== undefined ? '/' + info.max : ''})` : 'Reconnecting';
}

const running = (step: Step | undefined): step is Step => step?.state === 'running';
const startOf = (step: Step): number | undefined => step.runningSince === undefined ? undefined : step.runningSince - step.elapsedMs;
/** A request's own thinking step: the boundary that opens a reply (a draft step has no group). */
const opensReply = (message: Message): boolean => message.kind === 'thinking' && message.step?.groupId !== undefined;

/** The stage label of a tool call: the tool's own `stageLabel`, else `Using <Name>`. */
export function toolStageLabel(call: ToolCall): string {
  return getToolUI(call.name).stageLabel?.(call) ?? 'Using ' + call.name.replace(/^mcp__/, '').replace(/__/g, ' › ');
}

/** `messages` are the activity's messages in order (narration-only ones included). Undefined when nothing is happening yet. */
export function liveStatus(messages: readonly Message[]): LiveStatus | undefined {
  let boundary = -1;
  for (let index = messages.length - 1; index >= 0; index--) if (opensReply(messages[index]!)) {boundary = index; break;}
  const reply = messages.slice(boundary + 1);
  // The narration belongs to the reply that wrote it: a newer request has already opened (the boundary), so older text is not looked at.
  const narration = reply.findLast(message => message.role === 'assistant' && !message.kind && extractNarration(message.text))?.text;
  const line = narration ? extractNarration(narration)?.narration : undefined;
  const tools = messages.filter(message => message.kind === 'tool' && running(message.step) && isVisibleToolMessage(message));
  const first = tools[0];
  const call = first ? messageToolCall(first) : undefined;
  if (first && call) {
    if (first.step?.briefCheck) {
      const detail = first.step.briefCheck.detail?.replace(/\s+/g, ' ').trim() || 'thinking';
      return {...(line ? {narration: line} : {}), activity: `Checking briefs · ${detail}`, clockStart: first.step.briefCheck.startedAt};
    }
    const text = messageCardTitle(first, call).replace(/\s+/g, ' ').trim() + (tools.length > 1 ? ` +${tools.length - 1}` : '');
    const start = startOf(first.step!);
    return {...(line ? {narration: line} : {}), activity: text, ...(start !== undefined ? {clockStart: start} : {})};
  }
  if (line) return {narration: line};
  // No tool runs: the model is generating. A streaming tool call shows what it is writing, otherwise the thinking state.
  const drafting = messages.slice(Math.max(0, boundary)).findLast(message => message.kind === 'thinking' && running(message.step) && message.step.drafting);
  const thinking = boundary >= 0 && running(messages[boundary]!.step) ? messages[boundary]! : drafting;
  const step = drafting?.step ?? thinking?.step;
  if (!step || !running(step)) {
    const lastTool = reply.findLast(message => message.kind === 'tool' && isVisibleToolMessage(message));
    const lastCall = lastTool ? messageToolCall(lastTool) : undefined;
    if (lastCall) return {derived: toolStageLabel(lastCall)};
    const last = reply.at(-1);
    return last?.role === 'assistant' && !last.kind && last.text.trim() ? {activity: 'Replying'} : undefined;
  }
  const start = startOf(step);
  return {activity: step.drafting ? draftingLabel(step.drafting) : 'Thinking', ...(start !== undefined ? {clockStart: start} : {})};
}

/** The status as one plain line (`narration · activity`), for places without a clock such as the pill hover detail. */
export function liveStatusLine(status: LiveStatus | undefined): string | undefined {
  if (!status) return undefined;
  return [status.narration ?? status.derived, status.activity].filter(Boolean).join(' · ') || undefined;
}
