export const ACTOR_TOOL_NAME = 'Actor';

export const ACTOR_DESCRIPTION =
  'Dispatch work to persistent ensemble companions (Techne, Kalon, Aletheia or custom actors). Each task has a short `title` and a `prompt` written for a capable colleague who has not seen your conversation: the goal and why it matters, what is already known or ruled out, the names, IDs and formats others rely on, and what is out of scope. `owns` lists the paths the task may change, and two tasks that may run at the same time cannot own the same path; `acceptance` lists the checks that define done, and comes back to you beside the report. When a task needs another task\'s output, give that task an `id` and set `after` to it (or to the activity id of an earlier task): the runtime starts it only when that work has ended and hands it the report. Tasks without `after` run in parallel. One actor may have several tasks in a call, as waves of one pipeline, e.g. Kalon draws (`id` "assets") while Techne writes the engine (`id` "engine"), Techne assembles `after` both, then Kalon and Aletheia review `after` the assembly; you are woken once, when all of it has ended. ' +
  '`resumeTask` continues a failed or restart-interrupted activity, or requeues a paused assignment with additional instructions. `resumeBatch` requeues the paused tasks in a batch from this session. Resume dependents only if their available inputs are enough.';


/** What the Director needs to know while dispatched work runs; the tool result is the one place that says it. */
const WAITING_CONTRACT = 'They work in the background, and their reports wake you automatically once all of this work has ended, or earlier with an urgent message. Until then you know nothing about their results: do not report, assume or predict them, and do not re-check their files or progress. Do your own independent work, or tell the user in one line what is running and end your reply.';

/** One dispatched task of a receipt. */
export interface DispatchedTask {activityId: string; ownerId: string; title: string; owns: readonly string[]; after: readonly string[]; id?: string | undefined}

/** The receipt of a dispatch: one line per task (activity id, owner, title, `owns`, `after`), the brief-check line when a check ran or was skipped, then the waiting contract and advisory notes. */
export function dispatchedResult(tasks: readonly DispatchedTask[], batchId: string, notes: readonly string[] = [], briefLine?: string): string {
  const targets = [...new Set(tasks.map(task => task.ownerId))].join(', ');
  const lines = tasks.map(task => `- ${task.activityId} ${task.ownerId}${task.id ? ' (' + task.id + ')' : ''}: ${task.title}` +
    (task.owns.length ? ` | owns: ${task.owns.join(', ')}` : '') + (task.after.length ? ` | after: ${task.after.join(', ')}` : ''));
  return `Dispatched to ${targets} (Batch ${batchId}):\n${lines.join('\n')}\n${briefLine ? briefLine + '\n' : ''}${WAITING_CONTRACT}` + notes.map(note => '\n' + note).join('');
}

/** Advisory line of a Director dispatch of two or more tasks while no plan is active; it never blocks. */
export const NO_PLAN_NOTE = 'No plan yet: for work in several parts, create one with Plan and link each task with node.';

/** One line of the receipt for a task whose companion is still working on an earlier task: it starts when that one ends. */
export const queuedBehindNote = (task: DispatchedTask, ownerName: string, runningTitle: string, runningId: string): string =>
  `Queued: ${task.title} (${task.activityId}) waits behind ${ownerName}'s running task "${runningTitle.replace(/\s+/g, ' ').trim().slice(0, 80)}" (${runningId}); it starts when that ends.`;

/** System prompt of the brief check: a read-only worker on the code model that reads the briefs before any companion starts. */
export const BRIEF_CHECK_SYSTEM_PROMPT = `You check dispatch briefs before work starts in LOGOX. Each companion who receives a brief has not seen the conversation that produced it: the brief, the files it names and the repository are all they will have. Your job is to find what would make a companion build the wrong thing or stop to ask.

The project file listing and named-path statuses in the input are authoritative — do not re-list the project or search to confirm files already shown as missing or an empty directory. Open a file only to settle a specific question about its contents, and never read or search outside the project root. You have a tight turn limit, so verify only what matters and call Finish promptly.

Read every brief. Then report through Finish:
- status "done" when every brief can be acted on as written; summary: one sentence per task saying what that companion will do.
- status "blocked" when something would lead to wrong or wasted work; question: a numbered list, one item per problem, each naming the task and the exact gap: an undefined name or format, two briefs that contradict each other, a file or interface two tasks both expect the other to provide, acceptance that cannot be checked, or a goal stated only by reference to the conversation ("as discussed", "the bug above"). When a task names a plan node, the node's title, owner and acceptance are listed under it: a brief that contradicts them (another goal, another owner, acceptance the brief does not cover) is a gap too.

Do not judge the plan's strategy or suggest improvements. Report only gaps that would cause wrong or wasted work.`;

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
export const briefCheckFailed = (reason: string): string => `Brief check: failed (${reason}); dispatched without it.`;
export const briefCheckBlocked = (gaps: string): string =>
  `Brief check found gaps; nothing was dispatched. Fix the briefs and call Actor again, or add "briefCheck": "skip" to dispatch them as they are.\n${gaps}`;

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
export const DEPENDENCY_REPORTS_HEADER = 'Reports from the work this task was waiting for:';
export const RESUMED_AFTER_STOP = 'The Director resumed this task after a prerequisite ended without completing. Check its partial work and report any missing input you still need.';
export function resumePausedPrompt(brief: string, request: string): string {
  return `${brief}\n\n[Director instructions for resuming this paused task]\n${request}`;
}
