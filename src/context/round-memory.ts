import {z} from 'zod';
import {parseSynopsis} from './synopsis.js';
import type {ModelMessage} from '../runtime/messages.js';
import type {RoundStatus} from './contracts.js';
import {truncateToTokens} from './budget.js';
import {canonicalToolName} from '../tools/types.js';
import {WRITE_EDIT_RUN_RESULT} from '../tools/ShellTool/prompt.js';
import {stripNarration} from '../runtime/narration.js';

/** Estimated-token caps (`budget.ts:estimateText`) on a round's memory; over-long values are truncated, never rejected. */
export const ROUND_TITLE_TOKENS = 30;
export const ROUND_SUMMARY_TOKENS = 200;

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
/** One line for a whole ended plan segment shown before its round index lines: plan id, title, final status, and each top-level node with its end state and at most its first evidence item. */
export function formatPlanDigest(plan: PlanDigestInput): string {
  const nodes = plan.nodes.filter(node => !node.id.includes('.')).map(node => {
    const state = node.accepted ? 'accepted' : node.abandoned ? 'abandoned' : 'open', evidence = node.accepted?.evidence[0];
    return `${node.id} ${truncateToTokens(field(node.title), 20)} (${state}${evidence ? ': ' + truncateToTokens(field(evidence), 25) : ''})`;
  });
  return truncateToTokens(`Plan ${field(plan.id)} "${truncateToTokens(field(plan.title), 30)}" ${field(plan.status)}${nodes.length ? ': ' + nodes.join('; ') : ''}`, PLAN_DIGEST_TOKENS);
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
      const shellStart = fileTool && typeof args.run === 'string' ? result.text.indexOf(WRITE_EDIT_RUN_RESULT) : -1;
      if (fileTool && (!result.isError || shellStart >= 0) && typeof args.file_path === 'string' && !files.includes(args.file_path)) files.push(args.file_path);
      // A foreground command's own changes, as the runtime saw them on disk (`src/tools/ShellTool/workspace-diff.ts`).
      for (const path of result.changedFiles ?? []) if (!files.includes(path)) files.push(path);
      const command = shellStart >= 0 ? args.run : name === 'Shell' && args.run_in_background !== true ? args.command : undefined;
      if (typeof command === 'string') {
        const output = shellStart >= 0 ? result.text.slice(shellStart + WRITE_EDIT_RUN_RESULT.length) : result.text;
        const exit = /^Exit code:\s*(-?\d+)/i.exec(output)?.[1];
        if (exit !== undefined) commands.push({text: truncateToTokens(command.replace(/\s+/g, ' '), COMMAND_TOKENS), exit});
      }
    }
  }
  return {files, commands};
}

/** A summary the runtime writes from the round's ledger entries: changed files, the last Shell command with its exit status, and for a completed round the opening of the delivered answer. A completed `reply` is marked `[reply]` instead of `[runtime]`. */
export function runtimeRoundSummary(messages: readonly ModelMessage[], status: RoundStatus, reply = false): string {
  const kind = reply && status === 'completed' ? 'reply' : status;
  const {files, commands} = ledgerFacts(messages);
  const command = commands.at(-1);
  const facts = [
    files.length ? 'Changed ' + files.slice(0, MAX_FILES).join(', ') + (files.length > MAX_FILES ? ` and ${files.length - MAX_FILES} more` : '') + '.' : '',
    command ? `Last command "${command.text}" exit ${command.exit}.` : '',
  ].filter(Boolean);
  // A round that completed without a model summary still delivered an answer: its opening is the closest thing to the model's own conclusion.
  const answer = kind === 'completed' ? messages.findLast(message => message.role === 'assistant' && !message.contextExcluded && !message.memoryOnly &&
    !message.textToolCall && stripNarration(message.text).trim()) : undefined;
  if (answer) facts.push('Answer began: ' + stripNarration(answer.text).replace(/\s+/g, ' ').trim());
  return truncateToTokens(ROUND_MARKERS[kind] + ' ' + (facts.length ? facts.join(' ') : MARKER_PHRASES[kind]), ROUND_SUMMARY_TOKENS);
}

/** The round memory a `<synopsis>` ending this reply carries, capped; a missing title takes `fallbackTitle`, then `Round`. */
export function synopsisRoundMemory(text: string, fallbackTitle = ''): RoundMemory | undefined {
  const {synopsis} = parseSynopsis(text);
  if (!synopsis) return undefined;
  const title = synopsis.title.trim() || fallbackTitle.trim() || 'Round';
  return {title: truncateToTokens(title, ROUND_TITLE_TOKENS), summary: truncateToTokens(synopsis.summary, ROUND_SUMMARY_TOKENS), source: 'model'};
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
