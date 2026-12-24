import {spawn, type ChildProcess} from 'node:child_process';
import {stopWindowsTree} from './windows-process.js';
import {projectEnv} from '../project-env.js';
import {withBundledRg} from './GrepTool/rg-path.js';
import {appendFile, mkdir, open, readFile, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {chunkDecoder} from './stream-decoding.js';
import {FileProcessOutput, spawnJob} from './process-output.js';
import {WakeWatch} from './ShellTool/wake.js';

// Console modes are shared across all sessions, even for a stopped or promoted child.
const exitListeners = new Set<() => void>();
export function onShellProcessExit(listener: () => void): () => void {
  exitListeners.add(listener);
  return () => {exitListeners.delete(listener);};
}
function notifyExit(): void {for (const listener of exitListeners) listener();}

export interface ProcessResult {code: number; stdout: string; stderr: string; /** Set when the command ran past `autoBackground.afterMs` and was moved to the background: the process is still running as this job. */ background?: BackgroundJob}

/** Moves a foreground command that is still running after `afterMs` to the background in place (`runProcess()` resolves with `background` set). */
export interface AutoBackground {
  readonly afterMs: number;
  adopt(child: ChildProcess, output: string, files?: FileProcessOutput): BackgroundJob;
}

/** Kill reason recorded when the user presses `■ Stop` on a running command. */
export const USER_STOP_REASON = 'Stopped by user';
const PROCESS_EXIT_DRAIN_MS = 100;
/** Who ended a process on purpose; `system` covers timeouts, steering interrupts and other runtime kills. */
export type StopSource = 'user' | 'director' | 'system';

/** A process ended on purpose (not by itself). Carries what it had printed so the caller can still report it. */
export class ProcessStoppedError extends Error {
  stdout = '';
  stderr = '';
  constructor(readonly reason: string, readonly by: StopSource = 'system') {
    super(reason);
    this.name = 'ProcessStoppedError';
  }
}

export class ProcessTimeoutError extends ProcessStoppedError {
  constructor(readonly timeoutMs: number) {
    super(`Command timed out after ${timeoutMs}ms`);
    this.name = 'ProcessTimeoutError';
  }
}

export interface ActiveToolExecution {
  pid: number;
  activityId?: string | undefined;
  toolId?: string | undefined;
  sessionId?: string | undefined;
  kill(reason?: string, by?: StopSource): void;
}

/** Execution registry key: the session is part of the identity, so equal call ids in two sessions never collide. */
function scopeKey(sessionId: string | undefined, id: string): string {return (sessionId ?? '') + '\0' + id;}
const activeExecutions = new Map<string, ActiveToolExecution>();

export function registerActiveProcess(id: string, execution: ActiveToolExecution): () => void {
  const key = scopeKey(execution.sessionId, id);
  activeExecutions.set(key, execution);
  return () => {
    if (activeExecutions.get(key) === execution) {
      activeExecutions.delete(key);
    }
  };
}

/** Stops one tool call; with a session id it only ever stops that session's call (never a same-named one elsewhere). */
export function killActiveProcess(id: string, reason = 'Terminated by director', by: StopSource = 'system', sessionId?: string): boolean {
  const execution = activeExecutions.get(scopeKey(sessionId, id));
  if (execution) {
    execution.kill(reason, by);
    activeExecutions.delete(scopeKey(sessionId, id));
    return true;
  }
  if (sessionId !== undefined) return [...backgroundJobs.values()].some(job => job.sessionId === sessionId && (job.callId === id || job.id === id) && stopBackgroundJob(job.id, sessionId) !== undefined);
  return [...backgroundJobs.values()].some(job => (job.callId === id || job.id === id) && stopBackgroundJob(job.id, job.sessionId) !== undefined);
}

export function killActivityProcesses(activityId: string, reason = 'Terminated by director', by: StopSource = 'system', sessionId?: string): number {
  let count = 0;
  for (const [key, exec] of [...activeExecutions.entries()]) {
    if (exec.activityId === activityId && (sessionId === undefined || exec.sessionId === sessionId)) {
      exec.kill(reason, by);
      activeExecutions.delete(key);
      count++;
    }
  }
  return count;
}

/**
 * How long a stopped command may take to end before the call returns anyway. `taskkill` needs over a second to find the tree on a busy Windows
 * machine: returning earlier reported a stop while the command's children still ran and wrote files.
 */
const STOP_LIMIT_MS = process.platform === 'win32' ? 6000 : 1500;

export function runProcess(
  command: string,
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs = 60_000,
  maxOutput = 64_000,
  onLine?: (line: string) => boolean,
  extraEnv?: Record<string, string>,
  metadata?: JobMetadata,
  autoBackground?: AutoBackground,
): Promise<ProcessResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const env = withBundledRg(projectEnv(extraEnv));
    const files = !onLine && metadata?.detachedOutput && metadata.logFile && autoBackground && autoBackground.afterMs <= timeoutMs
      ? new FileProcessOutput(metadata.logFile) : undefined;
    const child = spawnJob(command, args, {cwd, env, windowsHide: true, detached: process.platform !== 'win32'}, files);
    child.once('exit', notifyExit);

    let stdout = '', stderr = '', lineBuffer = '', stopped: Error | undefined, limited = false;
    let settled = false;

    const bounded = (old: string, next: string) => {
      const combined = old + next;
      return combined.length > maxOutput
        ? combined.slice(0, maxOutput / 2) + '\n...[output truncated]...\n' + combined.slice(-maxOutput / 2)
        : combined;
    };

    const kill = () => killTree(child);

    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;

    const withOutput = (reason: Error) => {
      drain();
      if (reason instanceof ProcessStoppedError) {reason.stdout = stdout; reason.stderr = stderr;}
      return reason;
    };

    const stop = (reason: Error) => {
      if (stopped) return;
      stopped = reason;
      kill();
      // Ensure we do not hang indefinitely if grandchildren or orphan processes hold stdio pipes open
      if (!settled) {
        forceTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
            try { child.kill('SIGKILL'); } catch {}
            cleanup();
            reject(withOutput(reason));
          }
        }, STOP_LIMIT_MS);
        forceTimer.unref?.();
      }
    };

    let unregister: (() => void) | undefined;
    if (child.pid && metadata) {
      const execId = metadata.toolId || `${metadata.activityId ?? 'proc'}-${child.pid}`;
      unregister = registerActiveProcess(execId, {
        pid: child.pid,
        activityId: metadata.activityId,
        toolId: metadata.toolId,
        sessionId: metadata.sessionId,
        kill: (msg, by) => stop(new ProcessStoppedError(msg || 'Process killed', by)),
      });
    }

    const decodeOut = chunkDecoder(), decodeErr = chunkDecoder();
    const onStdout = (chunk: Buffer | string) => {
      if (limited) return;
      const data = decodeOut(chunk);
      stdout = bounded(stdout, data);
      if (!onLine) return;
      lineBuffer += data;
      if (lineBuffer.length > 4 * 1024 * 1024) {
        stop(new Error('Single line in search output exceeded size limit'));
        return;
      }
      let boundary: number;
      while ((boundary = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, boundary);
        lineBuffer = lineBuffer.slice(boundary + 1);
        try {
          if (!onLine(line)) {
            limited = true;
            kill();
            return;
          }
        } catch (error) {
          stop(error instanceof Error ? error : new Error(String(error)));
          return;
        }
      }
    };
    const onStderr = (chunk: Buffer | string) => {stderr = bounded(stderr, decodeErr(chunk));};
    const receive = (chunk: Buffer, stream: 'stdout' | 'stderr') => (stream === 'stdout' ? onStdout : onStderr)(chunk);
    const drain = () => files?.drain(receive);
    const unfollow = files?.follow(receive);
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);

    const abort = () => stop(new Error('Operation cancelled'));
    // A command that outlives `autoBackground.afterMs` becomes a background job instead of being killed or waited for.
    const promoteAt = autoBackground && autoBackground.afterMs <= timeoutMs ? autoBackground.afterMs : undefined;
    const promote = () => {
      if (!autoBackground || settled || stopped || !child.pid) return;
      settled = true;
      cleanup();
      drain();
      child.stdout?.off('data', onStdout); child.stderr?.off('data', onStderr);
      resolve({code: 0, stdout, stderr, background: autoBackground.adopt(child, stdout + (stderr ? '\n' + stderr : ''), files)});
    };
    const timer = setTimeout(() => {if (promoteAt !== undefined) promote(); else stop(new ProcessTimeoutError(timeoutMs));}, timeoutMs);
    const promoteTimer = promoteAt !== undefined ? setTimeout(promote, promoteAt) : undefined;
    signal.addEventListener('abort', abort, {once: true});

    const cleanup = () => {
      clearTimeout(timer);
      if (promoteTimer) clearTimeout(promoteTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      unfollow?.();
      unregister?.();
      signal.removeEventListener('abort', abort);
    };

    child.once('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (stopped) reject(withOutput(stopped));
      else {drain(); resolve({code: limited ? 0 : code ?? -1, stdout, stderr});}
    };
    child.once('close', finish);
    child.once('exit', code => {
      if (settled || stopped) return;
      // Background descendants can keep inherited pipes open after the shell exits.
      clearTimeout(timer);
      if (promoteTimer) clearTimeout(promoteTimer);
      exitDrainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code);
      }, PROCESS_EXIT_DRAIN_MS);
    });

    if (signal.aborted) abort();
  });
}

/** Trees to end with the next `taskkill`: one run lists every process, so stopping several commands together costs the same as one. */
let doomed: ChildProcess[] = [];
function killDoomed(): void {
  const children = doomed;
  doomed = [];
  const fallback = () => {for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();};
  const killer = spawn('taskkill', [...children.flatMap(child => ['/PID', String(child.pid)]), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
  killer.on('error', fallback);
  killer.once('close', code => {if (code !== 0) fallback();});
}

/** Kills a process and everything it started. */
function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    if (!doomed.length) queueMicrotask(killDoomed);
    doomed.push(child);
  } else {
    try {process.kill(-child.pid, 'SIGKILL');} catch {child.kill('SIGKILL');}
  }
}

/** A command that runs in the background: started with `run_in_background` or moved there when a foreground command ran long. It belongs to its session, not to the activity that started it. */
export interface BackgroundJob {
  readonly id: string;
  readonly pid: number;
  readonly command: string;
  readonly sessionId: string | undefined;
  readonly activityId: string | undefined;
  /** The actor that started the job; the runtime reads it to say who to wake. */
  readonly ownerId: string | undefined;
  readonly callId: string | undefined;
  readonly startedAt: number;
  /** True when a foreground command was moved to the background after running past the threshold. */
  readonly autoBackgrounded: boolean;
  /** Exit code once the process has ended (`null` when it was killed). */
  exitCode: number | null | undefined;
  /** When the process ended. */
  endedAt: number | undefined;
  stopped: boolean;
  stoppingTree?: Promise<boolean>;
  stopError?: string;
  /** Whoever killed it (`ShellJob` stop, the user's Stop, session close) already knows: no exit notification. */
  suppressed: boolean;
  /** The exit event was handled by a waiter, routed to the runtime, or deliberately dropped. */
  notified: boolean;
  /** An interactive stall was detected. It is reported at most once. */
  stalled: boolean;
  /** Output not yet returned to the model, bounded to its most recent bytes. */
  unread: string;
  /** True when older unread output was dropped to stay bounded. */
  dropped: boolean;
  /** The most recent output (bounded), whatever `ShellJob` has already returned: the notification and the jobs page show its last lines. */
  tail: string;
  /** When the output last grew. */
  lastOutputAt: number;
  /** The file holding the job's whole output (its last `LOG_KEEP_BYTES` once it grew past `LOG_MAX_BYTES`). */
  readonly logPath: string | undefined;
  readonly child: ChildProcess;
  /** The wake watch the starting call declared (`Shell` `wake`); undefined for a job without one. */
  watch: WakeWatch | undefined;
  forgetTimer?: NodeJS.Timeout;
  release?(): void;
  refreshOutput?(): void;
  readLog?(): Promise<string | undefined>;
  flushLog?(): Promise<void>;
}

/** What a job tells the runtime: it ended, or it looks stuck at an interactive prompt. */
export interface BackgroundJobEvent {readonly kind: 'exit' | 'stall'; readonly job: BackgroundJob}
export type BackgroundJobListener = (event: BackgroundJobEvent) => void;
/** A wake-watch event: the text goes to the job's owner. */
export interface BackgroundJobWake {readonly job: BackgroundJob; readonly text: string}
export type BackgroundJobWakeListener = (wake: BackgroundJobWake) => void;

export interface JobMetadata {activityId?: string; toolId?: string; sessionId?: string; ownerId?: string; /** Where the job's whole output is written. */ logFile?: string; detachedOutput?: true; /** A validated `wake` regex: only matching output lines are pushed to the owner (`ShellTool/wake.ts`). */ wake?: string}

const BACKGROUND_OUTPUT_LIMIT = 32_000;
const BACKGROUND_TAIL_LIMIT = 16_000;
const BACKGROUND_SETTLE_MS = 1_000;
export const LOG_MAX_BYTES = 8 * 1024 * 1024;
export const LOG_KEEP_BYTES = 5 * 1024 * 1024;
/** Timings the runtime uses; tests shorten them. `forgetMs` is how long a finished job stays listed and readable. */
export const backgroundTuning = {stallMs: 45_000, stallCheckMs: 5_000, forgetMs: 10 * 60_000, closeDrainMs: 10_000};
const backgroundJobs = new Map<string, BackgroundJob>();
const listeners = new Map<string, Set<BackgroundJobListener>>();
const wakeListeners = new Map<string, Set<BackgroundJobWakeListener>>();
const waiters = new Map<BackgroundJob, Set<(kind: BackgroundJobEvent['kind']) => void>>();
const sessionChanges = new Map<string, Set<() => void>>();
const anyChanges = new Set<() => void>();
let backgroundCounter = 0;

function changed(sessionId: string | undefined): void {
  const local = sessionId === undefined ? undefined : sessionChanges.get(sessionId);
  for (const listener of [...local ?? [], ...anyChanges]) try {listener();} catch {}
}
/** Footer and jobs page updates only for the owning session. */
export function onBackgroundJobsChanged(sessionId: string, listener: () => void): () => void {
  const listeners = sessionChanges.get(sessionId) ?? new Set<() => void>();
  sessionChanges.set(sessionId, listeners);
  listeners.add(listener);
  return () => {
    if (listeners.delete(listener) && !listeners.size) sessionChanges.delete(sessionId);
  };
}
/** Process-wide lifecycle tracking for workspace eviction. */
export function onAnyBackgroundJobsChanged(listener: () => void): () => void {
  anyChanges.add(listener);
  return () => {anyChanges.delete(listener);};
}
/** The runtime's receiver for a session's job events; none registered means no delivery (the session is closing or headless). */
export function onBackgroundJobEvent(sessionId: string | undefined, listener: BackgroundJobListener): () => void {
  const key = sessionId ?? '';
  const set = listeners.get(key) ?? new Set<BackgroundJobListener>();
  set.add(listener); listeners.set(key, set);
  return () => {set.delete(listener); if (!set.size) listeners.delete(key);};
}
/** The runtime's receiver for the wake events of a session's jobs; none registered means no delivery. */
export function onBackgroundJobWake(sessionId: string | undefined, listener: BackgroundJobWakeListener): () => void {
  const key = sessionId ?? '';
  const set = wakeListeners.get(key) ?? new Set<BackgroundJobWakeListener>();
  set.add(listener); wakeListeners.set(key, set);
  return () => {set.delete(listener); if (!set.size) wakeListeners.delete(key);};
}
function emitWake(job: BackgroundJob, text: string): void {
  if (job.suppressed || job.stopped) return;
  for (const listener of [...wakeListeners.get(job.sessionId ?? '') ?? []]) try {listener({job, text});} catch {}
}
function emit(kind: BackgroundJobEvent['kind'], job: BackgroundJob): void {
  const claimed = waiters.get(job);
  if (claimed?.size) {
    for (const receive of [...claimed]) receive(kind);
    return;
  }
  if (job.suppressed) return;
  for (const listener of [...listeners.get(job.sessionId ?? '') ?? []]) try {listener({kind, job});} catch {}
}

export function findBackgroundJob(id: string, sessionId?: string): BackgroundJob | undefined {
  if (sessionId !== undefined) return backgroundJobs.get(scopeKey(sessionId, id));
  // Legacy callers without a session still address the job key they were given; a job id is unique case by case.
  return backgroundJobs.get(scopeKey(undefined, id)) ?? [...backgroundJobs.values()].find(job => job.id === id);
}

export type JobWaitResult = BackgroundJobEvent['kind'] | 'incoming message' | 'wait limit';

/** Claim an exit or stall for a live wait, releasing the claim synchronously on every way out. */
export function waitForBackgroundJob(job: BackgroundJob, limitMs?: number, signal?: AbortSignal, hasPendingInbox?: () => boolean): Promise<JobWaitResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (job.exitCode !== undefined) {resolve('exit'); return;}
    if (hasPendingInbox?.()) {resolve('incoming message'); return;}

    const claimed = waiters.get(job) ?? new Set<(kind: BackgroundJobEvent['kind']) => void>();
    const cleanup = () => {
      claimed.delete(settle);
      if (!claimed.size) waiters.delete(job);
      clearTimeout(limit);
      clearInterval(inbox);
      signal?.removeEventListener('abort', abort);
    };
    const settle = (reason: JobWaitResult) => {cleanup(); resolve(reason);};
    const abort = () => {cleanup(); reject(signal?.reason);};
    const limit = limitMs === undefined ? undefined : setTimeout(() => settle('wait limit'), limitMs);
    const inbox = hasPendingInbox && setInterval(() => {
      if (hasPendingInbox()) settle('incoming message');
    }, 250);
    claimed.add(settle);
    waiters.set(job, claimed);
    signal?.addEventListener('abort', abort, {once: true});
  });
}

/** Every job of a session (running and recently finished), oldest first. */
export function listBackgroundJobs(sessionId?: string): readonly BackgroundJob[] {
  return [...backgroundJobs.values()].filter(job => sessionId === undefined || job.sessionId === sessionId).sort((a, b) => a.startedAt - b.startedAt);
}

/** True when the last line of the output looks like a question waiting for the human. */
export function looksInteractive(output: string): boolean {
  const lines = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n|\r/).map(line => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last || last.length > 300) return false;
  return /\((?:y\/n|yes\/no)\)|\[(?:y\/n|yes\/no)\]/i.test(last)
    || /press\s+(?:enter|return|any key)/i.test(last)
    || /\b(?:continue|overwrite|proceed|replace)\s*\?\s*$/i.test(last)
    || /^(?:do you|would you|are you sure|shall i|should i|can i|may i|will you)\b.*\?\s*$/i.test(last);
}

/** One ordered queue per job. A read never sees the gap between truncating and rewriting. */
class JobLog {
  private queue: Promise<void>;
  private chunks: string[] = [];
  private pending = 0;
  private bytes = 0;
  private timer: NodeJS.Timeout | undefined;
  private failed = false;
  constructor(private readonly path: string, private readonly child: ChildProcess) {
    this.queue = mkdir(dirname(path), {recursive: true}).then(() => writeFile(path, '')).catch(() => {this.failed = true;});
  }

  append(data: string) {
    if (this.failed || !data) return;
    this.chunks.push(data);
    this.pending += Buffer.byteLength(data);
    if (this.pending >= 256 * 1024) {
      // Backpressure noisy pipe writers while the disk drains this batch.
      this.child.stdout?.pause();
      this.child.stderr?.pause();
      void this.flush().then(() => {this.child.stdout?.resume(); this.child.stderr?.resume();});
    } else this.timer ??= setTimeout(() => void this.flush(), 100);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending) return this.queue;
    const chunks = this.chunks, size = this.pending;
    this.chunks = [];
    this.pending = 0;
    this.queue = this.queue.then(async () => {
      if (this.failed) return;
      await appendFile(this.path, chunks.join(''));
      this.bytes += size;
      if (this.bytes <= LOG_MAX_BYTES) return;
      const marker = Buffer.from('[earlier output dropped to keep this log bounded]\n');
      const kept = Buffer.allocUnsafe(marker.length + LOG_KEEP_BYTES);
      marker.copy(kept);
      const file = await open(this.path, 'r');
      let offset = 0;
      try {
        while (offset < LOG_KEEP_BYTES) {
          const {bytesRead} = await file.read(kept, marker.length + offset, LOG_KEEP_BYTES - offset, this.bytes - LOG_KEEP_BYTES + offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
      } finally {await file.close();}
      this.bytes = marker.length + offset;
      await writeFile(this.path, kept.subarray(0, this.bytes));
    }).catch(() => {this.failed = true;}); // A lost scratchpad must not interrupt a running command.
    return this.queue;
  }

  read() {
    const result = this.flush().then(() => this.failed ? undefined : readFile(this.path, 'utf8'));
    this.queue = result.then(() => {}, () => {});
    return result;
  }
}

/** Registers a running child as a background job: output collection, the log file, exit and stall detection. */
function adoptBackgroundJob(child: ChildProcess, command: string, metadata: JobMetadata | undefined, initial: string, autoBackgrounded: boolean, files?: FileProcessOutput): BackgroundJob {
  const logPath = metadata?.logFile;
  const now = Date.now();
  const job: BackgroundJob = {id: 'job-' + ++backgroundCounter, pid: child.pid!, command, sessionId: metadata?.sessionId, activityId: metadata?.activityId,
    ownerId: metadata?.ownerId, callId: metadata?.toolId, startedAt: now, autoBackgrounded, exitCode: undefined, endedAt: undefined, stopped: false, suppressed: false,
    notified: false, stalled: false, unread: '', dropped: false, tail: '', lastOutputAt: now, logPath, child, watch: undefined};
  if (metadata?.wake) try {job.watch = new WakeWatch(metadata.wake, {id: job.id, logPath}, text => emitWake(job, text));} catch {}
  const log = logPath ? new JobLog(logPath, child) : undefined;
  if (log) {
    job.flushLog = () => log.flush();
    job.readLog = () => {job.refreshOutput?.(); return log.read();};
  }
  backgroundJobs.set(scopeKey(job.sessionId, job.id), job);
  const collect = (data: string, stream: 'stdout' | 'stderr' = 'stdout') => {
    job.lastOutputAt = Date.now();
    job.watch?.feed(data, stream);
    job.unread += data;
    if (job.unread.length > BACKGROUND_OUTPUT_LIMIT) {job.unread = job.unread.slice(-BACKGROUND_OUTPUT_LIMIT); job.dropped = true;}
    job.tail += data;
    if (job.tail.length > BACKGROUND_TAIL_LIMIT) job.tail = job.tail.slice(-BACKGROUND_TAIL_LIMIT);
    log?.append(data);
  };
  if (initial) collect(initial);
  const decodeOut = chunkDecoder(), decodeErr = chunkDecoder();
  child.stdout?.on('data', (chunk: Buffer | string) => collect(decodeOut(chunk))); child.stderr?.on('data', (chunk: Buffer | string) => collect(decodeErr(chunk), 'stderr'));
  const receive = (chunk: Buffer, stream: 'stdout' | 'stderr') => collect((stream === 'stdout' ? decodeOut : decodeErr)(chunk), stream);
  const unfollow = files?.follow(receive);
  if (files) job.refreshOutput = () => files.drain(receive);
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  let finished = false;
  const finish = async (code: number | null) => {
    if (finished) return;
    finished = true;
    if (stallTimer) clearInterval(stallTimer);
    if (job.stoppingTree) {
      if (!await job.stoppingTree) job.stopError = 'Could not verify descendant cleanup.';
      child.stdout?.destroy(); child.stderr?.destroy();
    }
    unfollow?.(); job.refreshOutput?.();
    job.watch?.end();
    if (log) await log.flush();
    job.exitCode = code; job.endedAt = Date.now();
    job.forgetTimer = setTimeout(() => {if (backgroundJobs.get(scopeKey(job.sessionId, job.id)) === job) {backgroundJobs.delete(scopeKey(job.sessionId, job.id)); changed(job.sessionId);}}, backgroundTuning.forgetMs).unref?.();
    if (!job.notified) {job.notified = true; emit('exit', job);}
    changed(job.sessionId);
  };
  child.once('close', code => finish(code));
  // A grandchild holding the pipes open delays `close`; the process itself has ended.
  child.once('exit', code => {setTimeout(() => finish(code), 1_000).unref?.();});
  stallTimer = setInterval(() => {
    if (finished || job.stalled || job.suppressed || Date.now() - job.lastOutputAt < backgroundTuning.stallMs) return;
    if (!looksInteractive(job.tail)) return;
    job.stalled = true; emit('stall', job);
  }, backgroundTuning.stallCheckMs);
  stallTimer.unref?.();
  if (child.exitCode !== null || child.signalCode !== null) queueMicrotask(() => finish(child.exitCode));
  if (files) job.release = () => {
    job.suppressed = true;
    finished = true;
    if (stallTimer) clearInterval(stallTimer);
    unfollow?.(); job.refreshOutput?.(); void log?.flush(); job.watch?.stop(); child.unref();
  };
  changed(job.sessionId);
  return job;
}

/** The hook `runProcess()` uses to move a long foreground command into the background in place. */
export function autoBackgroundJob(command: string, metadata: JobMetadata | undefined, afterMs: number): AutoBackground {
  return {afterMs, adopt: (child, output, files) => adoptBackgroundJob(child, command, metadata, output, true, files)};
}

export function startBackgroundProcess(
  command: string,
  args: readonly string[],
  cwd: string,
  metadata?: JobMetadata,
  settleMs = BACKGROUND_SETTLE_MS,
): Promise<BackgroundJob> {
  return new Promise((resolve, reject) => {
    const files = metadata?.detachedOutput && metadata.logFile ? new FileProcessOutput(metadata.logFile) : undefined;
    const child = spawnJob(command, args, {cwd, env: withBundledRg(projectEnv()), windowsHide: true, detached: process.platform !== 'win32'}, files);
    child.once('exit', notifyExit);
    let started = false;
    child.once('error', error => {if (!started) reject(error);});
    if (!child.pid) return;
    started = true;
    const job = adoptBackgroundJob(child, args[args.length - 1] ?? command, metadata, '', false, files);
    // Initial output: wait briefly for startup lines or an early exit, then hand control back.
    const timer = setTimeout(() => {job.refreshOutput?.(); resolve(job);}, settleMs);
    timer.unref?.();
    child.once('close', async () => {clearTimeout(timer); await job.flushLog?.(); resolve(job);});
  });
}

/** Returns the output produced since the last read and clears it. */
export function takeBackgroundOutput(id: string, sessionId?: string): {job: BackgroundJob; output: string; dropped: boolean} | undefined {
  const job = findBackgroundJob(id, sessionId);
  if (!job) return undefined;
  job.refreshOutput?.();
  const output = job.unread, dropped = job.dropped;
  job.unread = ''; job.dropped = false;
  return {job, output, dropped};
}

function stopJob(job: BackgroundJob): boolean {
  if (job.exitCode !== undefined || job.stopped) return false;
  job.stopped = true; job.suppressed = true; job.watch?.stop();
  if (process.platform === 'win32') {
    job.stoppingTree = stopWindowsTree(job.child).catch(() => false).then(ok => {
      if (!ok) job.child.kill(); // original handle only; never target a possibly recycled PID
      return ok;
    });
  } else killTree(job.child);
  changed(job.sessionId);
  return true;
}

/** Kills one background job of this session on purpose (a `ShellJob` stop or a Stop of its call): no exit notification, the job stays listed so its remaining output can still be read. */
export function stopBackgroundJob(id: string, sessionId?: string): BackgroundJob | undefined {
  const job = findBackgroundJob(id, sessionId);
  if (!job) return undefined;
  stopJob(job);
  return job;
}

/**
 * Kills running background jobs on purpose, with no exit notification (the user stopped that work, or the session is closing): those of one activity,
 * those of one session, or every job. Finished jobs stay listed for `backgroundTuning.forgetMs`. A job otherwise outlives the activity that started it.
 */
export function killBackgroundJobs(activityId?: string, sessionId?: string): number {
  let count = 0;
  for (const job of [...backgroundJobs.values()]) {
    if (activityId !== undefined && job.activityId !== activityId) continue;
    if (sessionId !== undefined && job.sessionId !== sessionId) continue;
    if (stopJob(job)) count++;
  }
  return count;
}

/** A closed session has no job reader. Keep its entries until the child and log writer finish. */
export async function closeBackgroundJobs(sessionId: string): Promise<void> {
  const jobs = listBackgroundJobs(sessionId);
  const stuck: string[] = [];
  await Promise.all(jobs.map(async job => {
    stopJob(job);
    if (await waitForBackgroundJob(job, backgroundTuning.closeDrainMs) !== 'exit') {
      stuck.push(job.id);
      return;
    }
    if (job.stopError) stuck.push(job.id);
    clearTimeout(job.forgetTimer);
    backgroundJobs.delete(scopeKey(sessionId, job.id));
  }));
  if (jobs.length) changed(sessionId);
  if (stuck.length) throw new Error('Background job did not exit: ' + stuck.join(', '));
}

/** Assigns surviving file-backed jobs to the operating system when a headless run completes. */
export function releaseBackgroundJobs(sessionId: string): void {
  for (const job of listBackgroundJobs(sessionId)) if (job.exitCode === undefined && !job.stopped && job.release) {
    job.release();
    backgroundJobs.delete(scopeKey(sessionId, job.id));
    changed(job.sessionId);
  }
}
