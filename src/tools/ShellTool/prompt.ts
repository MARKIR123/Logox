import {SHELL_JOB_SERVICE_ADVICE} from '../ShellJobTool/prompt.js';

export const SHELL_TOOL_NAME = 'Shell';
export const WRITE_EDIT_RUN_DESCRIPTION = 'Run a command immediately after a successful file change using Shell rules (foreground with a 120 s auto-background threshold by default), for example to run the script you just wrote or edited.';
export const WRITE_EDIT_RUN_RESULT = '\n\nShell result:\n';

export const SHELL_DESCRIPTION =
  'Run in the workspace using PowerShell on Windows or bash on Unix (sh if bash is missing). PowerShell has no Bash heredocs. Write multiline or templated scripts to the scratchpad and run the file. Avoid `Select-Object -First` and `head` for truncation. They can kill the producer and turn success into a nonzero exit. Long output is already capped and offloaded. Chain dependent steps so failure stops the rest (`a && b` in sh, `a; if ($?) { b }` in PowerShell 5.1). Use a bare semicolon only if failure does not matter. Always give `description`: a plain-language purpose the user reads when the command needs approval. Returns stdout, stderr and the exit code. Nonzero, timeout and cancellation are errors. Start long runs or services with run_in_background: true. Foreground commands auto-background after 120 seconds by default, except sleep commands. Background jobs return an id, PID and initial output, survive the task, have no timeout and skip file auditing. ' +
  SHELL_JOB_SERVICE_ADVICE +
  ' wake (background only, a regex) pushes only matching output lines, at most 3 events per job: for a rare actionable line (crash, error, port in use), never progress, metrics or training logs; the job end already notifies you and its output file is always readable. Broad patterns are refused or turned off.';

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
export function backgroundStartedText(job: {id: string; pid: number; exitCode: number | null | undefined; logPath?: string | undefined; watch?: {readonly pattern: string} | undefined}, initial: string): string {
  const state = job.exitCode === undefined ? 'running in the background' : `already exited with code ${job.exitCode}`;
  return `Background job ${job.id} (pid ${job.pid}) ${state}.
You will be notified when it ends unless a wait receives the result. ${BACKGROUND_WAIT_ADVICE}${job.logPath ? `
Full output is written to ${job.logPath}.` : ''}${job.watch ? `
${wakeWatchingLine(job.watch.pattern)}` : ''}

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

/** Refusals of a `wake` value (the fix is in each text). */
export const WAKE_NOT_BACKGROUND = 'wake refused: it only applies to a background job. Add run_in_background: true, or drop wake and read the result when the command ends.';
export const WAKE_REFUSED_LONG = 'wake refused: the pattern is longer than 200 characters. Use a short regex naming the one line that must interrupt you.';
export const WAKE_REFUSED_COMPILE = 'wake refused: the pattern is not a valid JavaScript regular expression (no flags). Fix its syntax, for example "Traceback|EADDRINUSE".';
export const WAKE_REFUSED_EMPTY = 'wake refused: the pattern matches an empty line. Require literal text, for example "Traceback|EADDRINUSE".';
export const WAKE_REFUSED_BROAD = 'wake refused: the pattern is too broad and matches ordinary progress lines. Name the rare line that needs action, for example "FATAL|EADDRINUSE|Traceback".';
/** Receipt line of a watched job. */
export const wakeWatchingLine = (pattern: string): string => `Wake watch: only lines matching /${pattern}/ are pushed to you (at most 3 events); all output stays in the file.`;
/** The one event a pattern that matches too much gets before pushing turns off. */
export const WAKE_BROAD_EVENT = (id: string): string => `[Background job ${id}: wake pattern too broad]
More than 20 lines matched within 60 s, so pushing is off for this job. The pattern is too broad: narrow it for the next job. The job keeps running and its output file is unaffected.`;
/** Appended to the third and last event. */
export const WAKE_EXHAUSTED_LINE = 'Wake watch exhausted: this was the last of 3 events. Later matching lines are not pushed; read the output file for them.';
/** One pushed event: the matching lines (identical ones collapsed to `×N`), how many more matched, and where the rest is. */
export function wakeEventText(facts: {id: string; pattern: string; rows: readonly string[]; more: number; logPath: string | undefined; exhausted: boolean}): string {
  const more = facts.more > 0 ? `\n… ${facts.more} more matching ${facts.more === 1 ? 'line' : 'lines'} in ${facts.logPath ?? 'the job output'}` : '';
  return `[Background job ${facts.id}: wake match /${facts.pattern}/]\n${facts.rows.join('\n')}${more}${facts.exhausted ? '\n' + WAKE_EXHAUSTED_LINE : ''}`;
}
/** Files shown in the changed-files line of a Shell result before the rest is counted. */
export const SHELL_CHANGED_SHOWN = 8;
/** Appended to a foreground Shell result when the command changed workspace files (`workspace-diff.ts`). */
export const shellChangedFilesLine = (files: readonly string[]): string =>
  'Files changed: ' + files.slice(0, SHELL_CHANGED_SHOWN).join(', ') + (files.length > SHELL_CHANGED_SHOWN ? ` (+${files.length - SHELL_CHANGED_SHOWN} more)` : '');
