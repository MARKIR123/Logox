import {SHELL_JOB_SERVICE_ADVICE} from '../ShellJobTool/prompt.js';

export const SHELL_TOOL_NAME = 'Shell';
export const WRITE_EDIT_RUN_DESCRIPTION = 'Run a command immediately after a successful file change using Shell rules (foreground with a 120 s auto-background threshold by default), for example to run the script you just wrote or edited.';
export const WRITE_EDIT_RUN_RESULT = '\n\nShell result:\n';

export const SHELL_DESCRIPTION =
  'Run in the workspace using PowerShell on Windows or bash on Unix (sh if bash is missing). Save multiline or templated scripts in the scratchpad to avoid PowerShell quoting issues with backticks and ${}. Chain dependent steps so failure stops the rest (`a && b` in sh, `a; if ($?) { b }` in PowerShell 5.1). Use a bare semicolon only if failure does not matter. Returns stdout, stderr and the exit code. Nonzero, timeout and cancellation are errors. Start long runs or services with run_in_background: true. Foreground commands auto-background after 120 seconds by default, except sleep commands. Background jobs return an id, PID and initial output, survive the task, have no timeout and skip file auditing. ' +
  SHELL_JOB_SERVICE_ADVICE;

const BACKGROUND_WAIT_ADVICE = SHELL_JOB_SERVICE_ADVICE + ' Do independent work first. Never poll or sleep to wait.';

/** Single-line refusal when a foreground Shell command begins with a sleep longer than the short-script threshold. */
export const SHELL_SLEEP_REFUSED =
  'Sleep refused: do not sleep in Shell to wait — dispatched work, asks and background jobs wake you automatically when they finish, so end your reply; for a running process, use ShellJob wait.';

/** Opening of the result when the user pressed Stop on a running command; the partial output follows it. */
export const SHELL_STOPPED_BY_USER = 'Stopped by user.\nThe user stopped this command while it was running; partial output is below.\nDo not rerun it on your own. Continue with what you have, or ask the user if you need the full run.';

/** Opening of the result when the Director stopped a command; the Director's reason is data. */
export function shellStoppedByDirector(reason: string): string {
  return `Stopped by Director.\nThe Director stopped this command while it was running. Reason given: ${reason}\nPartial output is below. Do not rerun it on your own; continue with what you have, or ask the Director.`;
}

/** Line that replaces the exit code when a run was cut short. */
export const SHELL_CUT_SHORT_LINE = 'Exit code: none (run cut short before it finished)';

/** Result of a command started with `run_in_background`: the id to pass to ShellJob, plus whatever it printed while starting. */
export function backgroundStartedText(job: {id: string; pid: number; exitCode: number | null | undefined; logPath?: string | undefined}, initial: string): string {
  const state = job.exitCode === undefined ? 'running in the background' : `already exited with code ${job.exitCode}`;
  return `Background job ${job.id} (pid ${job.pid}) ${state}.
You will be notified when it ends unless a wait receives the result. ${BACKGROUND_WAIT_ADVICE}${job.logPath ? `
Full output is written to ${job.logPath}.` : ''}

Initial output:
${initial || '(none yet)'}`;
}

/** Result of a foreground command that ran past the auto-background threshold: it keeps running as a job and the caller gets what it printed so far. */
export function autoBackgroundedText(job: {id: string; pid: number; logPath?: string | undefined}, seconds: number, output: string): string {
  return `Still running after ${seconds}s, so it moved to background job ${job.id} (pid ${job.pid}). You will be notified when it ends unless a wait receives the result. ${BACKGROUND_WAIT_ADVICE} The job has no timeout and its file changes are not audited.${job.logPath ? `
Full output is written to ${job.logPath}.` : ''}

Output so far:
${output || '(none yet)'}`;
}

/** Files shown in the changed-files line of a Shell result before the rest is counted. */
export const SHELL_CHANGED_SHOWN = 8;
/** Appended to a foreground Shell result when the command changed workspace files (`workspace-diff.ts`). */
export const shellChangedFilesLine = (files: readonly string[]): string =>
  'Files changed: ' + files.slice(0, SHELL_CHANGED_SHOWN).join(', ') + (files.length > SHELL_CHANGED_SHOWN ? ` (+${files.length - SHELL_CHANGED_SHOWN} more)` : '');
