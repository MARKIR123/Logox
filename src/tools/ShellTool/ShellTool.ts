import {defineTool} from '../metadata.js';
import {diagnoseShell} from './diagnostic.js';
import {accessSync, constants} from 'node:fs';
import {z} from 'zod';
import {jobFact} from '../facts.js';
import type {ToolResult} from '../types.js';
import {ProcessStoppedError, ProcessTimeoutError, autoBackgroundJob, runProcess, startBackgroundProcess, type JobMetadata, type StopSource} from '../process.js';
import {wakeProblem} from './wake.js';
import {SHELL_DESCRIPTION, SHELL_CUT_SHORT_LINE, SHELL_SLEEP_REFUSED, SHELL_STOPPED_BY_USER, autoBackgroundedText, backgroundStartedText, shellStoppedByDirector} from './prompt.js';

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;
/** Foreground sleeps longer than this (seconds) are refused so models end their reply or use ShellJob wait instead of polling. */
export const FOREGROUND_SLEEP_LIMIT_SECONDS = 2;
export const shellSchema = z.strictObject({
  command: z.string().min(1).describe('Command to execute'),
  description: z.string().optional().describe('Active-voice summary of what the command achieves (5–10 words); shown to the user when the command needs approval'),
  timeout: z.number().min(0.001).max(MAX_TIMEOUT_SECONDS).optional()
    .describe('Foreground timeout in seconds (default 120, maximum 600). Ignored with run_in_background.'),
  run_in_background: z.boolean().optional().describe('Start detached and return a ShellJob id'),
  wake: z.string().optional().describe('Background only: regex for rare lines that must interrupt you'),
});

export type ShellArgs = z.infer<typeof shellSchema>;

/** Bash where installed (models write bash: `<<<`, `&>`, `<(…)`, `[[ ]]`, `set -o pipefail`), else POSIX sh. Probed once per process. */
let probedShell: string | undefined;
export function unixShell(): string {
  return probedShell ??= ['/bin/bash', '/usr/bin/bash'].find(path => {try {accessSync(path, constants.X_OK); return true;} catch {return false;}}) ?? '/bin/sh';
}

/** The result of a command stopped while the workspace audit ran, before it started: worded like any stopped command, with no output. */
export function stoppedBeforeStart(by: StopSource, reason: string): ToolResult {
  if (by === 'system') return {text: reason, isError: true};
  return {facts: {command: {state: 'stopped', by}}, text: (by === 'user' ? SHELL_STOPPED_BY_USER : shellStoppedByDirector(reason)) + '\n\n' + SHELL_CUT_SHORT_LINE + '\n', isError: true};
}

/**
 * Duration in seconds when a Shell command begins with a sleep (`sleep`, `Start-Sleep`, or Windows `timeout /t`),
 * including chained forms (`Start-Sleep -Seconds 30; ...`, `sleep 10 && ...`). Returns undefined for non-sleep commands
 * (including Unix `timeout 30 cmd` without `/t`).
 */
export function leadingSleepSeconds(command: string): number | undefined {
  const firstSegment = command.split(/(?:&&|\|\||[;|\r\n])/)[0] ?? '';
  const trimmed = firstSegment.trim().replace(/^&\s*/, '');
  const match = /^['"]?(?:(?:\/(?:usr\/)?bin\/)?(sleep)|(start-sleep)|(timeout(?:\.exe)?))['"]?(?![\w-])(?:\s+(.*))?$/i.exec(trimmed);
  if (!match) return undefined;
  const [, unixSleep, psSleep, winTimeout, restRaw = ''] = match;
  const rest = restRaw.trim();
  if (winTimeout) {
    const tMatch = /(?:^|\s)\/t\s+(\d+(?:\.\d+)?)(?=\s|$)/i.exec(rest);
    return tMatch ? Number(tMatch[1]) : undefined;
  }
  if (psSleep || (unixSleep && /^-(?:s(?:ec(?:onds?)?)?|m(?:s|illi(?:seconds?)?)?)\b/i.test(rest))) {
    const msMatch = /-(?:m(?:s|illi(?:seconds?)?)?)(?:\s+|:)(\d+(?:\.\d+)?)/i.exec(rest);
    if (msMatch) return Number(msMatch[1]) / 1000;
    const secMatch = /-(?:s(?:ec(?:onds?)?)?)(?:\s+|:)(\d+(?:\.\d+)?)/i.exec(rest);
    if (secMatch) return Number(secMatch[1]);
    const bare = /^(\d+(?:\.\d+)?)(?:\s|$)/.exec(rest);
    return bare ? Number(bare[1]) : undefined;
  }
  if (unixSleep) {
    let total = 0, matched = false;
    for (const token of rest.split(/\s+/).filter(Boolean)) {
      const m = /^(\d+(?:\.\d+)?)([smhd])?$/i.exec(token);
      if (!m) break;
      const n = Number(m[1]);
      const unit = (m[2] ?? 's').toLowerCase();
      total += unit === 'd' ? n * 86400 : unit === 'h' ? n * 3600 : unit === 'm' ? n * 60 : n;
      matched = true;
    }
    return matched ? total : undefined;
  }
  return undefined;
}

/** A command that begins with a sleep (`sleep`, `Start-Sleep`, `timeout /t`) is never moved to the background. */
export const isSleep = (command: string): boolean =>
  leadingSleepSeconds(command) !== undefined || /^\s*(?:&\s*)?['"]?(?:(?:\/(?:usr\/)?bin\/)?sleep|start-sleep)(?![\w-])/i.test(command);

/** Refuses foreground commands that begin with a sleep longer than `FOREGROUND_SLEEP_LIMIT_SECONDS`; background jobs and short sleeps pass through. */
export function refusedForegroundSleep(args: Pick<ShellArgs, 'command' | 'run_in_background'>): ToolResult | undefined {
  if (args.run_in_background) return undefined;
  const seconds = leadingSleepSeconds(args.command);
  if (seconds !== undefined && seconds > FOREGROUND_SLEEP_LIMIT_SECONDS) {
    return {text: SHELL_SLEEP_REFUSED, isError: true, disposition: 'skipped', facts: {command: {state: 'skipped', sleepRefused: true}}};
  }
  return undefined;
}

/** Settle a timeout inside the workspace audit so already-written files are still measured. */
export function shellTimeoutResult(error: unknown): ToolResult {
  if (!(error instanceof ProcessTimeoutError)) throw error;
  const {stdout, stderr} = error;
  return {text: error.message + (stdout ? '\n' + stdout : '') + (stderr ? '\nStderr:\n' + stderr : ''),
    isError: true, disposition: 'timeout', facts: {command: {state: 'timeout', timeoutMs: error.timeoutMs, outputStart: error.message.length + (stdout ? 1 : 0)}}, scriptData: {stdout, stderr}};
}

export async function executeShell(
  args: ShellArgs,
  cwd: string,
  signal: AbortSignal = new AbortController().signal,
  metadata?: JobMetadata,
  /** Milliseconds a foreground command may run before it moves to the background in place; 0 never. */
  autoBackgroundMs = 0,
): Promise<ToolResult> {
  const refused = refusedForegroundSleep(args);
  if (refused) return refused;
  const wake = args.wake?.trim();
  const wakeRefused = wake ? wakeProblem(wake, args.run_in_background) : undefined;
  if (wakeRefused) return {text: wakeRefused, isError: true};
  const command = args.command;

  const timeoutMs = Math.round((args.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000);
  const executable = process.platform === 'win32' ? 'powershell.exe' : unixShell();
  const shellArgs = process.platform === 'win32' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];

  if (args.run_in_background) {
    signal.throwIfAborted();
    const job = await startBackgroundProcess(executable, shellArgs, cwd, wake ? {...metadata, wake} : metadata);
    const initial = job.unread;
    job.unread = ''; job.dropped = false;
    return {text: backgroundStartedText(job, initial), facts: {command: jobFact(job)}, isError: job.exitCode !== undefined && job.exitCode !== 0};
  }

  let result;
  try {result = await runProcess(
    executable,
    shellArgs,
    cwd,
    signal,
    timeoutMs,
    64_000,
    undefined,
    undefined,
    metadata,
    autoBackgroundMs > 0 && !isSleep(command) ? autoBackgroundJob(command, metadata, autoBackgroundMs) : undefined,
  );} catch (error) {
    // A deliberate stop keeps the partial output; every other failure keeps its own text.
    if (!(error instanceof ProcessStoppedError) || error.by === 'system') throw error;
    const opening = error.by === 'user' ? SHELL_STOPPED_BY_USER : shellStoppedByDirector(error.reason);
    const stderr = error.stderr ? '\nStderr:\n' + error.stderr : '';
    const header = opening + '\n\n' + SHELL_CUT_SHORT_LINE + '\n';
    return {text: header + error.stdout + stderr, isError: true, facts: {command: {state: 'stopped', by: error.by, outputStart: header.length}}};
  }

  if (result.background) return {facts: {command: jobFact(result.background)}, text: autoBackgroundedText(result.background, Math.round(autoBackgroundMs / 1000), result.stdout + (result.stderr ? '\nStderr:\n' + result.stderr : '')), isError: false, backgroundStarted: true};
  const header = 'Exit code: ' + result.code + '\n';
  return {
    facts: {command: {state: 'exited', exitCode: result.code, outputStart: header.length}},
    text: header + result.stdout + (result.stderr ? '\nStderr:\n' + result.stderr : ''),
    scriptData: {exitCode: result.code, stdout: result.stdout, stderr: result.stderr},
    isError: result.code !== 0,
  };
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Shell', category: 'core', roles: 'all', terminalVisibility: 'card', description: 'Execute shell commands with timeout and permission controls'};
export const tool = defineTool({metadata, schema: shellSchema, description: SHELL_DESCRIPTION, diagnose: diagnoseShell});
