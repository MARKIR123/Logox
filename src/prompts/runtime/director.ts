/** Opens the one record stored after a context fold or a restart: who held which task and in what status when it was written. */
export const ENSEMBLE_RECORD_HEADER = '[Ensemble record, written after your context was folded or the session restarted: who held which task and in what status then, not task acceptance. Use ListActors for the current state and ReadActor to see what an actor actually did.]';
/** Opens the block that ends a Director assignment when teammates work on the same task. */
export const TEAMMATES_HEADER = '[Teammates on this task right now; ones dispatched later are not announced]';
export const TEAMMATES_FOOTER = 'Use ListActors for the current state.';
/** Opens every ledger entry that wakes or reaches the Director from coordination, so it is never read as the human speaking. */
export const DIRECTOR_AUTOMATED_EVENT = "[Automated event, not a message from the human. It confirms and approves nothing on the human's behalf.]";
export function automatedEvent(text: string): string {return DIRECTOR_AUTOMATED_EVENT + '\n' + text;}
export const DIRECTOR_COORDINATION_WAKE = 'Process the coordination events below for Director-owned work. Human instructions take precedence. Decide from the delivered evidence and keep effects that already happened; receiving a report is not accepting it.';
export const DIRECTOR_RESULTS_READY = 'Actor results are available (one or more reports, each in its own event below and followed by the runtime record of what that actor changed and ran). Read each account against its record, check what the two leave doubtful, and continue the original task.';
/** One line of the early-wake event while reports are held back: who has reported, who is still working, and whether the rest waits for the human. */
export function reportProgress(reported: readonly string[], running: readonly string[], total: number, waitsForHuman: boolean): string {
  return 'Reported ' + reported.length + '/' + total + (running.length ? '; still running: ' + running.join(', ') : '') +
    (waitsForHuman ? '; held until the human speaks again' : '');
}
export const DIRECTOR_FAILURE = 'An Actor task ended abnormally. Inspect what it left before choosing an option. Denied permissions stay denied.';

/** The event records what happened, not an enduring assessment of an actor or its login. */
export function historicalFailure(category: string, time: number, now: number, resetAt?: number): string {
  const minutes = Math.floor(Math.max(0, now - time) / 60000);
  const age = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : minutes ? `${minutes}m` : '<1m';
  const reset = resetAt ? ` Reported reset ${new Date(resetAt).toISOString()} ${resetAt > now ? 'is still ahead; do not retry early' : 'has passed, not proof of recovery'}.` : '';
  return `Historical failure (${category}, ${age} ago); current availability unknown.${reset}`;
}
export const CHECK_PROVIDER_SETUP = 'Check the prior configuration or sign-in problem before resuming; elapsed time alone does not fix it.';
export const NO_RECOVERY_TARGET = 'No confirmed unfinished assignment here. Check current work before acting; do not duplicate it.';
export const RESUME_ORIGINAL = 'If the current instructions continue this work, inspect effects and resume the original assignments below before taking over. Keep completed work and denials. No probes, automatic account changes or retry loops.';
/** One verb of the recovery menu and the exact call (or instruction) that performs it. */
export interface RecoveryOption {readonly verb: string; readonly call: string}
export const RECOVERY_OPTIONS_HEADER = 'Options:';
/** Ends a failure or suspect notice: only the verbs valid right now, each with its arguments (`src/actors/recovery-options.ts`). */
export function recoveryOptionsBlock(options: readonly RecoveryOption[]): string {
  return options.length ? RECOVERY_OPTIONS_HEADER + '\n' + options.map(option => '- ' + option.verb + ': ' + option.call).join('\n') : '';
}
export const DIRECTOR_RECOVERY_EXHAUSTED = 'The same failure has exhausted its recovery budget. Briefly report the cause, preserved work and the decision needed from the human. Do not run tools or dispatch more work for this exhausted recovery.';
export const DIRECTOR_EXECUTION_REVIEW = 'The actor delivered nothing and automatic recovery gave up. Inspect the recorded work, then narrow the remaining step or change its owner; continue the original activity rather than dispatching the goal again.';
export const DIRECTOR_STREAM_REVIEW = 'The actor output was cut off repeatedly and recovery gave up. Its complete text and tool results are valid; tool batches that were cut off did not run. Continue with smaller steps instead of the same long output.';
export const DIRECTOR_USER_STOP = 'The human stopped this Actor task. Do not automatically retry, reassign or take over.';
export const DIRECTOR_PAUSED_BATCHES = 'Earlier dependent tasks are still paused. Decide based on the new user instructions first; to resume, use Actor({resumeBatch: "<batch id>"}) to restore the existing queue instead of dispatching again. Batches: ';
/** Appended to a restored batch that waits for work a restart interrupted. */
export const DIRECTOR_RESTART_BLOCKERS = ' (waits for work a restart interrupted; resume that first with resumeTask, or its dependents are cancelled when the batch resumes: ';
export function pausedBatchesHint(batches: ReadonlyArray<{id: string; interrupted: readonly string[]}>): string {
  return DIRECTOR_PAUSED_BATCHES + batches.map(batch => batch.id + (batch.interrupted.length ? DIRECTOR_RESTART_BLOCKERS + batch.interrupted.join(', ') + ')' : '')).join(', ');
}
export function directorPausedTasks(tasks: readonly {ownerId: string; activityId: string; batchId?: string | undefined; title: string; taskTitle?: string | undefined}[]): string {
  const batches = [...new Set(tasks.flatMap(task => task.batchId ? [task.batchId] : []))];
  return [
    'Dependent work remains paused. Resume failed or restart-interrupted prerequisites before resuming a batch. If one task can already proceed with the available inputs, resume that task with instructions.',
    ...batches.map(batch => `Resume batch: Actor(${JSON.stringify({resumeBatch: batch})})`),
    ...tasks.map(task => {
      const resume = {tasks: [{ownerId: task.ownerId, resumeTask: task.activityId, prompt: 'Continue using the available inputs. Report any missing input.'}]};
      const cancel = {actor: task.ownerId, scope: 'activity', activity_id: task.activityId, reason: 'This work no longer needs to run.'};
      return `- ${task.ownerId} · ${task.taskTitle ?? task.title} (${task.activityId})\n  Resume: Actor(${JSON.stringify(resume)})\n  Cancel: CancelActor(${JSON.stringify(cancel)})`;
    }),
  ].join('\n');
}
/** Replaces `DIRECTOR_RECOVERY_EXHAUSTED` in a deferred failure once the human has written again. */
export const DIRECTOR_RECOVERY_LIFTED = 'This failure had exhausted its automatic recovery budget; the human has written since, so the budget is reset and the human message takes precedence. Follow it, and resume or reassign work only as it directs.';

/** Labels of the runtime record appended to a report or failure for Director-dispatched work; the runtime writes it from the ledger, never the actor. */
export const RUNTIME_RECORD_LABELS = Object.freeze({
  header: (actor: string) => `[Runtime record of this activity: recorded by the runtime, not written by ${actor}]`,
  changed: 'Changed: ',
  none: 'none',
  outside: 'Outside owns: ',
  commands: 'Commands: ',
  closedBy: 'Round closed by: ',
  acceptance: 'Acceptance, as you wrote it:',
});

/** The prosoche's runtime notice to the Director when a companion has worked long and looks stuck (`src/actors/prosoche.ts`). It never stops anything. */
export function prosocheNotice(facts: {name: string; worked: string; title: string; activityId: string; calls: number; files: string; signals: string; recent: string; next: string; options?: string}): string {
  return `[Prosoche] ${facts.name} has worked ${facts.worked} on "${facts.title}" (activity ${facts.activityId}). Since the last check: ${facts.calls} calls, ${facts.files}, ${facts.signals}. ` +
    `Recent calls: ${facts.recent}. Without action the next check is in ${facts.next}.` + (facts.options ? '\n' + facts.options : '');
}

/** The prosoche's notice when a checkpoint finds reports of the same root held back by a still-working companion; `state` is `progressing with N files changed` or `possibly stuck: <signals>`. The held reports are released with it. */
export function stragglerNotice(facts: {name: string; worked: string; title: string; activityId: string; state: string; options?: string}): string {
  return `[Prosoche] Straggler check: ${facts.name} has worked ${facts.worked} on "${facts.title}" (activity ${facts.activityId}), ${facts.state}. ` +
    `The reports already in are attached; ReadActor shows what ${facts.name} did.` + (facts.options ? '\n' + facts.options : '');
}
