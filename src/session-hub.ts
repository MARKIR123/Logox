/**
 * Multi-session kernel for terminal and GUI adapters. One hub owns the project services (through `ProjectHost`) and runs any number of
 * sessions side by side; a handle exposes only what the GUI may read, and every action names its session explicitly.
 *
 * The selected tab, selected id and layout belong to the adapter. Opening or closing B never pauses, closes or cancels A,
 * and an action without a valid target fails with a code instead of falling back to another session.
 */
import {isWorking} from './runtime/activity-status.js';
import {randomUUID} from 'node:crypto';
import {DIRECTOR_ID} from './runtime/director-id.js';
import {InputRejected} from './runtime/input-rejected.js';
import type {RuntimeSnapshot} from './runtime/contracts.js';
import type {InteractionResponse} from './runtime/contracts.js';
import type {SubmitDelivery} from './runtime/delivery.js';
import {ProjectHost, type SessionApplication} from './project-host.js';
import {createSessionApplication, type ApplicationOptions} from './application.js';
import type {SessionQuery} from './runtime/session-query.js';
import type {QueryPage} from './application-commands.js';
import type {ShellJobView} from './app/shell-jobs.js';
import type {SessionLease} from './store/sessions.js';
import {PLAN_USER, type DerivedPlan, type PlanOp} from './runtime/plan.js';
import type {PlanApply} from './store/plans.js';
import {createSessionPool, sessionPersistence, type Live} from './app/session-pool.js';
import type {TeamEvent} from './runtime/team-events.js';

export type SessionHubErrorCode = 'SESSION_NOT_FOUND' | 'SESSION_CLOSING' | 'SESSION_IN_USE' | 'SESSION_FAILED' | 'HUB_CLOSED';
export class SessionHubError extends Error {
  constructor(readonly code: SessionHubErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionHubError';
  }
}

/** Lifecycle of one id in the merged list: disk-only entries are `available`. */
export type SessionListState = 'available' | 'opening' | 'open' | 'closing' | 'failed';

/** JSON-serializable, immutable summary; the GUI renders tabs and badges from this alone. */
export interface SessionSummary {
  readonly id: string;
  readonly title: string;
  readonly created: number;
  readonly updated: number;
  readonly persistent: boolean;
  readonly state: SessionListState;
  readonly active: number;
  readonly queued: number;
  readonly pendingApprovals: number;
  readonly pendingQuestions: number;
  readonly busy: boolean;
  readonly waiting: boolean;
  readonly error?: string;
}

export interface SessionHubSnapshot {
  readonly revision: number;
  readonly sessions: readonly SessionSummary[];
  readonly issues: readonly string[];
  /**
   * Changes whenever any open session's plans change: their content (a person's edit, an op) or their derived progress (a node turning running, done or failed).
   * An adapter that shows plans re-reads `plans(id)` when this moves; it never moves for anything else.
   */
  readonly plansRevision: number;
  /** Changes whenever the team event stream of any open session changes (`teamEvents(id)`); it never moves for anything else. */
  readonly teamRevision: number;
}

/** The only mutable-state-free view of a session given to the GUI. */
export interface SessionHandle {
  readonly id: string;
  getSnapshot(): RuntimeSnapshot;
  subscribe(listener: () => void): () => void;
  /** The legacy session-status revision; changes when meters, subscriptions or model state change. */
  getStatusSnapshot(): string;
  subscribeStatus(listener: () => void): () => void;
}

export interface TerminalBindings {
  command(app: SessionApplication, text: string): Promise<boolean>;
  reload(app: SessionApplication, activityId: string): string;
  attach(app: SessionApplication): () => void;
}

export interface SessionHub {
  /** In-process adapters only. No host or application goes into a snapshot. */
  applications(): Iterable<SessionApplication>;
  application(id: string): SessionApplication | undefined;
  busyReason(forModeChange?: boolean): string | undefined;
  stopSession(id: string): Promise<void>;
  create(id?: string): Promise<SessionHandle>;
  persist(id: string): Promise<void>;
  touch(id: string, text: string): Promise<void>;
  rebuild(id: string, commit: () => Promise<void>): Promise<void>;
  open(id: string): Promise<SessionHandle>;
  getSession(id: string): SessionHandle | undefined;
  getSnapshot(): SessionHubSnapshot;
  /** Catalog changes (new history entries, disk edits) are picked up here; live counts need no refresh. */
  refresh(signal?: AbortSignal): Promise<SessionHubSnapshot>;
  subscribe(listener: () => void): () => void;
  rename(id: string, title: string): Promise<void>;
  submit(id: string, text: string, source?: string, delivery?: SubmitDelivery): Promise<void>;
  /** Read the same structured rows as the terminal, without opening or dismissing a pane. */
  query(id: string, query: SessionQuery, owner?: string): Promise<QueryPage>;
  /** Session-scoped job views, with no terminal selection or pane changes. */
  jobs(id: string): Promise<readonly ShellJobView[]>;
  jobLog(id: string, jobId: string): Promise<string | undefined>;
  stopJob(id: string, jobId: string): Promise<boolean>;
  respond(id: string, response: InteractionResponse): {ok: true} | {ok: false; reason: string};
  /** Cancels one activity of that session; false when the id is not an activity of it. */
  cancel(id: string, activityId: string): boolean;
  cancelTool(id: string, callId: string): boolean;
  sendPendingNow(id: string, pendingId: string): Promise<boolean>;
  discardPending(id: string, pendingId: string): string | undefined;
  /** The plans of an open session with statuses derived from the work linked to their nodes (JSON-serializable). */
  plans(id: string): readonly DerivedPlan[];
  /** One plan edit made by the person (actor `user`, who may do anything the Director may); refused ops answer with the fix, nothing throws for them. */
  planOp(id: string, op: PlanOp): Promise<PlanApply>;
  /** The team event stream of an open session (every dispatch and reply of the team, ordered by time; JSON-serializable, a pure projection). */
  teamEvents(id: string): readonly TeamEvent[];
  noteDraft(id: string): void;
  close(id: string): Promise<void>;
  shutdown(): Promise<void>;
}

interface CatalogEntry {title: string; created: number; updated: number}
const EMPTY_SNAPSHOT: RuntimeSnapshot = Object.freeze({revision: 0, pending: [], activities: [], interactions: [], messages: []});
const SWITCH_COMMANDS = /^\/(new|resume|rewind|clear)(?:\s|$)/;
const TTY_COMMANDS = /^\/(login|setup|rename)(?:\s|$)/;

function inUse(error: unknown): boolean {
  return /in use|lock owner|another process/i.test(error instanceof Error ? error.message : String(error));
}

export async function createSessionHub(options: ApplicationOptions): Promise<SessionHub> {
  return createSessionHubForHost(await ProjectHost.open(options, createSessionApplication));
}

/** Transfers ownership of the open host, including teardown on initialization failure. */
export async function createSessionHubForHost(host: ProjectHost, terminal?: TerminalBindings): Promise<SessionHub> {
  const {manager, journal, tools, permissions, extensions} = host;
  const handles = new Map<string, SessionHandle>();
  const catalog = new Map<string, CatalogEntry>();
  const listeners = new Set<() => void>();
  let issues: readonly string[] = [];
  let closed = false, signature = '', revision = 0, plansSignature = '', plansRevision = 0, teamSignature = '', teamRevision = 0;
  const teamOf = (entry: Live): readonly TeamEvent[] => entry.team.get({snapshot: entry.app!.store.getSnapshot(), sessionId: entry.id, deliveries: entry.app!.ensemble.deliveries.snapshot()});
  let snapshot: SessionHubSnapshot | undefined;
  let closeAll: Promise<void> | undefined;

  try {
    const listed = await manager.browse();
    for (const info of listed.sessions) catalog.set(info.id, {title: info.title, created: info.created, updated: info.updated});
    issues = listed.issues;
  } catch (error) {
    await host.close().catch(() => {});
    throw error;
  }

  const publish = (): void => {
    const merged = new Map<string, CatalogEntry>();
    for (const [id, entry] of catalog) merged.set(id, entry);
    const sessions: SessionSummary[] = [];
    for (const entry of live.values()) {
      const base = merged.get(entry.id);
      if (base === undefined) merged.set(entry.id, {title: entry.title ?? 'New session', created: entry.created, updated: entry.updated});
      else if (entry.title !== undefined) base.title = entry.title;
    }
    for (const [id, entry] of merged) {
      const running = live.get(id);
      const app = running?.app;
      let active = 0, queued = 0, approvals = 0, questions = 0, busy = false, retrying = false;
      if (app) {
        try {
          const state = app.store.getSnapshot();
          active = state.activities.filter(activity => isWorking(activity.status)).length;
          queued = state.activities.filter(activity => activity.status === 'queued').length + state.pending.length;
          approvals = state.interactions.filter(item => item.status === 'pending' && item.kind === 'permission').length;
          questions = state.interactions.filter(item => item.status === 'pending' && item.kind === 'question').length;
          retrying = state.activities.some(activity => activity.phase === 'retry' && isWorking(activity.status));
          busy = app.isBusy();
        } catch {}
      }
      sessions.push(Object.freeze({id, title: running?.title ?? (app ? entry.title : entry.title), created: entry.created, updated: running?.updated ?? entry.updated,
        persistent: running ? Boolean(app?.isPersistent()) : true, state: running?.state ?? 'available', active, queued,
        pendingApprovals: approvals, pendingQuestions: questions, busy: busy || active + queued + approvals + questions > 0,
        waiting: queued + approvals + questions > 0 || retrying || (busy && active === 0), ...(running?.error ? {error: running.error} : {})}));
    }
    sessions.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
    // Plans are part of the picture only for open sessions that have any: the signature is empty otherwise, so a session without a plan costs nothing here.
    const plansNow = JSON.stringify([...live.values()].flatMap(entry => {
      if (!entry.app) return [];
      try {const plans = entry.app.plans.signature(); return plans === '[]' ? [] : [[entry.id, plans]];} catch {return [];}
    }));
    if (plansNow !== plansSignature) {plansSignature = plansNow; plansRevision += 1;}
    // The team stream is memoised per session on its store revision, so this is a lookup unless something changed.
    const teamNow = [...live.values()].flatMap(entry => {
      if (!entry.app) return [];
      try {teamOf(entry); return entry.team.changes ? [entry.id + ':' + entry.team.changes] : [];} catch {return [];}
    }).join('|');
    if (teamNow !== teamSignature) {teamSignature = teamNow; teamRevision += 1;}
    const next = JSON.stringify([issues, sessions, plansRevision, teamRevision]);
    if (next === signature) return;
    signature = next;
    revision += 1;
    snapshot = Object.freeze({revision, sessions: Object.freeze(sessions), issues, plansRevision, teamRevision});
    for (const listener of listeners) listener();
  };

  const handleFor = (entry: Live): SessionHandle => {
    const existing = handles.get(entry.id);
    if (existing) return existing;
    const handle: SessionHandle = {
      id: entry.id,
      getSnapshot: () => entry.app?.store.getSnapshot() ?? EMPTY_SNAPSHOT,
      subscribe: listener => entry.app?.store.subscribe(listener) ?? (() => {}),
      getStatusSnapshot: () => entry.app?.getStatusSnapshot() ?? '0',
      subscribeStatus: listener => entry.app?.subscribeStatus(listener) ?? (() => {}),
    };
    Object.freeze(handle);
    handles.set(entry.id, handle);
    return handle;
  };

  const rememberInfo = async (entry: Live): Promise<void> => {
    const info = await manager.info(entry.id);
    if (!info) return;
    entry.title = info.title;
    entry.updated = info.updated;
    entry.created = info.created;
    catalog.set(entry.id, {title: info.title, created: info.created, updated: info.updated});
  };

  const fail = (entry: Live, error: unknown, code: SessionHubErrorCode = 'SESSION_FAILED'): SessionHubError => {
    entry.state = 'failed';
    entry.error = error instanceof Error ? error.message : String(error);
    publish();
    return error instanceof SessionHubError ? error : new SessionHubError(code, entry.error, {cause: error});
  };

  async function build(entry: Live) {
    const app: SessionApplication = await host.createSession({sessionId: entry.id, beforeTask: () => entry.persistence.save(),
      onTitleChange: async () => {await rememberInfo(entry); publish();},
      isPersistent: () => entry.persistence.saved, ...(terminal ? {
        sessionCommand: text => terminal.command(app, text),
        requestReload: activity => terminal.reload(app, activity),
      } : {sessionCommand: switchCommand, interactive: false})});
    return app;
  }

  function attach(entry: Live, app: SessionApplication) {
    entry.app = app;
    const detach = terminal?.attach(app);
    // Pure assistant deltas go only to the session handle.
    const store = app.store;
    let structure = store.structureRevision;
    const stop = store.subscribe(() => {
      if (structure === store.structureRevision) return;
      structure = store.structureRevision;
      publish();
    });
    entry.stopData = () => {stop(); detach?.();};
    entry.stopStatus = app.subscribeStatus(publish);
    entry.stopPlans = app.plans.subscribe(publish);
  }

  const load = async (entry: Live): Promise<void> => {
    let lease: SessionLease | undefined, app: SessionApplication | undefined;
    try {
      lease = await manager.acquire(entry.id);
      entry.lease = lease;
      app = await build(entry);
      attach(entry, app);
      if (entry.persistence.saved) {await manager.touch(entry.id); await manager.remember(entry.id); await rememberInfo(entry);}
      app.activate();
      entry.state = 'open';
      publish();
      try {if (await journal.pending(entry.id)) app.systemNotice('This session has an unfinished rewind. Use /rewind to retry the same target; no new model tasks start until it completes.');}
      catch {}
    } catch (error) {
      try {await app?.close();} catch (closeError) {
        // The writer did not confirm it stopped: keep the lease so a second writer cannot start on half-released state.
        fail(entry, closeError);
        throw fail(entry, error);
      }
      entry.stopData?.(); entry.stopStatus?.(); entry.stopPlans?.();
      entry.app = undefined;
      // The writer confirmed it stopped: only now release the half-built session's registrations and lease.
      try {await tools.releaseSession(entry.id);} catch {}
      try {await extensions.mcp.releaseSession(entry.id);} catch {}
      permissions.releaseSession(entry.id);
      try {await lease?.release();} catch {}
      entry.lease = undefined;
      throw fail(entry, error, inUse(error) ? 'SESSION_IN_USE' : 'SESSION_FAILED');
    }
  };

  const {live, beginOpen, closeLive, shutdown, sessions, get} = createSessionPool(host, publish, async entry => {
    handles.delete(entry.id);
    if (!entry.persistence.saved) return;
    const info = await manager.info(entry.id).catch(() => undefined);
    if (info) catalog.set(entry.id, {title: info.title, created: info.created, updated: info.updated});
  });

  const start = (entry: Live): Promise<void> => {
    // Concurrent opens of one id share the acquisition and session build; only the first caller starts it.
    if (entry.opening) return entry.opening;
    entry.state = 'opening';
    entry.error = undefined;
    // The persistence closure is created before the session can start a task; a blank session stays blank until then.
    const opening = (async () => {
      try {entry.persistence = await sessionPersistence(host, entry.id);}
      catch (error) {throw fail(entry, error);}
      await load(entry);
    })();
    entry.opening = opening;
    opening.catch(() => {entry.opening = undefined;});
    return opening;
  };

  const ready = async (id: string): Promise<Live> => {
    if (closed) throw new SessionHubError('HUB_CLOSED', 'The session hub is closed');
    const entry = live.get(id);
    if (!entry) throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown session: ' + id);
    if (entry.state === 'opening') await entry.opening?.catch(() => {});
    if (entry.state === 'closing') throw new SessionHubError('SESSION_CLOSING', 'The session is closing: ' + id);
    if (entry.state === 'failed') throw new SessionHubError('SESSION_FAILED', entry.error ?? 'The session failed to open: ' + id);
    if (entry.state !== 'open' || !entry.app) throw new SessionHubError('SESSION_CLOSING', 'The session is not open: ' + id);
    return entry;
  };

  function switchCommand(text: string): Promise<boolean> {
    throw new InputRejected('Session switching is managed by the GUI adapter: ' + text);
  }

  const hub: SessionHub = {
    applications: sessions,
    application: get,
    busyReason(forModeChange = false) {
      for (const {state, app} of live.values()) {
        if (state === 'opening' || state === 'closing') return 'a session is ' + state;
        if (!app) continue;
        if (state === 'failed') return 'a session has not finished closing';
        if (app.authentication.getSnapshot()) return 'login in progress';
        if (app.anamnesis.running()) return 'a memory harvest is running';
        if (tools.background.open(app.sessionId) || app.shellJobs.running() || app.shellJobs.undelivered()) return 'background jobs or notifications pending';
        const snapshot = app.store.getSnapshot();
        if (snapshot.interactions.some(item => item.status === 'pending')) return 'waiting for a response';
        if (snapshot.pending.length || snapshot.activities.some(item => item.status === 'queued')) return 'input or tasks queued';
        // The mode command itself is a pending permission save, counted in isBusy().
        if ((forModeChange ? app.ensemble.isBusy() : app.isBusy()) || snapshot.activities.some(item => isWorking(item.status))) return 'tasks running';
      }
      if (!forModeChange && host.usage.isSaving()) return 'saving usage';
      return undefined;
    },
    async stopSession(id) {
      const app = (await ready(id)).app!;
      for (const activity of app.store.getSnapshot().activities) if (isWorking(activity.status)) app.cancel(activity.activityId);
      for (const job of app.shellJobs.list()) if (job.state === 'running') app.shellJobs.stop(job.id);
    },
    async persist(id) {await (await ready(id)).persistence.save();},
    async touch(id, text) {
      const entry = await ready(id);
      await manager.touch(id, text);
      await rememberInfo(entry);
      publish();
    },
    async rebuild(id, commit) {
      const entry = await ready(id);
      const next = await build(entry);
      try {await commit(); await entry.app!.close();}
      catch (error) {await next.close(); throw error;}
      entry.stopData?.(); entry.stopStatus?.(); entry.stopPlans?.();
      permissions.clearSession(id);
      attach(entry, next);
      next.activate();
      publish();
    },
    async create(id = randomUUID()) {
      if (closed) throw new SessionHubError('HUB_CLOSED', 'The session hub is closed');
      if (live.has(id)) throw new SessionHubError('SESSION_IN_USE', 'Session is already open: ' + id);
      const entry = beginOpen(id);
      entry.created = entry.updated = Date.now();
      await start(entry);
      publish();
      return handleFor(entry);
    },
    async open(id: string) {
      if (closed) throw new SessionHubError('HUB_CLOSED', 'The session hub is closed');
      const existing = live.get(id);
      if (existing) {
        if (existing.state === 'open') return handleFor(existing);
        if (existing.state === 'closing') throw new SessionHubError('SESSION_CLOSING', 'The session is closing: ' + id);
        if (existing.state === 'opening') {
          await existing.opening?.catch(() => {});
          return handleFor(await ready(id));
        }
        if (existing.state === 'failed') {
          if (existing.app) throw new SessionHubError('SESSION_FAILED', existing.error ?? 'The session did not close; close it before opening again: ' + id);
          await start(existing);
          return handleFor(await ready(id));
        }
      }
      let known = false;
      try {known = await host.hasHistory(id);} catch (error) {
        throw new SessionHubError('SESSION_FAILED', error instanceof Error ? error.message : String(error), {cause: error});
      }
      if (!known) throw new SessionHubError('SESSION_NOT_FOUND', 'No session for this project: ' + id);
      const entry = beginOpen(id);
      await start(entry);
      return handleFor(entry);
    },
    getSession(id) {
      const entry = live.get(id);
      return entry?.state === 'open' ? handleFor(entry) : undefined;
    },
    getSnapshot() {
      if (!snapshot) publish();
      return snapshot ?? Object.freeze({revision, sessions: Object.freeze([]), issues, plansRevision, teamRevision});
    },
    async refresh(signal) {
      if (closed) throw new SessionHubError('HUB_CLOSED', 'The session hub is closed');
      const listed = await manager.browse(signal);
      signal?.throwIfAborted();
      catalog.clear();
      for (const info of listed.sessions) catalog.set(info.id, {title: info.title, created: info.created, updated: info.updated});
      issues = listed.issues;
      publish();
      return hub.getSnapshot();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {listeners.delete(listener);};
    },
    async rename(id, title) {
      const trimmed = title.trim();
      if (!trimmed) throw new InputRejected('A session title must not be empty');
      if (trimmed.length > 100) throw new InputRejected('A session title is limited to 100 characters');
      const entry = live.get(id);
      if (entry?.state === 'closing') throw new SessionHubError('SESSION_CLOSING', 'The session is closing: ' + id);
      if (entry?.state === 'opening') await entry.opening?.catch(() => {});
      const info = await manager.info(id).catch(() => undefined);
      if (!entry && !info) throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown session: ' + id);
      if (entry && !entry.persistence.saved) {
        // Renaming a blank, unsaved session must not turn it into a history entry; keep the title for this live tab.
        entry.persistence.pendingTitle = trimmed;
        entry.title = trimmed; entry.updated = Date.now(); publish(); return;
      }
      // Rename is explicit catalog metadata: unlike the first-task title, it overrides an existing generated title.
      await manager.rename(id, trimmed);
      const saved = await manager.info(id);
      if (entry && saved) {entry.title = saved.title; entry.updated = saved.updated; entry.created = saved.created;}
      if (saved) catalog.set(id, {title: saved.title, created: saved.created, updated: saved.updated});
      publish();
    },
    async query(id, query, owner) {return (await ready(id)).app!.query(query, owner);},
    async jobs(id) {return (await ready(id)).app!.shellJobs.list();},
    async jobLog(id, jobId) {return (await ready(id)).app!.shellJobs.log(jobId);},
    async stopJob(id, jobId) {return (await ready(id)).app!.shellJobs.stop(jobId);},
    async submit(id, raw, source = DIRECTOR_ID, delivery: SubmitDelivery = {mode: 'queue'}) {
      const entry = await ready(id);
      const text = raw.trim();
      if (SWITCH_COMMANDS.test(text)) throw new InputRejected('Session switching and rewinding are managed by the GUI adapter; this session was not changed.');
      if (TTY_COMMANDS.test(text)) throw new InputRejected('This command needs the terminal interface and is not available to an embedded adapter.');
      const app = entry.app!;
      // Attachment offsets refer to raw input. The application adjusts them for trimming and routing together.
      try {await app.submit(raw, source, delivery);}
      catch (error) {await app.recordError(error, source); throw error;}
      if (delivery.mode === 'queue' && entry.state === 'open' && text && !text.startsWith('/') && entry.persistence.saved) {
        try {await hub.touch(id, text);}
        catch (error) {await app.recordError(error, source);}
      }
      publish();
    },
    respond(id, response) {
      if (closed) return {ok: false, reason: 'The session hub is closed'};
      const entry = live.get(id);
      if (!entry) return {ok: false, reason: 'Unknown session'};
      if (entry.state === 'closing') return {ok: false, reason: 'The session is closing'};
      if (!entry.app) return {ok: false, reason: 'The session is not open'};
      if (response.sessionId !== id) return {ok: false, reason: 'Answer does not match the session'};
      return entry.app.store.interactions.respond(response);
    },
    cancel(id, activityId) {
      const entry = live.get(id);
      if (!entry?.app) throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown open session: ' + id);
      if (entry.state === 'closing') throw new SessionHubError('SESSION_CLOSING', 'The session is closing: ' + id);
      if (!entry.app.store.getSnapshot().activities.some(activity => activity.activityId === activityId)) return false;
      entry.app.cancel(activityId);
      return true;
    },
    cancelTool(id, callId) {
      const entry = live.get(id);
      if (!entry?.app) throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown open session: ' + id);
      if (entry.state === 'closing') throw new SessionHubError('SESSION_CLOSING', 'The session is closing: ' + id);
      return entry.app.cancelTool(callId);
    },
    async sendPendingNow(id, pendingId) {
      const entry = await ready(id);
      if (!entry.app!.store.getSnapshot().pending.some(item => item.id === pendingId && item.sessionId === id)) return false;
      await entry.app!.sendPendingNow(pendingId);
      return true;
    },
    discardPending(id, pendingId) {
      const entry = live.get(id);
      if (!entry?.app || entry.state !== 'open') throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown open session: ' + id);
      if (!entry.app.store.getSnapshot().pending.some(item => item.id === pendingId && item.sessionId === id)) return undefined;
      return entry.app.discardPending(pendingId);
    },
    plans(id) {
      const entry = live.get(id);
      if (!entry?.app || entry.state !== 'open') throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown open session: ' + id);
      return entry.app.plans.plans();
    },
    teamEvents(id) {
      const entry = live.get(id);
      if (!entry?.app || entry.state !== 'open') throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown open session: ' + id);
      return teamOf(entry);
    },
    async planOp(id, op) {
      const entry = await ready(id);
      const result = await entry.app!.plans.apply([op], PLAN_USER);
      publish();
      return result;
    },
    noteDraft(id) {
      const entry = live.get(id);
      if (!entry?.app || entry.state !== 'open') throw new SessionHubError('SESSION_NOT_FOUND', 'Unknown open session: ' + id);
      entry.app.noteDraft();
    },
    close(id) {
      const entry = live.get(id);
      // Closing is idempotent: an id with nothing open is already closed.
      if (!entry) return Promise.resolve();
      return closeLive(entry);
    },
    shutdown() {
      if (closeAll) return closeAll;
      const task = (async () => {
        closed = true;
        try {await shutdown();} finally {catalog.clear(); publish();}
      })();
      closeAll = task;
      void task.catch(() => {if (closeAll === task) closeAll = undefined;});
      return task;
    },
  };
  publish();
  return hub;
}
