import {accessSync, constants} from 'node:fs';
import {z} from 'zod';
import type {ToolResult} from '../types.js';
import {ProcessStoppedError, autoBackgroundJob, runProcess, startBackgroundProcess, type JobMetadata, type StopSource} from '../process.js';
import {SHELL_CUT_SHORT_LINE, SHELL_STOPPED_BY_USER, autoBackgroundedText, backgroundStartedText, shellStoppedByDirector} from './prompt.js';

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;
export const shellSchema = z.strictObject({
  command: z.string().min(1).describe('Command to execute'),
  description: z.string().optional().describe('Active-voice summary (5–10 words)'),
  timeout: z.number().min(0.001).max(MAX_TIMEOUT_SECONDS).optional()
    .describe('Foreground timeout in seconds (default 120, maximum 600). Ignored with run_in_background.'),
  run_in_background: z.boolean().optional().describe('Start detached and return a ShellJob id'),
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
  return {text: (by === 'user' ? SHELL_STOPPED_BY_USER : shellStoppedByDirector(reason)) + '\n\n' + SHELL_CUT_SHORT_LINE + '\n', isError: true};
}

/** A command that only waits (`sleep`, `Start-Sleep`) is never moved to the background: it obeys its timeout. */
export const isSleep = (command: string): boolean => /^\s*(?:&\s*)?['"]?(?:sleep|start-sleep)(?![\w-])/i.test(command);

export async function executeShell(
  args: ShellArgs,
  cwd: string,
  signal: AbortSignal = new AbortController().signal,
  metadata?: JobMetadata,
  /** Milliseconds a foreground command may run before it moves to the background in place; 0 never. */
  autoBackgroundMs = 0,
): Promise<ToolResult> {
  const command = args.command;

  const timeoutMs = Math.round((args.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000);
  const executable = process.platform === 'win32' ? 'powershell.exe' : unixShell();
  const shellArgs = process.platform === 'win32' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];

  if (args.run_in_background) {
    signal.throwIfAborted();
    const job = await startBackgroundProcess(executable, shellArgs, cwd, metadata);
    const initial = job.unread;
    job.unread = ''; job.dropped = false;
    return {text: backgroundStartedText(job, initial), isError: job.exitCode !== undefined && job.exitCode !== 0};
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
    return {text: opening + '\n\n' + SHELL_CUT_SHORT_LINE + '\n' + error.stdout + stderr, isError: true};
  }

  if (result.background) return {text: autoBackgroundedText(result.background, Math.round(autoBackgroundMs / 1000), result.stdout + (result.stderr ? '\nStderr:\n' + result.stderr : '')), isError: false, backgroundStarted: true};
  return {
    text: 'Exit code: ' + result.code + '\n' + result.stdout + (result.stderr ? '\nStderr:\n' + result.stderr : ''),
    isError: result.code !== 0,
  };
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Shell', category: 'core', roles: 'all', terminalVisibility: 'card', description: 'Execute shell commands with timeout and permission controls'};
