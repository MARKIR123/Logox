import type {BackgroundJob, JobWaitResult} from '../process.js';

export const SHELL_JOB_TOOL_NAME = 'ShellJob';

export const SHELL_JOB_DESCRIPTION =
  'Read, wait for, or stop a background Shell job. A read returns its status and new output (up to 32 KB). Set stop: true to kill the entire process tree and read its remaining output. Jobs keep running after the task that started them ends. Do independent work first, then call ShellJob with wait when your remaining work depends on the job. Use wait: "none" for long jobs like training or large downloads, or a duration to get recent lines if it is still running. Never poll or sleep to wait for a job.';

export const SHELL_JOB_WAIT_DESCRIPTION = 'Wait for the job to end or stall, or until a message arrives for you. Use "none" for no time limit, true for 10 minutes, or a duration like "90s" or "10m" (maximum 60 minutes). A duration limit returns the last 20 lines. Cannot be used with stop: true.';

/** The last non-empty lines of output, bounded per line and in total. */
export function lastLines(output: string, count = 40, maxChars = 6000): string {
  const lines = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n|\r/).map(line => line.trimEnd()).filter(line => line.trim());
  const kept = lines.slice(-count).map(line => line.length > 400 ? line.slice(0, 399) + '…' : line);
  const text = kept.join('\n');
  return text.length > maxChars ? '…' + text.slice(-(maxChars - 1)) : text;
}

export function shellJobUnknownText(id: string): string {
  return `No background job "${id}" is tracked in this session. Copy id from the Shell receipt or use Read on its saved log if the job has ended. Start a new job with run_in_background: true only if the work still needs to run.`;
}

/** Longest command text a job notification quotes. */
const COMMAND_SHOWN = 160;
const shortCommand = (command: string): string => {const line = command.replace(/\s+/g, ' ').trim(); return line.length > COMMAND_SHOWN ? line.slice(0, COMMAND_SHOWN - 1) + '…' : line;};
export function jobDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? seconds + 's' : seconds < 3600 ? Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm';
}

export interface JobNoticeFacts {
  readonly id: string;
  readonly command: string;
  /** Display name of the actor that started the job. */
  readonly starter: string;
  readonly runMs: number;
  /** Exit code, or null when the job was killed. */
  readonly exitCode: number | null | undefined;
  /** The last lines of its output, already bounded. */
  readonly tail: string;
  readonly logPath: string | undefined;
  /** `owner`: the actor that started the job, still in its task. `director`: the task that started it has ended. */
  readonly audience: 'owner' | 'director';
}

const logLine = (logPath: string | undefined): string => logPath ? `Full output: ${logPath} (read it with Read).` : 'No log file was written.';
const exitState = (code: number | null | undefined): string => code == null ? 'stopped (killed)' : `exited with code ${code}`;
const stallAdvice = (id: string): string => `A background job cannot answer a prompt. Stop it with ShellJob({id: "${id}", stop: true}) and run it again with piped input or a non-interactive flag. If it is only slow and no prompt is pending, leave it running.`;

export function shellJobWaitText(job: BackgroundJob, reason: JobWaitResult): string {
  const state = reason === 'exit' ? exitState(job.exitCode) : reason === 'stall' ? 'is probably waiting for input' : `is still running (${reason})`;
  const runTime = jobDuration((job.endedAt ?? Date.now()) - job.startedAt);
  const tail = lastLines(job.tail, reason === 'exit' ? 40 : 20);
  return [
    `Background job ${job.id} ${state}.`,
    `Run time: ${runTime}`,
    logLine(job.logPath),
    ...(reason === 'incoming message' ? [] : ['Last output:', tail || '(no output)']),
    ...(reason === 'stall' ? [stallAdvice(job.id)] : []),
  ].join('\n');
}
const closing = (facts: JobNoticeFacts, ended: boolean): string => facts.audience === 'owner'
  ? ended ? 'Continue your task with this result.' : 'Act on this before using the job further.'
  : `The task that started it has ended. ${ended ? 'Decide who analyses the result, or whether it needs no action.' : 'Decide what to do with the job.'}`;

/** The runtime notice delivered once when a background job ends. */
export function jobEndedNotice(facts: JobNoticeFacts): string {
  const state = facts.exitCode ? `failed with exit code ${facts.exitCode}` : exitState(facts.exitCode);
  return `[Background job ${facts.id} ${state}]
Command: ${shortCommand(facts.command)}
Started by: ${facts.starter}
Run time: ${jobDuration(facts.runMs)}
${logLine(facts.logPath)}
Last output:
${facts.tail || '(no output)'}
${closing(facts, true)}`;
}

/** The runtime notice delivered once when a running job has printed nothing for a while and its last line looks like a question. */
export function jobStalledNotice(facts: JobNoticeFacts): string {
  return `[Background job ${facts.id} is probably waiting for input]
Command: ${shortCommand(facts.command)}
Started by: ${facts.starter}
Run time so far: ${jobDuration(facts.runMs)}
${logLine(facts.logPath)}
Its output has stopped and the last line looks like an interactive prompt:
${facts.tail || '(no output)'}
${stallAdvice(facts.id)}
${closing(facts, false)}`;
}
