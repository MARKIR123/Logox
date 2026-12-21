import {z} from 'zod';
import {parseSynopsis} from './synopsis.js';
import type {ModelMessage} from '../runtime/messages.js';
import type {RoundStatus} from './contracts.js';
import {estimateText, truncateToTokens} from './budget.js';
import {canonicalToolName} from '../tools/types.js';

/** Estimated-token caps (`budget.ts:estimateText`) on a round's memory; over-long values are truncated, never rejected. */
export const ROUND_TITLE_TOKENS = 30;
export const ROUND_SUMMARY_TOKENS = 500;
// Mechanical fallbacks quote arbitrary tool output, not a model-written handoff.
const RUNTIME_SUMMARY_TOKENS = 200;

export const roundMemorySchema = z.strictObject({
  title: z.string().min(1),
  summary: z.string(),
  source: z.enum(['model', 'runtime']),
});
export type RoundMemory = z.infer<typeof roundMemorySchema>;
export const taskDeliverySchema = z.strictObject({title: z.string().min(1).max(120), text: z.string().min(1)});
export type TaskDelivery = z.infer<typeof taskDeliverySchema>;

const field = (text: string): string => text.replace(/\|/g, '/').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
export function formatRoundIndex(input: {ordinal: number; title: string; summary: string; start: number; end: number}): string {
  if (![input.ordinal, input.start, input.end].every(value => Number.isSafeInteger(value) && value > 0) || input.end < input.start) {
    throw new Error('Round indexes require a positive ordinal and an inclusive physical line range.');
  }
  return `T${input.ordinal}|${field(input.title)}|${field(input.summary)}|${input.start}-${input.end}`;
}

/** What a plan digest line reads from a plan; `DerivedPlan` fits. */
export interface PlanDigestInput {
  id: string; title: string; status: string;
  nodes: readonly {id: string; title: string; accepted?: {evidence: readonly string[]} | undefined; abandoned?: boolean | undefined}[];
}
/** Estimated-token cap of one plan digest line. */
export const PLAN_DIGEST_TOKENS = 200;
/** One header before the round indexes. A verified path can replace an all-accepted checklist, never exceptions. */
export function formatPlanDigest(plan: PlanDigestInput, evidencePath?: string): string {
  const nodes = plan.nodes.filter(node => !node.id.includes('.')).map(node => {
    const state = node.accepted ? 'accepted' : node.abandoned ? 'abandoned' : 'open', evidence = node.accepted?.evidence[0];
    return `${node.id} ${truncateToTokens(field(node.title), 20)} (${state}${evidence ? ': ' + truncateToTokens(field(evidence), 25) : ''})`;
  });
  const header = `Plan ${field(plan.id)} "${truncateToTokens(field(plan.title), 30)}" ${field(plan.status)}`;
  const full = truncateToTokens(header + (nodes.length ? ': ' + nodes.join('; ') : ''), PLAN_DIGEST_TOKENS);
  if (!evidencePath || plan.status !== 'closed' || plan.nodes.some(node => node.abandoned || !node.accepted)) return full;
  const ref = `${header} · ${evidencePath}`;
  return estimateText(ref) < estimateText(full) ? ref : full;
}

/** The bracket marker that opens a runtime-written summary: stopped by user or Director, failed, completed without a synopsis, or a teammate-started activity that was no round of its own. */
export const ROUND_MARKERS = Object.freeze({cancelled: '[interrupted]', failed: '[failed]', completed: '[runtime]', reply: '[reply]'} as const);
const MARKER_PHRASES = Object.freeze({
  cancelled: 'Stopped before finishing.',
  failed: 'Ended with an error.',
  completed: 'The model gave no round summary.',
  reply: 'Answered a teammate.',
} as const);
const COMMAND_TOKENS = 40, MAX_FILES = 6;

/** What the ledger shows a closed stretch of work did: files changed by successful `Edit`/`Write` calls and by foreground `Shell` commands (first-touch order), and every foreground `Shell` run that reported an exit code. Shared by the round summary and the Director's runtime record. */
export function ledgerFacts(messages: readonly ModelMessage[]): {files: string[]; commands: Array<{text: string; exit: string}>} {
  const files: string[] = [];
  const commands: Array<{text: string; exit: string}> = [];
  const results = new Map<string, Extract<ModelMessage, {role: 'tool'}>>();
  for (const message of messages) if (message.role === 'tool') results.set(message.callId, message);
  for (const message of messages) {
    if (message.role !== 'assistant' || message.contextExcluded || message.toolsExcluded) continue;
    for (const call of message.toolCalls ?? []) {
      const name = canonicalToolName(call.name) ?? call.name, result = results.get(call.id);
      if (!result) continue;
      let args: Record<string, unknown>;
      try {args = JSON.parse(call.arguments) as Record<string, unknown>;} catch {continue;}
      if (!args || typeof args !== 'object') continue;
      const fileTool = name === 'Edit' || name === 'Write';
      if (fileTool && (!result.isError || result.fileWritten) && typeof args.file_path === 'string' && !files.includes(args.file_path)) files.push(args.file_path);
      // A foreground command's own changes, as the runtime saw them on disk (`src/tools/ShellTool/workspace-diff.ts`).
      for (const path of result.changedFiles ?? []) if (!files.includes(path)) files.push(path);
      const command = fileTool && result.fileWritten ? args.run : name === 'Shell' && args.run_in_background !== true ? args.command : undefined;
      if (typeof command === 'string') {
        const exit = result.exitCode?.toString();
        if (exit !== undefined) commands.push({text: truncateToTokens(command.replace(/\s+/g, ' '), COMMAND_TOKENS), exit});
      }
    }
  }
  return {files, commands};
}

/** A summary the runtime writes from the round's ledger entries: changed files, the last Shell command with its exit status, and for a completed round the opening of the delivered answer. A completed `reply` is marked `[reply]` instead of `[runtime]`. */
export function runtimeRoundSummary(messages: readonly ModelMessage[], status: RoundStatus | 'unknown', reply = false): string {
  const kind = reply && status === 'completed' ? 'reply' : status;
  const {files, commands} = ledgerFacts(messages);
  const command = commands.at(-1);
  const facts = [
    files.length ? 'Changed ' + files.slice(0, MAX_FILES).join(', ') + (files.length > MAX_FILES ? ` and ${files.length - MAX_FILES} more` : '') + '.' : '',
    command ? `Last command "${command.text}" exit ${command.exit}.` : '',
  ].filter(Boolean);
  // A round that completed without a model summary still delivered an answer: its opening is the closest thing to the model's own conclusion.
  const answer = kind === 'completed' || kind === 'unknown' ? messages.findLast(message => message.role === 'assistant' && !message.contextExcluded && !message.memoryOnly &&
    !message.textToolCall && message.text.trim()) : undefined;
  const opening = answer && parseSynopsis(answer.text).answer.trim();
  if (opening) facts.push('Answer began: ' + opening.replace(/\s+/g, ' '));
  if (kind === 'unknown') return truncateToTokens(ROUND_MARKERS.completed + ' Outcome unknown (no matching round record). ' + facts.join(' '), RUNTIME_SUMMARY_TOKENS);
  return truncateToTokens(ROUND_MARKERS[kind] + ' ' + (facts.length ? facts.join(' ') : MARKER_PHRASES[kind]), RUNTIME_SUMMARY_TOKENS);
}

/** Keep a short closing qualification intact. An arbitrary suffix could omit a negation. */
function synopsisExcerpt(raw: string): string {
  const text = raw.trim();
  if (estimateText(text) <= ROUND_SUMMARY_TOKENS) return text;
  // Search only the tail that can fit in half the budget (at most four UTF-16 units per token).
  const last = text.slice(-2 * ROUND_SUMMARY_TOKENS);
  for (const match of last.matchAll(/[。！？]+[」』”]?|[.!?]+[”"]?(?=\s)|\n/g)) {
    const boundary = text.length - last.length + match.index + match[0].length;
    if (boundary === text.length) break;
    const tail = ' […] ' + text.slice(boundary).trim();
    const room = ROUND_SUMMARY_TOKENS - estimateText(tail);
    if (room >= ROUND_SUMMARY_TOKENS / 2) {
      return truncateToTokens(text.slice(0, boundary), room).replace(/…$/, '').trimEnd() + tail;
    }
  }
  return truncateToTokens(text, ROUND_SUMMARY_TOKENS);
}

/** The round memory a `<synopsis>` ending this reply carries, capped; a missing title takes `fallbackTitle`, then `Round`. */
export function synopsisRoundMemory(text: string, fallbackTitle = ''): RoundMemory | undefined {
  const {synopsis} = parseSynopsis(text);
  if (!synopsis) return undefined;
  const title = synopsis.title.trim() || fallbackTitle.trim() || 'Round';
  return {title: truncateToTokens(title, ROUND_TITLE_TOKENS), summary: synopsisExcerpt(synopsis.summary), source: 'model'};
}

/** Assistant text without a synopsis ending it: the block repeats the round, so no later request carries it. A reply left with nothing is dropped. */
export function withoutSynopses(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.flatMap(message => {
    if (message.role !== 'assistant' || !message.text.includes('<')) return [message];
    const {answer} = parseSynopsis(message.text);
    if (answer === message.text) return [message];
    return answer.trim() || message.toolCalls?.length ? [{...message, text: answer}] : [];
  });
}

/** A synopsis-only follow-up has no visible text. Keep any calls and their signatures paired with their results. */
export function withoutMemoryOnlyText(messages: readonly ModelMessage[]): ModelMessage[] {
  const result: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.memoryOnly) result.push(message);
    else if (message.toolCalls?.length) {
      const {memoryOnly, ...body} = message;
      result.push({...body, text: ''});
    }
  }
  return result;
}
