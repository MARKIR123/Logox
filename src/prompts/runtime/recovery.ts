import {isDirector} from '../../runtime/director-id.js';
export type ExecutionRecoveryKind = 'no_delivery' | 'truncated_text' | 'truncated_tools' | 'text_tool_call';

/** Card step note and timeline text for a turn whose tool call came out as plain text. */
export const TEXT_TOOL_CALL_NOTE = 'Tool call came out as text and was not executed.';

export interface FailedToolReport {
  readonly name: string;
  readonly error: string;
}

/** Sent to the asker chosen to break a cycle of actors waiting on each other. */
export const ASK_DEADLOCK_RELEASED = 'You and the teammate you asked are waiting on each other, so your question was closed to break the deadlock. Do not wait for that answer. Answer what you have been asked with type "reply", stating what you assumed, then continue.';
export const ASK_AFTER_RELEASED = 'The teammate you asked can start only after this task ends, so your question was closed. Put the request in your report or handoff, send an inform, or ask the Director.';

export function askRecipientEnded(recipient: string): string {
  return `${recipient} ended its work without replying to your question, so stop waiting for it and continue. Check what they left, or ask Director if you still need the answer.`;
}

/** One reminder while the actor is still working: it may not be able to answer yet. */
export function askOwedWhileWorking(asker: string, label: string): string {
  return `You still owe ${asker} a reply: "${label}". If you cannot answer yet, carry on; send SendMessage type "reply" once you can, and before you finish.`;
}

/** Sent when an actor tries to finish with questions unanswered. */
export function askOwedAtClose(asks: readonly {readonly from: string; readonly label: string}[]): string {
  const list = asks.map(ask => `${ask.from} ("${ask.label}")`).join('; ');
  return `Do not finish yet: you have not answered ${list}. Send SendMessage type "reply" to each with your answer, or with what stopped you from answering, then finish.`;
}

/** Request-only note after a reply whose text held a tool call that the runtime ran as a real call (`src/kernel/text-recovery.ts`). */
export const TEXT_CALL_RECOVERED_NOTE = 'Your last reply wrote a tool call as text; it was run as a real call. Use the structured tool-call format.';
/** Request-only note after a reply that only repeated text the runtime inserted (`src/kernel/echo-guard.ts`). */
export const ECHO_REMINDER = 'Your last reply only repeated text the runtime inserted. Continue the task: call a tool, or give your actual reply.';
/** The error that ends a step after the model repeated runtime text three times in a row. */
export const ECHO_STOP_ERROR = 'The model kept repeating runtime text instead of replying.';

/** Sent once per run when the model returns only thinking or an empty reply, before the runtime counts it as a failure. */
export const EMPTY_REPLY_REMINDER = 'Your previous reply was empty. Continue the task: call a tool or give your answer.';
/** Request-only note when a reply hit the output limit while thinking and produced no text or tool calls. */
export const THINKING_CUTOFF_REMINDER = 'Your previous reply was cut off at the output limit while thinking and delivered no text or tool calls. Do not re-derive the plan or reason everything out in thought; take the smallest concrete step now (for example, write a runnable skeleton or run a script for computation) and emit a tool call or reply immediately.';

/** Request-only note for the single closing follow-up: the reply that closed the round was delivered without a synopsis (`src/context/synopsis.ts`). */
export const SYNOPSIS_FOLLOW_UP = `# Round closure
Your answer is delivered, but it did not end with a synopsis. Reply with only the synopsis block for this round and nothing else: do not repeat the answer or call tools.
<synopsis title="a short title for the round">
what you concluded or changed, the files involved, what you verified, and what remains
</synopsis>`;
/** Result for a call that arrived in the closing follow-up and was therefore not executed. */
export const SYNOPSIS_CLOSING_TOOL_RESULT = 'The round is closing, so this call was not executed.';

/** Request-only note sent once per run after a long streak of read-only results. */
/** Kept for filtering echoes of reminders stored by earlier versions. */
export const AUTOMA_STREAK_NOTE = 'That is several read-only calls in a row. If more are coming and you only need the conclusion, hand the rest to `Automa` so the raw output stays out of your context. If you must understand this material yourself, carry on.';

const AUTOMA_CONTEXT_NOTE = 'Non-mutating tool output has added about {N}k tokens to your context since your last edit. If the remaining tracing, triage or verification only needs conclusions, hand it to Automa with one question and ask for the decisive evidence as path:start-end.';
export function automaContextNote(tokens: number): string {return AUTOMA_CONTEXT_NOTE.replace('{N}', String(Math.round(tokens / 1000)));}

/** Request-only note, once per streak, when the same call returned the same result several times in a row. */
export function repeatedCallNote(tool: string, count: number): string {
  return `You called ${tool} ${count} times in a row with identical arguments and got the same result. Do not repeat it: change the arguments, use another tool, or report what you have.`;
}

export function repeatedCallWarning(tool: string, count: number, args: string): string {
  return `${tool} returned the same result ${count} times in a row with arguments ${args}. These calls are not making progress. Do not call it with these arguments again. Choose a different action or arguments, or finish with what you have.`;
}

export const LOOP_REPORT_NOTE = 'Stop calling tools in your next reply. Report the current problem, what you tried and what you need to proceed.';
export const LOOP_STOP_ERROR = 'Stopped after 12 identical tool calls returned the same result.';
export const REPEATED_FAILURE_NOTE = 'The same tool error has occurred three times. Read the error and check your assumptions about the path, permissions and inputs. Change the arguments or approach before trying again.';

/** A tool call cut off by the output limit is lost whole: it cannot be continued, only redone smaller. */
const TRUNCATED_TOOLS_INSTRUCTION = 'Your reply hit the output token limit while it was writing tool calls, so the cut-off call was lost and the entire batch was not executed. Do not continue it from where it stopped. Redo it in smaller pieces without replaying completed tools: for a large new file, write a short runnable skeleton first and fill it in with several smaller Edit calls.';
/** A reply with no usable tool call that ended at the output limit: a lost call is redone smaller, plain text resumes where it stopped. */
const TRUNCATED_TEXT_INSTRUCTION = 'Your previous reply hit the output token limit and was cut off. A tool call that was still being written was lost and not executed: do not continue it from where it stopped; redo it in smaller pieces (a short runnable skeleton, then several smaller Edit calls). If it was plain text, resume that text where it stopped without replanning or repeating delivered content.';

/** Cross-tool output recovery instructions appended only on retry. */
export function executionRecoveryInstruction(kind: ExecutionRecoveryKind, ownerId: string, adjustment = false): string {
  const next = kind === 'no_delivery'
    ? adjustment && isDirector(ownerId)
      ? 'Pivot the action plan: narrow the current phase or delegate explicit smaller steps to a suitable actor. Deliver concrete artifacts or complete tool calls first.'
      : EMPTY_REPLY_REMINDER + ' Narrow to the minimum deliverable step, avoid drafting full files in thoughts, and immediately call tools to persist artifacts.'
    : kind === 'text_tool_call'
      ? 'Your previous reply wrote a tool call as plain text, so nothing was executed and it was not delivered. Issue it again as a real tool call.'
    : kind === 'truncated_tools'
      ? TRUNCATED_TOOLS_INSTRUCTION
      : TRUNCATED_TEXT_INSTRUCTION;
  return next;
}

// === Thinking guard (staged runaway-thinking recovery) ===

const formatGuardTokens = (tokens: number): string => Math.max(0, Math.round(tokens)).toLocaleString('en-US');
const formatGuardSeconds = (ms: number): string => String(Math.max(0, Math.round(ms / 1000)));

/** Stage 1 (Notice): factual, calm reminder after extended reasoning without interrupting the stream. */
export const THINKING_GUARD_NOTICE_TEMPLATE =
  'You have spent about {TOKENS} tokens ({SECONDS}s) thinking. Keep the next step short and act with a tool call as soon as you have a workable move, or give your answer if you are ready.';

/** Stage 2 (Interrupt): stream was aborted while reasoning; makes a tool call the immediate next move. */
export const THINKING_GUARD_INTERRUPT_TEMPLATE =
  'Thinking was stopped after about {TOKENS} tokens ({SECONDS}s) with no tool call. Make one tool call now: write your current best attempt, run a check, or measure the uncertain case directly. Do not replay or re-verify the full derivation in thought first.';

/** Stage 3 (Downgrade): last resort; thinking effort is lowered until the model acts or receives new instructions. */
export const THINKING_GUARD_DOWNGRADE_TEMPLATE =
  'Thinking was stopped again after about {TOKENS} tokens ({SECONDS}s) with no tool call. Thinking effort has been lowered from {FROM} to {TO} until a tool batch runs or new input arrives from the user or Director. Make one tool call now: write your current best attempt, run a check, or inspect one target.';

/** Quiet timeline notices for the TUI (reuse existing task_notice styling; no new chrome). */
export const THINKING_GUARD_TIMELINE_NOTICE_TEMPLATE =
  '[Thinking] Extended reasoning (~{TOKENS} tokens, {SECONDS}s). Sent a brief nudge to act.';
export const THINKING_GUARD_TIMELINE_INTERRUPT_TEMPLATE =
  '[Thinking] Interrupted reasoning after ~{TOKENS} tokens ({SECONDS}s) with no tool call. Prompted for a tool call.';
export const THINKING_GUARD_TIMELINE_DOWNGRADE_TEMPLATE =
  '[Thinking] Interrupted reasoning after ~{TOKENS} tokens ({SECONDS}s). Lowered thinking effort from {FROM} to {TO} until a tool batch runs or new input arrives from the user or Director.';
export const THINKING_GUARD_TIMELINE_DOWNGRADE_SKIPPED_TEMPLATE =
  '[Thinking] Interrupted reasoning after ~{TOKENS} tokens ({SECONDS}s) with no tool call. No lower reasoning level is available. Thinking effort is unchanged.';
export const THINKING_GUARD_TIMELINE_EXHAUSTED_TEMPLATE =
  '[Thinking] Reasoning continued past the limit (~{TOKENS} tokens, {SECONDS}s) after recovery.';

export function thinkingGuardNotice(tokens: number, ms: number): string {
  return THINKING_GUARD_NOTICE_TEMPLATE
    .replace('{TOKENS}', formatGuardTokens(tokens))
    .replace('{SECONDS}', formatGuardSeconds(ms));
}

export function thinkingGuardInterrupt(tokens: number, ms: number): string {
  return THINKING_GUARD_INTERRUPT_TEMPLATE
    .replace('{TOKENS}', formatGuardTokens(tokens))
    .replace('{SECONDS}', formatGuardSeconds(ms));
}

export function thinkingGuardDowngrade(tokens: number, ms: number, fromEffort: string, toEffort: string): string {
  return THINKING_GUARD_DOWNGRADE_TEMPLATE
    .replace('{TOKENS}', formatGuardTokens(tokens))
    .replace('{SECONDS}', formatGuardSeconds(ms))
    .replace('{FROM}', fromEffort)
    .replace('{TO}', toEffort);
}

export function thinkingGuardTimelineNote(
  action: 'notice' | 'interrupt' | 'downgrade' | 'downgrade_skipped' | 'exhausted',
  tokens: number,
  ms: number,
  fromEffort?: string,
  toEffort?: string,
): string {
  const template = action === 'notice' ? THINKING_GUARD_TIMELINE_NOTICE_TEMPLATE
    : action === 'interrupt' ? THINKING_GUARD_TIMELINE_INTERRUPT_TEMPLATE
    : action === 'downgrade' ? THINKING_GUARD_TIMELINE_DOWNGRADE_TEMPLATE
    : action === 'downgrade_skipped' ? THINKING_GUARD_TIMELINE_DOWNGRADE_SKIPPED_TEMPLATE
    : THINKING_GUARD_TIMELINE_EXHAUSTED_TEMPLATE;
  return template
    .replace('{TOKENS}', formatGuardTokens(tokens))
    .replace('{SECONDS}', formatGuardSeconds(ms))
    .replace('{FROM}', fromEffort ?? 'current')
    .replace('{TO}', toEffort ?? 'lower');
}
