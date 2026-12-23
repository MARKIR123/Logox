export const AUTOMA_TOOL_NAME = 'Automa';
export const FINISH_TOOL_NAME = 'Finish';

export const AUTOMA_DESCRIPTION = `Dispatch independent jobs together. Use a worker for a broad search or test run when you only need findings; do small, coupled steps yourself.
Minimal call: {"jobs":[{"brief":"List callers of parseConfig as path:line."}]}

- Give each job a self-contained brief. Share rules and inputs once in \`context\`. Use \`acceptance\` for checks.
- \`writes\` lists disjoint workspace paths or globs for Edit/Write. Scratch files need no grant. Your permissions apply to all calls, including Shell; commands aren't confined by writes.
- Jobs without \`writes\` default to read, others to code. Override with \`route: "code"\` or \`route: "read"\` for model choice only. Use \`vision: true\` for images.
- \`after\` waits for prerequisites, passes their reports and skips on non-done. Ordered jobs may share files.
- \`mode: "background"\` delivers results as they finish. {"wait":["T3"]} won't repeat delivered reports.
- \`fork: true\` copies your context and model; expensive, limited slots.
- Use an id or name for \`continue\` (new brief, same history and grants), \`after\`, \`wait\`, \`results\` or \`release\`. Workers end with your task.

Verify claims. Changed measures workspace edits; changes during Shell may be concurrent. Worker reads don't unlock your edits; request path:line and Read the spans you edit.`;

export const FINISH_DESCRIPTION = `Call once, alone, to end the job. A plain reply also ends it as done.
Give the answer once in summary. Cite decisive path:line or test output in evidence. In notVerified flag material gaps, not routine exclusions. If blocked, ask the one question you need answered.`;

/** A worker turn with neither a tool call nor a reply: a transient reminder, never a failure by itself. */
export const AUTOMA_NO_TOOL_REMINDER = 'Your last turn had no tool call and no reply, so your job is still open. Continue the work, call Finish, or reply with your result. Do not invent a reason for stopping.';
/** The stall rule's verdict: three turns in a row with neither a tool call nor a reply. */
export const AUTOMA_STALLED_SUMMARY = 'The worker stopped without a result.';
/** Finish was refused twice in a row (`src/kernel/worker-run.ts:REFUSED_TERMINAL_LIMIT`); the last refusal goes under Not verified. */
export const AUTOMA_FINISH_REFUSED_SUMMARY = 'The worker ended after its Finish call was refused twice in a row.';
/** Finish arrived together with other calls: those ran, this one is answered with the fix. */
export const AUTOMA_FINISH_ALONE = 'Finish was not accepted: it came in the same batch as other calls, whose results you have not seen yet. Call Finish alone, after reading those results.';
/** The answer to an accepted Finish; the worker sees it again when it is continued. */
export const AUTOMA_FINISH_ACCEPTED = 'Result delivered to your dispatcher.';

/** One line per dispatch: some of its jobs waited for a running slot because the session runs a limited number of workers at once (`[automa] max_running`). */
export const queuedJobsLine = (queued: number, total: number, maxRunning: number): string =>
  `Queued ${queued} of ${total} jobs: the session runs at most ${maxRunning} workers at once.`;

/** The last line of a background dispatch's receipt. */
export const BACKGROUND_RECEIPT_SENTENCE = 'Results arrive as messages while you keep working; you do not need to wait for them.';
/** One receipt line per job of a background dispatch. */
export const backgroundReceiptLine = (id: string, title: string, state: 'running' | 'queued' | 'waiting', after: readonly string[], name?: string): string =>
  `${id}${name ? ` (${name})` : ''} ${title.replace(/\s+/g, ' ').trim()} · ${state === 'waiting' ? 'waiting on ' + after.join(', ') : state}`;
/** `Automa` called with `wait` together with other fields. */
export const WAIT_ALONE = 'Send `wait` alone. Fix: {"wait":["T3"]}, ids of your own background jobs; dispatch more jobs in a separate call.';
/** `wait` named ids that are not background jobs of this task. */
export const waitUnknown = (unknown: readonly string[], known: readonly string[]): string =>
  `Unknown background job${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. ` + (known.length ? `Your background jobs are ${known.join(', ')}.` : 'You have no background jobs right now.') +
  ' Fix: wait only for ids a background receipt listed.';
/** Background mode needs somewhere to deliver results. */
export const BACKGROUND_UNAVAILABLE = 'Background mode is not available here. Fix: omit `mode`, or use `"mode":"wait"`.';
/** The summary line of a delivery of results (shown beside the message header). */
export const backgroundDeliverySummary = (ids: readonly string[]): string => 'Automa results ' + ids.join(', ');

/** The tool result of the dispatching call in every fork's first request; identical for every fork of a dispatch so the prefix is shared. */
export const FORK_RESULT_TEXT = 'Forked. Your part follows.';
/** The result stored for another call of the same assistant message (it stays paired, and is identical for every fork). */
export const FORK_SIBLING_RESULT_TEXT = 'Handled by your original.';
/** The user message that opens a fork, before the job's own fields. */
export const FORK_DIRECTIVE = `You are a fork of yourself, running one part of the work in parallel while your original continues. You know everything your original knew up to this point. Do only the part below; leave everything else to your original.
- You cannot dispatch, fork, message teammates or change the plan; those calls are refused. Work with the files and commands you need for your part.
- End with your result: call Finish once with what you did and the evidence, or reply in plain text. Your original reads only that.`;
/** A fork called an orchestration tool. */
export const FORK_REFUSAL = 'Forks cannot dispatch, fork, message teammates or change the plan. Do your part with your other tools.';
/** `fork: true` outside an actor's own call. */
export const FORK_NOT_HERE = '`fork: true` is only available to an actor, not inside a worker or fork. Fix: do the part yourself, or give a worker a short brief without `fork`.';
/** `fork: true` where no request of the dispatcher is known (no kernel turn behind the call). */
export const FORK_NO_CONTEXT = '`fork: true` needs the request that produced this call, and none is available here. Fix: omit `fork` and give a worker a brief.';
/** A provider that caches no prefix: forks are still allowed. */
export const forksUncachedLine = (provider: string): string => `Forks on ${provider} are not cached; each costs a full read of your context. Prefer workers with a brief.`;
/** One line per dispatch: forks waited for a place because a dispatcher runs a limited number of them at once (`[automa] max_forks_running`). */
export const queuedForksLine = (queued: number, total: number, maxForks: number): string =>
  `Queued ${queued} of ${total} forks: you run at most ${maxForks} forks at once.`;
/** The result's note for a fork whose prefix was mostly not read from cache. */
export const forkCacheNote = (percent: number): string =>
  `this fork's prefix was not served from cache (${percent}%); a fresh worker with a short brief is cheaper.`;
/** The result's note for a fork that ended with a plain reply (the provider did not accept or the model did not emit Finish). */
export const FORK_PLAIN_END_NOTE = 'this fork ended with a plain reply instead of Finish; its last text is the summary.';
/** The fork's tools that are refused at execution: its tool list stays identical to the dispatcher's, so the prefix does not change. */
export const FORK_REFUSED_TOOLS = ['Actor', 'Automa', 'SendMessage', 'Plan', 'CraftActor', 'CancelActor', 'AskUserQuestion', 'ReadActor'] as const;
/** The marker beside a fork's row, owner or kind: `⑂`. */
export const FORK_MARK = '⑂';

export const AUTOMA_ANIMATION_FRAMES = ['◜', '◠', '◝', '◞', '◡', '◟'] as const;

export const AUTOMA_COLOR_TOKEN = 'automa' as const;
