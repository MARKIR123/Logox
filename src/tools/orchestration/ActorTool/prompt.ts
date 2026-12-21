import {isRunnable} from '../../../runtime/activity-status.js';
import type {Activity, InteractionInput} from '../../../runtime/contracts.js';

export const ACTOR_TOOL_NAME = 'Actor';

export const ACTOR_DESCRIPTION =
  'Dispatch work to persistent ensemble companions (Techne, Kalon, Aletheia or custom actors). Each task takes a short `title` and a concise colleague `prompt`. `owns` lists the paths the task may change, and two tasks that may run at the same time cannot own the same path; `acceptance` lists the checks that define done, and comes back to you beside the report. Tasks without `after` run in parallel. For dependencies, `after` accepts a task `id` (this call first, then your latest use in this session, including rework), `#position` in this call or an activity ID from an earlier receipt. The dependent waits for the work to end and gets its report from the author. Reports join your next step; if idle, you wake once when all work ends. ' +
  'Use `resumeTask` for an individual activity and `resumeBatch` for a paused batch. Resume dependents only if their available inputs are enough.';

export const actorResumeCall = (ownerId: string, resumeTask: string): string =>
  `Actor(${JSON.stringify({tasks: [{ownerId, resumeTask, prompt: 'Continue the unfinished work.'}]})})`;
export const actorReadCall = (ownerId: string, activityId: string): string => `ReadActor(${JSON.stringify({ownerId, activityId})})`;
export const actorResumeMissing = (id: string): string => `Activity ${id} is absent from this session's effective history. Use ListActors or ReadActor to find a current activity ID, then put it in tasks[].resumeTask.`;
export const actorResumeMismatch = (id: string, owner: string): string => `Activity ${id} belongs to ${owner}. Use ownerId: ${JSON.stringify(owner)} with resumeTask: ${JSON.stringify(id)}.`;
export const actorResumeState = (id: string, owner: string, status: Activity['status'] | 'no longer present in this session'): string =>
  `Activity ${id} is ${status}. ${status !== 'no longer present in this session' && isRunnable(status) ? 'Wait for its report or use' : 'Use'} ${actorReadCall(owner, id)} to inspect its history.`;
export const actorResumeDuplicate = (id: string): string => `Activity ${id} is already named in this dispatch. Keep one resumeTask entry for this work.`;
export const actorResumeContinuation = (source: string, id: string, owner: string, status: string): string =>
  `Activity ${source} has a ${status} continuation ${id}. ${status === 'completed' ? 'Use' : 'Wait for its report or use'} ${actorReadCall(owner, id)}.`;
export const actorResumeUserStop = (id: string, owner: string, director: boolean, hasStopTime: boolean): string =>
  `Activity ${id} was stopped by ${director ? 'the Director' : 'the user'} and cannot be resumed automatically. ${hasStopTime
    ? `Wait for a later human request to resume, then call ${actorResumeCall(owner, id)}. The user must confirm this task.`
    : `This session has no verified stop time. Use ${actorReadCall(owner, id)} for context. Leave this task stopped.`}`;

export interface ResumeProposal {owner: string; title: string; stoppedId: string; request: string; byDirector: boolean}
export function resumeQuestion(proposal: ResumeProposal): Omit<Extract<InteractionInput, {kind: 'question'}>, 'sessionId' | 'activityId' | 'ownerId'> {
  const {owner, title, stoppedId, request, byDirector} = proposal;
  const label = title.replace(/\s+/g, ' ').trim().slice(0, 120);
  return {kind: 'question', title: 'Resume stopped work', questions: [{
    id: 'resume', header: 'Resume', hideCustomInput: true,
    question: `Resume ${owner} · ${label}?`,
    detail: `Stopped by ${byDirector ? 'the Director' : 'you'} · ${stoppedId}\nProposed next step: ${request.replace(/\s+/g, ' ').trim()}`,
    options: [
      {id: 'keep', label: 'Keep stopped', description: 'Do not dispatch this call.'},
      {id: 'resume', label: 'Resume', description: 'Continue this work once. Existing permissions still apply.'},
    ],
  }]};
}
export const RESUME_DECLINED = 'Resume not confirmed. Nothing in this call was dispatched. Leave the stopped work alone.';
export const actorResumeOtherRoot = (id: string, owner: string): string =>
  `Activity ${id} belongs to another goal and was not handed off to this Director activity. Use ${actorReadCall(owner, id)} for context and ask the user to continue that goal.`;
export const actorResumeBatchState = (id: string, state: string, next: string): string => `Batch ${id} ${state}. ${next}`;
export const actorResumeMixedRoots = 'The requested activities belong to different root goals. Call Actor separately for each root, preserving its resumeTask IDs.';


/** What the Director needs to know while dispatched work runs; the tool result is the one place that says it. */
const WAITING_CONTRACT = 'They work in the background. Reports join your next step. If idle, you wake once when the work ends, or earlier for urgent events. Do not poll or predict missing results. Continue independent work or end your reply.';

/** One dispatched task of a receipt. */
export interface DispatchedTask {activityId: string; ownerId: string; title: string; owns: readonly string[]; after: readonly string[]; id?: string | undefined}

/** The receipt of a dispatch: one line per task (activity id, owner, title, `owns`, `after`), the brief-check line when a check ran or was skipped, then the waiting contract and advisory notes. */
export function dispatchedResult(tasks: readonly DispatchedTask[], batchId: string, notes: readonly string[] = [], briefLine?: string): string {
  const targets = [...new Set(tasks.map(task => task.ownerId))].join(', ');
  const lines = tasks.map(task => `- ${task.activityId} ${task.ownerId}${task.id ? ' (' + task.id + ')' : ''}: ${task.title}` +
    (task.owns.length ? ` | owns: ${task.owns.join(', ')}` : '') + (task.after.length ? ` | after: ${task.after.join(', ')}` : ''));
  return `Dispatched to ${targets} (Batch ${batchId}):\n${lines.join('\n')}\n${briefLine ? briefLine + '\n' : ''}${WAITING_CONTRACT}` + notes.map(note => '\n' + note).join('');
}

/** Receipt line when a Director dispatch hung tasks without `node` on the plan: each became a top-level node of the open plan (created first when none was open). */
export const AUTO_PLAN_NOTE = 'Plan: tasks without node became top-level nodes of the open plan (created if none was open), each linked to its work.';

/** Receipt line when the Director's dispatch on accepted nodes reopened them (rework). */
export const nodesReopenedNote = (ids: readonly string[]) => `Plan: accepted node${ids.length === 1 ? '' : 's'} ${ids.join(', ')} reopened for this work.`;

/** One line of the receipt for a task whose companion is still working on an earlier task: it starts when that one ends. */
export const queuedBehindNote = (task: DispatchedTask, ownerName: string, runningTitle: string, runningId: string): string =>
  `Queued: ${task.title} (${task.activityId}) waits behind ${ownerName}'s running task "${runningTitle.replace(/\s+/g, ' ').trim().slice(0, 80)}" (${runningId}); it starts when that ends.`;

/** System prompt of the brief check: a light read-only sanity check before multi-task batches with dependencies or shared paths. */
export const BRIEF_CHECK_SYSTEM_PROMPT = `You do a light sanity check on dispatch briefs before companions start in LOGOX. Each companion sees the brief, the files it names and the repository, and can talk to teammates and the Director during the work. Default is pass.

The project file listing and named-path statuses in the input are authoritative — do not re-list the project or search to confirm files already shown as missing or an empty directory. Open a file only to verify an obvious discrepancy, and never read or search outside the project root. Call Finish promptly.

Flag ONLY obvious problems that would make a companion do clearly wrong or wasted work:
- directly contradictory instructions (within a brief, between briefs, or against the linked plan node's goal or owner)
- two tasks writing the same file without ordering (\`after\`)
- a referenced input file that does not exist and no earlier task produces
- a missing goal (including one that only points at the unseen conversation, such as "as discussed" or "the bug above") or missing acceptance

Explicitly NOT your job: simulating or rehearsing the work, checking numbers, geometry, coordinates, or naming conventions, judging style or strategy, checking spec completeness, or flagging anything teammates can settle by talking.

Report through Finish:
- status "done" (the default when in doubt): brief summary of the dispatch.
- status "blocked" only for clear problems from the list above; question: a short verdict of a few bullets at most, each naming the task and the exact problem.`;

/** Static reminder injected before the brief check's final allowed turn. */
export const BRIEF_CHECK_TURN_CAP_REMINDER = 'Final turn: you have reached the turn limit. Do not inspect more files; call Finish now with what you have.';
/** Refusal when the brief check tries to read or search outside the project root. */
export const briefCheckOutsideRoot = (path: string): string =>
  `Refused: ${path} is outside the project root. Inspect only files inside the project root.`;
/** Tool result when the user stops a pending Actor call while its brief check is running. */
export const BRIEF_CHECK_STOPPED_TEXT = 'Actor call stopped by user; nothing was dispatched.';

/** Receipt lines and the blocked result of the brief check. */
export const BRIEF_CHECK_CLEAR = 'Brief check: clear.';
export const BRIEF_CHECK_SKIPPED = 'Brief check: skipped.';
export const BRIEF_CHECK_ALREADY_CHECKED = 'Brief check: already checked once; dispatched without re-checking.';
export const briefCheckFailed = (reason: string): string => `Brief check: failed (${reason}); dispatched without it.`;
export const briefCheckBlocked = (gaps: string): string =>
  `Brief check found gaps; nothing was dispatched. Fix only the named points briefly—do not expand the briefs—and call Actor again; the revised dispatch will proceed without another check.\n${gaps}`;

/** Refusal when a dispatch assigns owned paths inside `.logox/` outside the bulletin/memory exemptions. */
export const reservedOwnsRefusal = (entries: readonly {readonly owner: string; readonly path: string}[]): string =>
  'Nothing was dispatched: `.logox/` is reserved for runtime config, hooks, actors, skills, bulletin and memory, not work files.\n' +
  entries.map(({owner, path}) => `- ${owner} cannot own ${path}`).join('\n') +
  '\nPut shared specs, notes, baselines and intermediate artifacts in ordinary project paths (for example `docs/` or `assets/`) or the session scratchpad, then call Actor again.';

/** The deterministic gate before any brief check (never skipped): tasks that may run at the same time claim the same files. Nothing starts. */
export const ownsConflictRefusal = (conflicts: readonly {readonly a: string; readonly b: string; readonly path: string}[]): string =>
  'Nothing was dispatched: tasks that may run at the same time both own the same files.\n' +
  conflicts.map(({a, b, path}) => `- ${a} and ${b} both own ${path}`).join('\n') +
  '\nGive each file one owner, or order the tasks with `after` so one builds on the other, then call Actor again. Editing a file never needs owning it.';

/** Dispatch-time notes: advisory only, appended to the result of a dispatch that already succeeded. */
export const liveOwnsNote = (owner: string, path: string, holder: string, title: string, activityId: string): string =>
  `Note: ${owner} owns ${path}, which ${holder}'s active task "${title.replace(/\s+/g, ' ').trim().slice(0, 80)}" (${activityId}) already owns. Edits are not blocked: order the task with \`after\`, or coordinate with SendMessage.`;
export const missingOwnsNote = (actor: string): string =>
  `Note: ${actor} has no \`owns\`, so teammates are not told which files it is changing.`;
export const missingAcceptanceNote = (actor: string): string =>
  `Note: ${actor} has no \`acceptance\`, so its report comes back without checks to read it against.`;

/** A paused batch was released: its tasks are queued again (a task whose blocker a restart interrupted is cancelled instead). */
export function resumedBatchResult(batchId: string): string {
  return `Resumed batch ${batchId}: its paused tasks are queued again. ${WAITING_CONTRACT.replace(/^They work/, 'They start and work')}`;
}

export function resumedPausedResult(tasks: readonly DispatchedTask[]): string {
  return 'Requeued existing assignments:\n' + tasks.map(task => `- ${task.activityId} ${task.ownerId}: ${task.title}`).join('\n') + '\n' + WAITING_CONTRACT;
}

/** `resumeBatch` named a batch whose resumed tasks have all ended, so nothing was started. */
export function endedBatchResult(batchId: string): string {
  return `Batch ${batchId} has already ended, so nothing was resumed and nothing is running for it.`;
}
export const RESUMED_AFTER_STOP = 'The Director resumed this task after a prerequisite ended without completing. Check its partial work and report any missing input you still need.';
export function resumePausedPrompt(brief: string, request: string): string {
  return `${brief}\n\n[Director instructions for resuming this paused task]\n${request}`;
}
