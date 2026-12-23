import {defineTool} from '../metadata.js';
import {z} from 'zod';
import {jobFact} from '../facts.js';
import type {ToolResult} from '../types.js';
import {findBackgroundJob, stopBackgroundJob, takeBackgroundOutput, waitForBackgroundJob} from '../process.js';
import {SHELL_JOB_DESCRIPTION, SHELL_JOB_WAIT_DESCRIPTION, SHELL_JOB_WAIT_INVALID, shellJobUnknownText, shellJobWaitText} from './prompt.js';

const DEFAULT_WAIT_MS = 10 * 60_000;
const MAX_WAIT_MS = 60 * 60_000;
const durationUnit = {ms: 1, s: 1000, m: 60_000, h: 3_600_000};
function durationMs(text: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i.exec(text);
  if (!match) return 0;
  return Math.min(MAX_WAIT_MS, Math.ceil(Number(match[1]) * durationUnit[match[2]!.toLowerCase() as keyof typeof durationUnit]));
}

export const shellJobSchema = z.strictObject({
  id: z.string().min(1).describe('The job id returned by Shell, such as "job-1"'),
  stop: z.boolean().optional().describe('Kill the job and its child processes, then return the output it still held'),
  wait: z.union([z.literal(true), z.string().trim().refine(value => value === 'unlimited' || durationMs(value) > 0, SHELL_JOB_WAIT_INVALID)])
    .optional().describe(SHELL_JOB_WAIT_DESCRIPTION),
}).refine(args => !args.stop || args.wait === undefined, {path: ['wait'], message: 'Cannot wait and stop in the same call. Omit wait to stop, or omit stop to watch the job finish'});

export type ShellJobArgs = z.infer<typeof shellJobSchema>;

export async function executeShellJob(args: ShellJobArgs, sessionId?: string, context?: {signal: AbortSignal; hasPendingInbox?(): boolean}): Promise<ToolResult> {
  if (args.wait !== undefined) {
    const job = findBackgroundJob(args.id, sessionId);
    if (!job) return {text: shellJobUnknownText(args.id), isError: true};
    const limit = args.wait === 'unlimited' ? undefined : args.wait === true ? DEFAULT_WAIT_MS : durationMs(args.wait);
    const reason = await waitForBackgroundJob(job, limit, context?.signal, context?.hasPendingInbox);
    return {text: shellJobWaitText(job, reason), isError: false, facts: {command: jobFact(job), ...(job.callId ? {launchId: job.callId} : {})}};
  }
  if (args.stop) {
    const job = stopBackgroundJob(args.id, sessionId);
    if (!job) return {text: shellJobUnknownText(args.id), isError: true};
    await waitForBackgroundJob(job, job.stoppingTree ? 10_000 : 150);
  }
  const taken = takeBackgroundOutput(args.id, sessionId);
  if (!taken) return {text: shellJobUnknownText(args.id), isError: true};
  const {job, output, dropped} = taken;
  if (job.stopError) return {text: `Job ${job.id}: ${job.stopError}\n${output}`, isError: true, facts: {command: jobFact(job)}};
  const state = job.exitCode === undefined
    ? job.stopped ? 'stopping' : 'running'
    : job.stopped ? 'stopped' : `exited with code ${job.exitCode}`;
  const seconds = Math.round((Date.now() - job.startedAt) / 1000);
  return {facts: {command: jobFact(job), ...(job.callId ? {launchId: job.callId} : {})}, text: `Job ${job.id} (pid ${job.pid}) ${state}, started ${seconds}s ago.${job.logPath ? '\nFull output: ' + job.logPath : ''}\n${dropped ? '[Older output dropped]\n' : ''}${output || '(no new output)'}`, isError: false};
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'ShellJob', category: 'core', roles: 'all', terminalVisibility: 'card', description: 'Read output of, wait for, or stop a background Shell job'};
export const tool = defineTool({metadata, schema: shellJobSchema, description: SHELL_JOB_DESCRIPTION});
