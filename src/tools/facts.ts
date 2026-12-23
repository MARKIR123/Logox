import {z} from 'zod';
import type {BackgroundJob} from './process.js';
import {fileChangeSchema} from './WriteTool/record.js';
import type {ToolResult} from './types.js';

/** Small immutable observations, not a copy of stdout or the model's reply. */
const commandSchema = z.strictObject({
  state: z.enum(['exited', 'running', 'stopping', 'stopped', 'timeout', 'skipped', 'denied', 'error']),
  exitCode: z.number().int().optional(), jobId: z.string().optional(), by: z.enum(['user', 'director']).optional(),
  timeoutMs: z.number().int().nonnegative().optional(), outputStart: z.number().int().nonnegative().optional(),
  indexed: z.literal(true).optional(), stalled: z.literal(true).optional(), sleepRefused: z.literal(true).optional(),
});
export type CommandFact = z.infer<typeof commandSchema>;
const count = z.number().int().nonnegative();
export const readFactSchema = z.discriminatedUnion('kind', [
  z.strictObject({kind: z.literal('text'), offset: count.positive(), lines: count.max(2000),
    nextOffset: count.positive().optional(), reused: z.literal(true).optional()}),
  z.strictObject({kind: z.literal('image'), bytes: count, mimeType: z.string().max(64), width: count.optional(), height: count.optional()}),
]);
export type ReadFact = z.infer<typeof readFactSchema>;

/** Observed records only. A stopped search cannot tell us how many results remain. */
const searchFactSchema = z.strictObject({
  mode: z.enum(['glob', 'files_with_matches', 'count', 'content']), files: count, matches: count,
  context: count, clipped: count, limited: z.boolean(), limit: count.positive(),
  /** Stored inline content uses file headings; live cards and saved indexes do not. */
  grouped: z.literal(true).optional(),
});
export type SearchFact = z.infer<typeof searchFactSchema>;
export const outboundSchema = z.strictObject({
  service: z.string().min(1).max(80), to: z.string().min(1).max(1024),
  message: z.string().min(1).max(64000), summary: z.string().max(512).optional(),
});
export type Outbound = z.infer<typeof outboundSchema>;
export const toolFactsSchema = z.strictObject({
  /** Display intent, never proof of delivery. Only the handler can return a receipt. */
  outbound: outboundSchema.optional(),
  pluginReceipt: z.strictObject({source: z.string().max(64), receipt: z.string().max(16384)}).optional(),
  read: readFactSchema.optional(), search: searchFactSchema.optional(), indexed: z.literal(true).optional(),
  file: fileChangeSchema.optional(), command: commandSchema.optional(),
  /** A direct, read-only answer returned with the ask, without an actor turn or a pending wait. */
  consultation: z.strictObject({answer: z.string(), model: z.string()}).optional(),
  /** ShellJob observation: the originating Shell call, not this query. */
  launchId: z.string().optional(),
  /** Start of a follow-up command's receipt, relative to the original result. */
  commandStart: z.number().int().nonnegative().optional(),
});
export type ToolFacts = z.infer<typeof toolFactsSchema>;

/** An index replaces the original output, so command offsets no longer apply. */
export function indexedFacts(facts?: ToolFacts): ToolFacts | undefined {
  if (facts?.command) return {...facts, command: {...facts.command, indexed: true}};
  if (facts?.read || facts?.search) return {...facts, indexed: true};
  return facts;
}

export function commandText(result: string, facts?: ToolFacts): string {
  return facts?.command?.indexed ? result : result.slice(facts?.commandStart ?? 0);
}

export function jobFact(job: BackgroundJob): CommandFact {
  const jobId = job.id;
  if (job.stopped) return {jobId, state: job.exitCode === undefined ? 'stopping' : 'stopped'};
  if (job.exitCode === undefined) return {jobId, state: 'running', ...(job.stalled ? {stalled: true} : {})};
  return job.exitCode === null ? {jobId, state: 'stopped'} : {jobId, state: 'exited', exitCode: job.exitCode};
}

/** A denied or interrupted follow-up is not a failed file write. */
export function withCommand(file: ToolResult, shell: ToolResult): ToolResult {
  const prefix = file.text + '\n';
  const command = shell.facts?.command ?? {state: shell.disposition ?? 'error'};
  // Even if Steer prevented the command, the file operation itself ran.
  const {unexecuted: _commandNotRun, ...outcome} = shell;
  return {...outcome, ...(file.workspaceWrite ? {workspaceWrite: true} : {}), fileWritten: true,
    facts: {...file.facts, command, commandStart: prefix.length}, text: prefix + shell.text};
}

/** Even the shortest offload pointer must say what has already happened. */
export function effectSummary(result: ToolResult): string {
  const command = result.facts?.command;
  const effects = result.fileWritten ? ['File saved.'] : [];
  if (command) {
    const outcome = command.exitCode !== undefined ? 'exit ' + command.exitCode : command.state;
    effects.push((command.jobId ? 'Job ' + command.jobId : 'Command') + ': ' + outcome + '.');
  }
  if (result.changedFiles?.length) effects.push('Workspace changes: ' + result.changedFiles.length + '.');
  return effects.length ? '\n' + effects.join(' ') : '';
}

/** Context and round summaries need the effects, not diff details. Never provider input. */
export function ledgerEffects(result: ToolResult) {
  const command = result.facts?.command;
  return {...(result.fileWritten ? {fileWritten: true as const} : {}),
    ...(command?.state === 'exited' && command.exitCode !== undefined && !command.jobId ? {exitCode: command.exitCode} : {})};
}
