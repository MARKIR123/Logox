// Background Shell jobs at the session level: routes each job's exit (and interactive-stall) notification, and gives the footer pill and the jobs page
// their plain-data view. The jobs themselves live in `src/tools/process.ts`; they outlive the activity that started them.
import {readFile} from 'node:fs/promises';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import type {RuntimeNotice} from '../runtime/provenance.js';
import {listBackgroundJobs, onBackgroundJobEvent, onBackgroundJobWake, onBackgroundJobsChanged, releaseBackgroundJobs, stopBackgroundJob, type BackgroundJob, type BackgroundJobEvent, type BackgroundJobWake} from '../tools/process.js';
import {jobEndedNotice, jobStalledNotice, lastLines, wakeSummaryLine, type JobNoticeFacts} from '../tools/ShellJobTool/prompt.js';

export type ShellJobState = 'running' | 'exited' | 'failed' | 'stopped';
export interface ShellJobView {
  readonly id: string;
  readonly sessionId: string | undefined;
  readonly ownerId: string | undefined;
  /** Display name of the actor that started it. */
  readonly actor: string;
  readonly command: string;
  readonly startedAt: number;
  readonly endedAt: number | undefined;
  readonly state: ShellJobState;
  readonly exitCode: number | null | undefined;
  /** The last few lines of its output. */
  readonly tail: string;
  readonly logPath: string | undefined;
  readonly autoBackgrounded: boolean;
}
const VIEW_TAIL_LINES = 6;

/** The one row a Shell notice draws: `Shell · job-1 exited 0` (built from the job's facts; the full text is the notice). */
const shellLabel = (job: BackgroundJob, what: string) => `Shell · ${job.id} ${what}`;
const endedPhrase = (job: BackgroundJob) => job.stopped ? 'stopped' : job.exitCode === 0 ? 'exited 0' : job.exitCode === null || job.exitCode === undefined ? 'ended' : `failed (exit ${job.exitCode})`;

export interface ShellJobDeps {
  readonly sessionId: string;
  /** The name an actor id is shown under. */
  nameOf(ownerId: string): string;
  /** Puts text into the activity's running task (false when that task cannot receive it any more). */
  deliverToTask(ownerId: string, activityId: string, text: string, summary: string, notice?: RuntimeNotice): Promise<boolean>;
  /** Delivers a runtime notice to the Director, waking it when idle. */
  notifyDirector(text: string, source: string, notice?: RuntimeNotice): Promise<void>;
  /** Keeps a wake event in a companion's inbox without waking it: it reads the event when it next works. */
  storeFor?(ownerId: string, text: string, source: string, notice?: RuntimeNotice): Promise<void>;
  /** True once the session is closing: nothing is delivered. */
  closed(): boolean;
}

export interface ShellJobs {
  list(): readonly ShellJobView[];
  /** Notified when a job starts, ends or is forgotten. */
  subscribe(listener: () => void): () => void;
  /** Stops a running job on purpose (no exit notification); false when it is not running. */
  stop(id: string): boolean;
  /** The whole logged output of a job (what its log file holds). */
  log(id: string): Promise<string | undefined>;
  /** Number of jobs still running. */
  running(): number;
  /** Number of exit or stall notices still on their way to an actor or the Director (a headless run does not settle before they are queued). */
  undelivered(): number;
  /** A completed headless run leaves its file-backed jobs running. */
  release(): void;
  /** Stops listening and stops nothing: the session's jobs are killed by the ensemble's close. */
  dispose(): void;
}

function view(job: BackgroundJob, nameOf: (ownerId: string) => string): ShellJobView {
  const state: ShellJobState = job.exitCode === undefined && !job.stopped ? 'running'
    : job.stopped ? 'stopped' : job.exitCode === 0 ? 'exited' : 'failed';
  return {id: job.id, sessionId: job.sessionId, ownerId: job.ownerId, actor: job.ownerId ? nameOf(job.ownerId) : 'unknown', command: job.command, startedAt: job.startedAt,
    endedAt: job.endedAt, state, exitCode: job.exitCode, tail: lastLines(job.tail, VIEW_TAIL_LINES, 1200), logPath: job.logPath, autoBackgrounded: job.autoBackgrounded};
}

/** Routes the notifications of the session's jobs: into the starting actor's task while it is open, else to the Director (never to a companion by itself). */
export function createShellJobs(deps: ShellJobDeps): ShellJobs {
  const factsOf = (job: BackgroundJob, audience: JobNoticeFacts['audience']): JobNoticeFacts => ({id: job.id, command: job.command,
    starter: job.ownerId ? deps.nameOf(job.ownerId) + (job.ownerId === DIRECTOR_ID ? '' : ` (${job.ownerId})`) : 'unknown', runMs: (job.endedAt ?? Date.now()) - job.startedAt,
    exitCode: job.exitCode, tail: lastLines(job.tail), logPath: job.logPath, audience, ...(job.watch ? {watch: wakeSummaryLine(job.watch.summary())} : {})});
  const shellNotice = (job: BackgroundJob, state: string): RuntimeNotice => ({kind: 'shell', label: shellLabel(job, state),
    jobId: job.id, ...(job.callId ? {launchId: job.callId} : {})});
  let inflight = 0;
  const route = async (event: BackgroundJobEvent): Promise<void> => {
    const {job} = event;
    if (deps.closed()) return;
    const text = (audience: JobNoticeFacts['audience']) => (event.kind === 'exit' ? jobEndedNotice : jobStalledNotice)(factsOf(job, audience));
    const summary = event.kind === 'exit' ? `Background job ${job.id} ended` : `Background job ${job.id} may be waiting for input`;
    const notice = shellNotice(job, event.kind === 'exit' ? endedPhrase(job) : 'may be waiting for input');
    try {
      if (job.ownerId && job.activityId && await deps.deliverToTask(job.ownerId, job.activityId, text('owner'), summary, notice)) return;
      if (deps.closed()) return;
      await deps.notifyDirector(text('director'), job.ownerId ?? DIRECTOR_ID, notice);
    } catch {}
  };
  // A wake event interrupts: into the owner's open task (its next step, or the end of a wait), else to the idle Director (it wakes) or into an idle companion's inbox (it does not).
  const routeWake = async ({job, text}: BackgroundJobWake): Promise<void> => {
    if (deps.closed()) return;
    const notice = shellNotice(job, 'wake match');
    try {
      if (job.ownerId && job.activityId && await deps.deliverToTask(job.ownerId, job.activityId, text, `Background job ${job.id} wake match`, notice)) return;
      if (deps.closed()) return;
      if (!job.ownerId || isDirector(job.ownerId)) await deps.notifyDirector(text, job.ownerId ?? DIRECTOR_ID, notice);
      else await deps.storeFor?.(job.ownerId, text, job.ownerId, notice);
    } catch {}
  };
  const stopExits = onBackgroundJobEvent(deps.sessionId, event => {inflight++; void route(event).finally(() => {inflight--;});});
  const stopWakes = onBackgroundJobWake(deps.sessionId, wake => {inflight++; void routeWake(wake).finally(() => {inflight--;});});
  const stopListening = () => {stopExits(); stopWakes();};
  return {
    list: () => listBackgroundJobs(deps.sessionId).map(job => view(job, deps.nameOf)),
    subscribe: listener => onBackgroundJobsChanged(listener),
    stop: id => {
      const job = listBackgroundJobs(deps.sessionId).find(item => item.id === id);
      if (!job || job.exitCode !== undefined || job.stopped) return false;
      stopBackgroundJob(id, deps.sessionId);
      return true;
    },
    log: async id => {
      const job = listBackgroundJobs(deps.sessionId).find(item => item.id === id);
      if (!job) return undefined;
      if (job.logPath) try {return await readFile(job.logPath, 'utf8');} catch {}
      return job.tail;
    },
    running: () => listBackgroundJobs(deps.sessionId).filter(job => job.exitCode === undefined && !job.stopped).length,
    undelivered: () => inflight,
    release: () => releaseBackgroundJobs(deps.sessionId),
    dispose: stopListening,
  };
}
