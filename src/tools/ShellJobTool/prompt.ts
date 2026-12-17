import type {BackgroundJob, JobWaitResult} from '../process.js';

export const SHELL_JOB_TOOL_NAME = 'ShellJob';
export const SHELL_JOB_SERVICE_ADVICE = 'Servers and services keep running. Read once with ShellJob and omit wait to confirm startup. Wait only for jobs that finish.';

export const SHELL_JOB_DESCRIPTION =
  'Read, wait for, or stop a background Shell job. Omit wait to read status and up to 32 KB of new output. Set stop: true to kill the process tree and read its remaining output. ' +
  SHELL_JOB_SERVICE_ADVICE + ' Do independent work first. Never poll or sleep to wait.';

export const SHELL_JOB_WAIT_DESCRIPTION = 'Wait for a finite job to end or stall, or until a message arrives for you. Use "unlimited" for no time limit, true for 10 minutes, or a duration like "90s" (maximum 60 minutes). A time limit returns the last 20 lines. Omit wait for servers and services. Cannot be used with stop: true.';
export const SHELL_JOB_WAIT_INVALID = 'Omit wait to read status and output. To wait for a finite job, use true, "unlimited", or a positive duration such as "90s" or "10m".';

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
  /** The job-end line about its wake watch (`ShellJobTool/prompt.ts:wakeSummaryLine()`), when it had one. */
  readonly watch?: string | undefined;
}

const logLine = (logPath: string | undefined): string => logPath ? `Full output: ${logPath} (read it with Read).` : 'No log file was written.';
const exitState = (code: number | null | undefined): string => code == null ? 'stopped (killed)' : `exited with code ${code}`;
const stallAdvice = (id: string): string => `A background job cannot answer a prompt. Stop it with ShellJob({id: "${id}", stop: true}) and run it again with piped input or a non-interactive flag. If it is only slow and no prompt is pending, leave it running.`;

/** The job-end line about a wake watch (undefined for a job without one). */
export function wakeSummaryLine(summary: {readonly matches: number; readonly events: number; readonly state: string} | undefined): string | undefined {
  if (!summary) return undefined;
  const state = summary.state === 'exhausted' ? ' The watch was exhausted.' : summary.state === 'broad' ? ' The watch turned off: the pattern was too broad.' : '';
  return `Wake watch: ${summary.matches} matching ${summary.matches === 1 ? 'line' : 'lines'}, ${summary.events} ${summary.events === 1 ? 'event' : 'events'} pushed.${state}`;
}

export function shellJobWaitText(job: BackgroundJob, reason: JobWaitResult): string {
  const state = reason === 'exit' ? exitState(job.exitCode) : reason === 'stall' ? 'is probably waiting for input' : `is still running (${reason})`;
  const runTime = jobDuration((job.endedAt ?? Date.now()) - job.startedAt);
  const tail = lastLines(job.tail, reason === 'exit' ? 40 : 20);
  return [
    `Background job ${job.id} ${state}.`,
    `Run time: ${runTime}`,
    logLine(job.logPath),
    ...(reason === 'incoming message' ? [] : ['Last output:', tail || '(no output)']),
    ...(job.watch && reason === 'exit' ? [wakeSummaryLine(job.watch.summary())!] : []),
    ...(reason === 'stall' ? [stallAdvice(job.id)] : []),
  ].join('\n');
}
const closing = (facts: Pick<JobNoticeFacts, 'audience'>, ended: boolean): string => facts.audience === 'owner'
  ? ended ? 'Continue your task with this result.' : 'Act on this before using the job further.'
  : `The task that started it has ended. ${ended ? 'Decide who analyses the result, or whether it needs no action.' : 'Decide what to do with the job.'}`;

/** Keep the routing instruction for the model, not the timeline. Never edit the log itself. */
export function jobNoticeBody(text: string): string {
  if (!text.startsWith('[Background job ') || text.split('\n', 1)[0]!.includes(': wake match')) return text;
  for (const audience of ['owner', 'director'] as const) for (const ended of [true, false]) {
    const suffix = '\n' + closing({audience}, ended);
    if (text.endsWith(suffix)) return text.slice(0, -suffix.length);
  }
  return text;
}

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
${facts.watch ? facts.watch + '\n' : ''}${closing(facts, true)}`;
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
