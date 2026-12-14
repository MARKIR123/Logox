import {realpath} from 'node:fs/promises';
import type {ActorContext} from '../../../actors/ensemble.js';
import type {ToolCall} from '../../../runtime/messages.js';
import type {ToolResult} from '../../types.js';
import type {Snapshots} from '../../snapshots.js';
import {isReadOnlyTool} from '../../catalog.js';
import {executeAutomaDispatch} from '../AutomaTool/AutomaTool.js';
import type {AutomaEnvironment} from '../AutomaTool/worker-host.js';
import type {JobGrant} from '../AutomaTool/grant.js';
import {WorkerShelf} from '../AutomaTool/workers.js';
import {BRIEF_CHECK_SYSTEM_PROMPT, BRIEF_CHECK_TURN_CAP_REMINDER} from './prompt.js';
import {BRIEF_CHECK_MAX_TOKENS, BRIEF_CHECK_MAX_TURNS, BRIEF_CHECK_TIMEOUT_MS, inspectBriefCheckWorkspace, renderBriefCheckInput, type BriefCheckInput, type BriefCheckOutcome} from './brief-check.js';

/** The brief check reads and searches only; any other tool is refused by the grant. */
const BRIEF_CHECK_TOOLS = ['Read', 'Glob', 'Grep'] as const;
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'unknown error';

/** What the check needs from `Tools`: the project root, the session's Automa environment, the worker's tool entry and the snapshots. */
export interface BriefCheckDeps {
  readonly cwd: string;
  readonly environment: AutomaEnvironment | undefined;
  execute(call: ToolCall, context: ActorContext): Promise<ToolResult>;
  readonly snapshots: Snapshots;
}

/**
 * The brief check before a larger `Actor` dispatch: one fresh read-only worker (Read, Glob, Grep; any other call is refused by the grant) on the code model
 * that reads the briefs and reports through `Finish`. Its usage is charged to the dispatcher as Automa work. It never throws for a failed run: the outcome says so.
 */
export async function runBriefCheck(deps: BriefCheckDeps, input: BriefCheckInput, context: ActorContext, timeoutMs = BRIEF_CHECK_TIMEOUT_MS): Promise<BriefCheckOutcome> {
  const {environment, cwd, snapshots} = deps;
  if (!environment) return {status: 'failed', reason: 'no model provider is configured'};
  const {sessionId, ownerId, activityId} = context;
  const {startTool: _step, reportSwarm: _swarm, reportBriefCheck, autoReviewed: _autoReviewed, ...principal} = context;
  const grant: JobGrant = {writes: [], exclusive: [], tools: BRIEF_CHECK_TOOLS, confineToRoot: true};
  const shelf = new WorkerShelf();
  const startedAt = Date.now();
  reportBriefCheck?.({startedAt, detail: 'thinking'});
  const checkController = new AbortController();
  let timedOut = false;
  const onParentAbort = () => checkController.abort(context.signal.reason);
  if (context.signal.aborted) onParentAbort();
  else context.signal.addEventListener('abort', onParentAbort, {once: true});
  const timer = timeoutMs > 0 ? setTimeout(() => {timedOut = true; checkController.abort(new Error('timed out'));}, timeoutMs) : undefined;
  timer?.unref?.();
  let verdict: {status: string; summary: string; question?: string | undefined} | undefined;
  try {
    const workspace = input.workspace ?? await inspectBriefCheckWorkspace(cwd, input.tasks);
    context.signal.throwIfAborted();
    checkController.signal.throwIfAborted();
    await executeAutomaDispatch({
      jobs: [{id: 'B1', job: {title: 'Check dispatch briefs', brief: renderBriefCheckInput({...input, workspace}), scope: 'exact'}, grant, system: BRIEF_CHECK_SYSTEM_PROMPT}],
      parallel: 1, swarmName: 'Brief check', signal: checkController.signal, cwd, root: await realpath(cwd), sessionId, principal: ownerId, activityId,
      resolveModel: (preferred, vision) => environment.resolveModel(preferred, vision, 'code', 'low'),
      ...(environment.retries ? {retries: environment.retries()} : {}),
      ...(environment.reasoningSoftCap ? {reasoningSoftCap: environment.reasoningSoftCap} : {}),
      onReasoningRetry: notice => environment.onReasoningRetry?.(context, notice),
      maxTurns: BRIEF_CHECK_MAX_TURNS,
      finalTurnReminder: BRIEF_CHECK_TURN_CAP_REMINDER,
      maxTokens: BRIEF_CHECK_MAX_TOKENS,
      workers: shelf,
      ...(environment.readonlyConcurrency ? {readonlyConcurrency: environment.readonlyConcurrency()} : {}),
      readOnly: call => isReadOnlyTool(call.name),
      executeTool: ({workerId, grant: given}, call) => deps.execute(call, {...principal, signal: checkController.signal, via: {label: 'the brief check', workerId, grant: given}}),
      trackWrites: (workerId, listener) => snapshots.trackWrites(workerId, listener, sessionId),
      journalPath: environment.journalPath?.(sessionId),
      onProgress: swarm => {
        const job = swarm.jobs[0];
        if (!job || (job.state !== 'running' && job.state !== 'queued')) return;
        const detail = job.tool ?? job.calls.at(-1)?.title ?? 'thinking';
        reportBriefCheck?.({startedAt, detail});
      },
      onEnd: end => {verdict = end;},
      ...(environment.priceUsage ? {priceUsage: environment.priceUsage} : {}),
      countRequest: category => environment.countRequest?.(context, category),
      ...(environment.charge ? {charge: (usage, model) => environment.charge!(context, usage, model)} : {}),
    });
  } catch (error) {
    context.signal.throwIfAborted();
    if (timedOut) return {status: 'failed', reason: 'timed out'};
    return {status: 'failed', reason: oneLine(error instanceof Error ? error.message : String(error))};
  } finally {
    if (timer) clearTimeout(timer);
    context.signal.removeEventListener('abort', onParentAbort);
    reportBriefCheck?.(undefined);
    await shelf.closeActivity(sessionId, activityId).catch(() => {});
  }
  context.signal.throwIfAborted();
  if (timedOut) return {status: 'failed', reason: 'timed out'};
  if (verdict?.status === 'done') return {status: 'clear'};
  if (verdict?.status === 'blocked') return {status: 'blocked', gaps: (verdict.question?.trim() || verdict.summary).trim()};
  return {status: 'failed', reason: oneLine(verdict?.summary ?? 'the check ended without a verdict')};
}
