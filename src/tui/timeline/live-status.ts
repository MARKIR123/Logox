import type {Message, Step} from '../../runtime/contracts.js';
import type {ToolCall} from '../../runtime/messages.js';
import type {RetryInfo} from '../../runtime/retry-notice.js';
import {getToolUI, isVisibleToolMessage} from '../../tools/ui-registry.js';
import {summaryHeading} from './thinking-groups.js';
import {messageToolCall} from './tool-ui.js';
import {messageCardTitle} from './tool-card.js';

/** A folded card names the current request and its running activity. Reply prose never supplies a label. */
export interface LiveStatus {
  /** The current request’s provider summary title. */
  readonly heading?: string;
  /** When no title or running activity is available, use the latest tool of this reply. */
  readonly derived?: string;
  /** The running tool (plus a count for batches), thinking or drafting activity. */
  readonly activity?: string;
  /** When the clocked work started; the card draws `now - clockStart` live. Absent when there is nothing to time. */
  readonly clockStart?: number;
  /** `activity` is the thinking or drafting state (drawn italic, like the card's own thinking row), not a running tool. */
  readonly thinking?: true;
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

/** The live state between a failed request and the next attempt. */
export function reconnectLabel(info: RetryInfo | undefined): string {
  return info ? `Reconnecting (${info.attempt}/${info.max})` : 'Reconnecting';
}

const running = (step: Step | undefined): step is Step => step?.state === 'running';
const startOf = (step: Step): number | undefined => step.runningSince === undefined ? undefined : step.runningSince - step.elapsedMs;
/** A request's own thinking step: the boundary that opens a reply (a draft step has no group). */
const opensReply = (message: Message): boolean => message.kind === 'thinking' && message.step?.groupId !== undefined;

/** The stage label of a tool call: the tool's own `stageLabel`, else `Using <Name>`. */
export function toolStageLabel(call: ToolCall, cwd?: string): string {
  return getToolUI(call.name).stageLabel?.(call, cwd) ?? 'Using ' + call.name.replace(/^mcp__/, '').replace(/__/g, ' › ');
}

/** Derive status from activity messages in order, starting a fresh title at each request. */
export function liveStatus(messages: readonly Message[], cwd?: string): LiveStatus | undefined {
  let boundary = -1;
  for (let index = messages.length - 1; index >= 0; index--) if (opensReply(messages[index]!)) {boundary = index; break;}
  const reply = messages.slice(boundary + 1);
  const heading = boundary >= 0 ? summaryHeading(messages[boundary]!)?.title : undefined;
  const tools = messages.filter(message => message.kind === 'tool' && running(message.step) && isVisibleToolMessage(message));
  const first = tools[0];
  const call = first ? messageToolCall(first) : undefined;
  if (first && call) {
    if (first.step?.briefCheck) {
      const detail = first.step.briefCheck.detail?.replace(/\s+/g, ' ').trim() || 'thinking';
      return {...(heading ? {heading} : {}), activity: `Checking briefs · ${detail}`, clockStart: first.step.briefCheck.startedAt};
    }
    const text = messageCardTitle(first, call, cwd).replace(/\s+/g, ' ').trim() + (tools.length > 1 ? ` +${tools.length - 1}` : '');
    const start = startOf(first.step!);
    return {...(heading ? {heading} : {}), activity: text, ...(start !== undefined ? {clockStart: start} : {})};
  }
  // No tool runs: the model is generating. A streaming tool call shows what it is writing, otherwise the thinking state.
  const drafting = messages.slice(Math.max(0, boundary)).findLast(message => message.kind === 'thinking' && running(message.step) && message.step.drafting);
  const thinking = boundary >= 0 && running(messages[boundary]!.step) ? messages[boundary]! : drafting;
  const step = drafting?.step ?? thinking?.step;
  if (!step || !running(step)) {
    if (heading) return {heading};
    const lastTool = reply.findLast(message => message.kind === 'tool' && isVisibleToolMessage(message));
    const lastCall = lastTool ? messageToolCall(lastTool) : undefined;
    if (lastCall) return {derived: toolStageLabel(lastCall, cwd)};
    const last = reply.at(-1);
    return last?.role === 'assistant' && !last.kind && last.text.trim() ? {activity: 'Replying'} : undefined;
  }
  const start = startOf(step);
  return {...(step.drafting && heading ? {heading} : {}), activity: step.drafting ? draftingLabel(step.drafting) : heading ?? 'Thinking', thinking: true, ...(start !== undefined ? {clockStart: start} : {})};
}

/** Plain version for places without a clock, such as the pill hover detail. */
export function liveStatusLine(status: LiveStatus | undefined): string | undefined {
  if (!status) return undefined;
  return [status.heading ?? status.derived, status.activity].filter(Boolean).join(' · ') || undefined;
}
