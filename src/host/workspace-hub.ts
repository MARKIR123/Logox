import {createSessionApplication, type ApplicationOptions} from '../application.js';
import {canonicalPath, samePath, workspaceDataDir} from '../config/project-data.js';
import {ProjectHost, type SessionApplication} from '../project-host.js';
import {BACKGROUND_STREAM_MS, STREAM_COALESCE_MS} from '../runtime/store.js';
import {isOpen} from '../runtime/activity-status.js';
import {createSessionHubForHost, SessionHubError, type SessionHandle, type SessionHub, type TerminalBindings} from '../session-hub.js';
import {SessionPins} from '../store/session-pins.js';
import {onAnyBackgroundJobsChanged} from '../tools/process.js';
import {WorkspaceHubError, type WorkspaceHubEvent, type WorkspaceHubSnapshot, type WorkspaceSessionSummary,
  type WorkspaceSummary, type NeedsYouItem} from './contracts.js';
import {createSharedServices, type SharedServices} from './shared-services.js';
import {WorkspaceCatalog, type BrowseSessions} from './workspace-catalog.js';
import {WorkspaceRegistry} from './workspace-registry.js';

type DraftCheck = (key: string, id: string) => boolean;
export interface WorkspaceHubOptions extends Omit<ApplicationOptions, 'cwd' | 'dataDir' | 'sessionId' | 'resume' | 'extensions'> {
  home?: string;
  foregroundKey?: () => string | undefined;
  hasDraft?: DraftCheck;
  terminalBindings?: (key: string, host: ProjectHost) => TerminalBindings;
}
export interface WorkspaceSessionHandle extends SessionHandle {
  readonly workspaceKey: string;
  readonly projectRoot: string;
}

interface ActiveHost {
  entry: WorkspaceSummary;
  host: ProjectHost;
  hub: SessionHub;
  unsubscribe: () => void;
  idleSince: number;
  lastFocusedAt: number;
  timer: NodeJS.Timeout;
  closing?: Promise<void>;
  closeFailed?: boolean;
}

function message(error: unknown) {return error instanceof Error ? error.message : String(error);}
function failure(error: unknown): WorkspaceHubError {
  if (error instanceof WorkspaceHubError) return error;
  return new WorkspaceHubError(error instanceof SessionHubError ? error.code : 'SESSION_FAILED', message(error), {cause: error});
}

function compare(a: WorkspaceSummary, b: WorkspaceSummary) {
  const live = (w: WorkspaceSummary) => Number(w.host === 'active' || w.host === 'opening');
  return Number(b.state === 'registered') - Number(a.state === 'registered')
    || Number(b.pinned) - Number(a.pinned) || live(b) - live(a)
    || (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0) || a.name.localeCompare(b.name);
}

export class WorkspaceHub {
  readonly registry: WorkspaceRegistry;
  readonly catalog: WorkspaceCatalog;
  private entries: readonly WorkspaceSummary[] = [];
  private readonly active = new Map<string, ActiveHost>();
  private readonly opening = new Map<string, Promise<ActiveHost>>();
  private readonly failures = new Map<string, string>();
  private readonly operations = new Map<string, Set<Promise<unknown>>>();
  private readonly focusWrites = new Map<string, {host: ProjectHost; id: string | undefined}>();
  private savingFocus: Promise<void> | undefined;
  private focusOrder = 0;
  private foreground: {key: string; id: string} | undefined;
  private readonly handles = new WeakMap<SessionHandle, WorkspaceSessionHandle>();
  private readonly eventListeners = new Set<(event: WorkspaceHubEvent) => void>();
  private busySessions = new Set<SessionApplication>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeJobs: () => void;
  private readonly unsubscribeMode: () => void;
  private snapshot: WorkspaceHubSnapshot = Object.freeze({revision: 0, workspaces: Object.freeze([]),
    needsYou: Object.freeze([]), issues: Object.freeze([])});
  private reading: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private notification: NodeJS.Timeout | undefined;

  private constructor(private readonly options: WorkspaceHubOptions, readonly shared: SharedServices) {
    this.registry = new WorkspaceRegistry(shared.home);
    this.catalog = new WorkspaceCatalog(this.registry);
    this.unsubscribeJobs = onAnyBackgroundJobsChanged(() => this.publish());
    this.unsubscribeMode = shared.permissionMode.subscribe(() => {}, () => {
      for (const [key, {hub}] of this.active) {
        const reason = hub.busyReason(true);
        if (reason) throw this.busy(key, 'Permission mode affects all sessions. ' + reason);
      }
    });
  }
  static async open(options: WorkspaceHubOptions = {}): Promise<WorkspaceHub> {
    const home = options.home ?? options.resourceOptions?.home;
    const shared = options.shared ?? await createSharedServices({...options, ...(home ? {home} : {})});
    const hub = new WorkspaceHub(options, shared);
    try {await hub.refresh(); return hub;}
    catch (error) {await hub.shutdown(); throw error;}
  }

  getSnapshot(): WorkspaceHubSnapshot {return this.snapshot;}
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {this.listeners.delete(listener);};
  }
  subscribeEvents(listener: (event: WorkspaceHubEvent) => void) {
    this.eventListeners.add(listener);
    return () => {this.eventListeners.delete(listener);};
  }
  private emit(event: WorkspaceHubEvent) {
    Object.freeze(event);
    // A disconnected event consumer must not invalidate an activation or a completed close.
    for (const listener of this.eventListeners) try {listener(event);} catch {}
  }
  private notify = () => {
    clearTimeout(this.notification);
    this.notification = undefined;
    for (const listener of this.listeners) listener();
  };

  private publish() {
    const busySessions = new Set<SessionApplication>(), events: WorkspaceHubEvent[] = [];
    const needsYou: NeedsYouItem[] = [], issues: string[] = [];
    // Hiding a workspace only removes its row. A live session still owns its lease and attention.
    const live = new Map<string, WorkspaceSummary>();
    for (const [key, active] of this.active) {
      const entry = active.entry;
      let open = 0, running = 0, waiting = 0, backgroundJobs = 0;
      for (const app of active.hub.applications()) {
        const id = app.sessionId;
        if (!active.hub.getSession(id)) continue;
        open++;
        backgroundJobs += app.shellJobs.running();
        const state = app.store.getSnapshot();
        const pending = state.interactions.filter(item => item.status === 'pending');
        if (app.isBusy() || state.pending.length || pending.length || state.activities.some(item => isOpen(item.status))) {
          running++;
          busySessions.add(app);
        } else if (this.busySessions.has(app)) {
          events.push({type: 'session.turn_settled', workspaceKey: key, sessionId: id, busy: false});
        }
        if (pending.length) waiting++;
        for (const item of pending) needsYou.push(Object.freeze({workspaceKey: key, sessionId: id,
          interactionId: item.requestId, kind: item.kind, summary: item.title.replace(/\s+/g, ' ').trim()}));
      }
      issues.push(...active.hub.getSnapshot().issues.map(issue => entry.name + ': ' + issue));
      live.set(key, Object.freeze({...entry, host: active.closing ? 'closing' : 'active', open, running, waiting, backgroundJobs}));
    }
    const workspaces = this.entries.map((entry): WorkspaceSummary => {
      const {key} = entry, error = this.failures.get(key);
      if (error) return Object.freeze({...entry, host: 'failed', error});
      return live.get(key) ?? (this.opening.has(key) ? Object.freeze({...entry, host: 'opening'}) : entry);
    }).sort(compare);
    const limit = this.hostLimit();
    if (this.active.size + this.opening.size > limit) issues.push('Active workspaces exceed the configured limit of ' + limit + '.');
    this.busySessions = busySessions;
    const previous = this.snapshot;
    const attention = JSON.stringify(needsYou) !== JSON.stringify(previous.needsYou);
    const oldRows = new Map(previous.workspaces.map(row => [row.key, row]));
    const changed = new Set<string>();
    for (const [i, row] of workspaces.entries()) {
      const old = oldRows.get(row.key);
      oldRows.delete(row.key);
      if (old && (old === row || JSON.stringify(old) === JSON.stringify(row))) workspaces[i] = old;
      else changed.add(row.key);
    }
    for (const key of oldRows.keys()) changed.add(key);
    if (attention) {
      const same = (a: NeedsYouItem, b: NeedsYouItem) => a.workspaceKey === b.workspaceKey &&
        a.sessionId === b.sessionId && a.interactionId === b.interactionId;
      for (const item of previous.needsYou) if (!needsYou.some(next => same(item, next))) {
        const {workspaceKey, sessionId, interactionId} = item;
        changed.add(workspaceKey);
        events.push({type: 'session.needs_you_resolved', workspaceKey, sessionId, interactionId});
      }
      for (const item of needsYou) if (!previous.needsYou.some(old => same(item, old))) {
        const {workspaceKey, sessionId} = item;
        changed.add(workspaceKey);
        events.push({type: 'session.needs_you', workspaceKey, sessionId, item});
      }
    }
    if (!changed.size && !attention && JSON.stringify(issues) === JSON.stringify(previous.issues)) {
      for (const event of events) this.emit(event);
      return;
    }
    this.snapshot = Object.freeze({revision: previous.revision + 1, workspaces: Object.freeze(workspaces),
      needsYou: Object.freeze(needsYou), issues: Object.freeze(issues)});
    const revision = this.snapshot.revision;
    this.emit({type: 'snapshot.changed', revision, changedWorkspaces: Object.freeze([...changed]), needsYouCount: needsYou.length});
    for (const event of events) this.emit(event);
    if (!this.listeners.size) return;
    if (attention) this.notify();
    else this.notification ??= setTimeout(this.notify, 200).unref();
  }

  private checkOpen() {
    if (this.closing) throw new WorkspaceHubError('HUB_CLOSED', 'The workspace hub is closed');
  }
  private entry(key: string) {
    this.checkOpen();
    const entry = this.entries.find(w => w.key === key) ?? this.active.get(key)?.entry;
    if (!entry) throw new WorkspaceHubError('WORKSPACE_NOT_FOUND', 'Unknown workspace: ' + key);
    return entry;
  }
  private busy(key: string, reason: string) {
    const name = this.entries.find(w => w.key === key)?.name ?? key;
    return new WorkspaceHubError('WORKSPACE_BUSY', 'Workspace ' + name + ' is busy: ' + reason);
  }
  async refresh(): Promise<WorkspaceHubSnapshot> {
    this.checkOpen();
    // A slower read must never overwrite a newer registration.
    const read = this.reading.then(async () => {
      this.entries = await this.catalog.list();
      for (const entry of this.entries) {
        const active = this.active.get(entry.key);
        if (active) active.entry = entry;
      }
      this.publish();
    });
    this.reading = read.catch(() => {});
    await read;
    return this.snapshot;
  }
  async addWorkspace(path: string): Promise<WorkspaceSummary> {
    this.checkOpen();
    try {
      const {key} = await this.registry.register(path, {touch: false});
      return (await this.refresh()).workspaces.find(w => w.key === key)!;
    } catch (error) {throw this.hostError(error);}
  }
  async renameWorkspace(key: string, name: string): Promise<void> {
    this.entry(key);
    await this.registry.rename(key, name);
    await this.refresh();
  }
  async pinWorkspace(key: string, pinned: boolean): Promise<void> {
    this.entry(key);
    await this.registry.pin(key, pinned);
    await this.refresh();
  }
  async hideWorkspace(key: string): Promise<void> {
    this.entry(key);
    await this.registry.hide(key);
    await this.refresh();
  }

  private hostError(error: unknown) {
    if (error instanceof WorkspaceHubError) return error;
    const code = (error as NodeJS.ErrnoException)?.code;
    return new WorkspaceHubError(code === 'ENOENT' || code === 'ENOTDIR' ? 'WORKSPACE_MISSING' : 'HOST_FAILED', message(error), {cause: error});
  }
  private hostLimit() {
    return this.options.config?.workspace.maxActiveHosts ?? this.active.values().next().value?.host.config.workspace.maxActiveHosts ?? 4;
  }
  private async makeRoom() {
    if (this.active.size + this.opening.size < this.hostLimit()) return;
    let oldest: ActiveHost | undefined;
    for (const [key, active] of this.active) {
      if (!this.evictionBlock(key, active) && (!oldest || active.lastFocusedAt < oldest.lastFocusedAt)) oldest = active;
    }
    // A failed close keeps its reservation and diagnostic. The soft cap must not prevent the new open.
    if (oldest) await this.closeHost(oldest.entry.key, oldest, 'lru').catch(() => {});
  }
  private activate(entry: WorkspaceSummary): Promise<ActiveHost> {
    const {key, path} = entry;
    if (!path) throw new WorkspaceHubError('WORKSPACE_HISTORY_ONLY', 'Unknown project path: ' + key);
    const opening = this.opening.get(key);
    if (opening) return opening;
    if (this.active.size + this.opening.size >= 8) throw new WorkspaceHubError('HOST_LIMIT', 'Eight workspace hosts are already open');
    this.failures.delete(key);
    const pending = this.makeRoom().then(() => this.startHost(entry, path)).then(active => {
      this.active.set(key, active);
      return active;
    }).catch(error => {
      const failure = this.hostError(error);
      this.failures.set(key, failure.message);
      throw failure;
    }).finally(() => {this.opening.delete(key); this.publish();});
    this.opening.set(key, pending);
    this.publish();
    return pending;
  }
  private async startHost(entry: WorkspaceSummary, path: string): Promise<ActiveHost> {
    const {key} = entry;
    const cwd = await canonicalPath(path);
    if (!samePath(cwd, path)) throw new WorkspaceHubError('WORKSPACE_MISSING', 'Project path changed: ' + path);
    const dataDir = workspaceDataDir(key, this.shared.home);
    const host = await ProjectHost.open({...this.options, cwd, dataDir, shared: this.shared}, createSessionApplication);
    const hub = await createSessionHubForHost(host, this.options.terminalBindings?.(key, host));
    const idle = host.config.workspace.idleEvictMs;
    const timer = setInterval(() => this.evictIdle(key, idle), Math.max(1, Math.min(15_000, idle / 4))).unref();
    const active: ActiveHost = {entry, host, hub, timer, lastFocusedAt: ++this.focusOrder, idleSince: Date.now(), unsubscribe: hub.subscribe(() => {
      active.idleSince = Date.now();
      this.publish();
    })};
    return active;
  }

  private reason(key: string, active: ActiveHost, hasDraft = this.options.hasDraft) {
    if (active.closing || active.closeFailed) return 'closing';
    if (this.opening.has(key) || this.operations.has(key)) return 'session operation in progress';
    for (const app of active.hub.applications()) if (hasDraft?.(key, app.sessionId)) return 'unsent draft';
    return active.hub.busyReason();
  }
  private evictionBlock(key: string, active: ActiveHost) {
    return (this.options.foregroundKey?.() ?? this.foreground?.key) === key ? 'foreground workspace' : this.reason(key, active);
  }
  private evictIdle(key: string, idle: number) {
    const active = this.active.get(key);
    if (!active || this.closing || active.closing || active.closeFailed) return;
    if (this.evictionBlock(key, active)) active.idleSince = Date.now();
    else if (Date.now() - active.idleSince >= idle) void this.closeHost(key, active, 'idle').catch(() => {});
  }
  restartBlocker(hasDraft = this.options.hasDraft): string | undefined {
    if (this.closing) return 'workspaces are closing';
    if (this.operations.size || this.opening.size) return 'workspace operation in progress';
    for (const [key, active] of this.active) {
      const reason = this.reason(key, active, hasDraft);
      if (reason) return reason;
    }
    return undefined;
  }
  canRestart(hasDraft = this.options.hasDraft): boolean {return !this.restartBlocker(hasDraft);}
  async closeWorkspace(key: string, _opts?: {force?: false}): Promise<void> {
    this.entry(key);
    if (this.opening.has(key)) throw this.busy(key, 'opening');
    const active = this.active.get(key);
    if (!active) return;
    if (active.closeFailed) {
      if (active.closing) throw this.busy(key, 'closing');
      return this.closeHost(key, active);
    }
    const reason = this.evictionBlock(key, active);
    if (reason) throw this.busy(key, reason);
    return this.closeHost(key, active);
  }
  private closeHost(key: string, active: ActiveHost, reason: 'idle' | 'lru' | 'closed' = 'closed'): Promise<void> {
    if (active.closing) return active.closing;
    clearInterval(active.timer);
    active.unsubscribe();
    active.closeFailed = false;
    this.failures.delete(key);
    const task = Promise.resolve().then(() => active.hub.shutdown()).then(() => {
      this.active.delete(key);
      this.failures.delete(key);
      this.catalog.invalidate(key);
      this.publish();
      this.emit({type: 'host.evicted', workspaceKey: key, reason});
    }).catch(error => {
      active.closeFailed = true;
      this.failures.set(key, message(error));
      throw this.hostError(error);
    }).finally(() => {
      if (active.closing === task) delete active.closing;
      this.publish();
    });
    active.closing = task;
    this.publish();
    return task;
  }

  private track<T>(key: string, action: () => Promise<T>): Promise<T> {
    const operations = this.operations.get(key) ?? new Set();
    this.operations.set(key, operations);
    const task = Promise.resolve().then(action).catch(error => {throw failure(error);}).finally(() => {
      operations.delete(task);
      if (!operations.size) this.operations.delete(key);
      const active = this.active.get(key);
      if (active) active.idleSince = Date.now();
    });
    operations.add(task);
    return task;
  }
  private wrap(key: string, active: ActiveHost, handle: SessionHandle): WorkspaceSessionHandle {
    let result = this.handles.get(handle);
    if (!result) {
      result = Object.freeze({...handle, workspaceKey: key, projectRoot: active.host.cwd});
      this.handles.set(handle, result);
    }
    return result;
  }
  private async startSession(key: string, id?: string, create = false): Promise<WorkspaceSessionHandle> {
    const entry = this.entry(key);
    if (entry.state === 'missing') throw new WorkspaceHubError('WORKSPACE_MISSING', 'Missing project directory: ' + entry.path);
    while (true) {
      this.checkOpen();
      const current = this.active.get(key);
      if (!current) break;
      if (current.closing) {
        await current.closing.catch(() => {});
        continue;
      }
      if (current.closeFailed) throw this.busy(key, 'closing');
      break;
    }
    const latest = this.entries.find(w => w.key === key) ?? entry;
    const active = this.active.get(key) ?? await this.activate(latest);
    this.checkOpen();
    if (active.closing || active.closeFailed) throw this.busy(key, 'closing');
    return this.track(key, async () => {
      const handle = await (create || id === undefined ? active.hub.create(id) : active.hub.open(id));
      if (this.foreground?.key !== key || this.foreground.id !== handle.id)
        active.hub.application(handle.id)?.store.setStreamCadence(BACKGROUND_STREAM_MS);
      try {
        if (entry.state === 'history-only') await this.registry.register(active.host.cwd, {historyKey: key});
        else await this.registry.touch(key);
        await this.refresh();
      } catch (error) {
        // An unsaved creation has no other id through which the caller can recover its writer.
        if (create || id === undefined) await active.hub.close(handle.id);
        throw this.hostError(error);
      }
      active.lastFocusedAt = ++this.focusOrder;
      this.catalog.invalidate(key);
      return this.wrap(key, active, handle);
    });
  }
  /** Coalesce rapid switches, persisting the last saved session of each visited project in focus order. */
  rememberFocus(key: string, id: string) {
    const app = this.application(key, id), host = this.project(key);
    if (!app || !host) return;
    const saved = app.isPersistent() ? id : this.focusWrites.get(key)?.id;
    this.focusWrites.delete(key);
    this.focusWrites.set(key, {host, id: saved});
    this.savingFocus ??= this.saveFocus(host);
  }
  private async saveFocus(host: ProjectHost) {
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      while (this.focusWrites.size) {
        const writes = [...this.focusWrites];
        this.focusWrites.clear();
        for (const [workspace, {host, id}] of writes) {
          try {
            await this.registry.touch(workspace);
            if (id) await host.manager.remember(id);
          } catch (error) {host.noticeSink('Could not save recent session: ' + message(error));}
        }
        if (!this.closing) try {await this.refresh();}
        catch (error) {host.noticeSink('Could not refresh workspaces: ' + message(error));}
      }
    } finally {this.savingFocus = undefined;}
  }
  /** A hub with no focused client keeps all sessions at background cadence. */
  setForeground(key: string, id: string) {
    const previous = this.foreground;
    if (previous) {
      if (previous.key !== key) this.active.get(previous.key)?.host.setForeground(false);
      this.application(previous.key, previous.id)?.store.setStreamCadence(BACKGROUND_STREAM_MS);
    }
    this.foreground = {key, id};
    const active = this.active.get(key);
    if (active) {
      active.lastFocusedAt = ++this.focusOrder;
      active.idleSince = Date.now();
      active.host.setForeground(true);
    }
    this.application(key, id)?.store.setStreamCadence(STREAM_COALESCE_MS);
  }
  createSession(key: string, id?: string) {return this.startSession(key, id, true);}
  /** Only the browser reuses a writer. Explicit creation always allocates a separate session. */
  blankSession(key: string): WorkspaceSessionHandle | undefined {
    for (const app of this.applications(key)) {
      const id = app.sessionId;
      if (app.isPersistent() || app.isBusy() || this.options.hasDraft?.(key, id) ||
          app.shellJobs.running() || app.shellJobs.undelivered() || app.authentication.getSnapshot()) continue;
      const state = app.store.getSnapshot();
      if (state.pending.length || state.activities.some(item => isOpen(item.status)) ||
          state.interactions.some(item => item.status === 'pending')) continue;
      const handle = this.session(key, id);
      if (handle) return handle;
    }
    return undefined;
  }
  async persistSession(key: string, id: string) {
    await this.perform(key, hub => hub.persist(id));
    this.catalog.invalidate(key);
  }
  async rebuildSession(key: string, id: string, commit: () => Promise<void>) {
    await this.perform(key, hub => hub.rebuild(id, commit));
    this.catalog.invalidate(key);
    if (this.foreground?.key !== key || this.foreground.id !== id)
      this.application(key, id)?.store.setStreamCadence(BACKGROUND_STREAM_MS);
  }
  *applications(key?: string) {
    for (const [k, active] of this.active) if (!key || key === k) yield* active.hub.applications();
  }
  openSession(key: string, id: string) {return this.startSession(key, id);}
  session(key: string, id: string): WorkspaceSessionHandle | undefined {
    const active = this.active.get(key);
    const handle = active?.hub.getSession(id);
    return active && !active.closing && !active.closeFailed && handle ? this.wrap(key, active, handle) : undefined;
  }
  /** Local adapter access, never serialized. */
  application(key: string, id: string): SessionApplication | undefined {
    return this.session(key, id) ? this.active.get(key)?.hub.application(id) : undefined;
  }
  project(key: string): ProjectHost | undefined {return this.active.get(key)?.host;}

  sessionTitle(key: string, id: string) {
    return this.active.get(key)?.hub.getSnapshot().sessions.find(row => row.id === id)?.title;
  }
  subscribeTitle(key: string, id: string, listener: (title: string) => void) {
    let last: string | undefined;
    const update = () => {
      const title = this.sessionTitle(key, id);
      if (title !== undefined && title !== last) listener(last = title);
    };
    update();
    return this.active.get(key)!.hub.subscribe(update);
  }
  async touchSession(key: string, id: string, text: string) {
    await this.perform(key, hub => hub.touch(id, text));
    this.catalog.invalidate(key);
  }
  cachedSessions(key: string) {return this.catalog.cached(this.entry(key));}
  async sessions(key: string, options: BrowseSessions = {}): Promise<readonly WorkspaceSessionSummary[]> {
    const entry = this.entry(key), active = this.active.get(key);
    if (!active || active.closing || active.closeFailed) return this.catalog.sessions(entry, options);
    const read = async () => {
      const [pins, snapshot] = await Promise.all([new SessionPins(active.host.dataDir).read(), active.hub.refresh(options.signal)]);
      options.signal?.throwIfAborted();
      return Object.freeze(snapshot.sessions.map(session =>
        Object.freeze({...session, workspaceKey: key, pinned: pins.has(session.id)})));
    };
    // Live API consumers require a current snapshot. The browser accepts a cached list followed by a diff.
    return options.onChange ? this.catalog.sessions(entry, options, read) : read();
  }
  async renameSession(key: string, id: string, title: string): Promise<void> {
    const entry = this.entry(key);
    if (this.session(key, id)) {
      await this.perform(key, hub => hub.rename(id, title));
      this.catalog.invalidate(key);
      return;
    }
    await this.catalog.renameSession(entry, id, title);
    await this.active.get(key)?.hub.refresh();
  }
  async pinSession(key: string, id: string, pinned: boolean): Promise<void> {
    const entry = this.entry(key);
    if (!this.session(key, id)) return this.catalog.pinSession(entry, id, pinned);
    await new SessionPins(workspaceDataDir(key, this.shared.home)).set(id, pinned);
    this.catalog.invalidate(key);
  }
  async deleteSession(key: string, id: string): Promise<void> {
    const entry = this.entry(key);
    if (this.session(key, id)) throw new WorkspaceHubError('SESSION_IN_USE', 'Session is open: ' + id);
    await this.catalog.deleteSession(entry, id);
    await this.active.get(key)?.hub.refresh();
  }

  private target(key: string): SessionHub {
    this.entry(key);
    const active = this.active.get(key);
    if (!active) throw new WorkspaceHubError('SESSION_NOT_FOUND', 'No open sessions in workspace: ' + key);
    if (active.closing || active.closeFailed) throw this.busy(key, 'closing');
    return active.hub;
  }
  private sync<T>(key: string, action: (hub: SessionHub) => T): T {
    try {return action(this.target(key));} catch (error) {throw failure(error);}
  }
  private async perform<T>(key: string, action: (hub: SessionHub) => Promise<T>): Promise<T> {
    const hub = this.target(key);
    return this.track(key, () => action(hub));
  }
  async closeSession(key: string, id: string) {
    await this.perform(key, hub => hub.close(id));
    this.catalog.invalidate(key);
  }
  stopSession(key: string, id: string) {return this.perform(key, hub => hub.stopSession(id));}
  submit(key: string, ...args: Parameters<SessionHub['submit']>) {return this.perform(key, hub => hub.submit(...args));}
  respond(key: string, ...args: Parameters<SessionHub['respond']>) {return this.sync(key, hub => hub.respond(...args));}
  cancel(key: string, ...args: Parameters<SessionHub['cancel']>) {return this.sync(key, hub => hub.cancel(...args));}
  cancelTool(key: string, ...args: Parameters<SessionHub['cancelTool']>) {return this.sync(key, hub => hub.cancelTool(...args));}
  sendPendingNow(key: string, ...args: Parameters<SessionHub['sendPendingNow']>) {return this.perform(key, hub => hub.sendPendingNow(...args));}
  discardPending(key: string, ...args: Parameters<SessionHub['discardPending']>) {return this.sync(key, hub => hub.discardPending(...args));}
  query(key: string, ...args: Parameters<SessionHub['query']>) {return this.perform(key, hub => hub.query(...args));}
  jobs(key: string, id: string) {return this.perform(key, hub => hub.jobs(id));}
  jobLog(key: string, id: string, jobId: string) {return this.perform(key, hub => hub.jobLog(id, jobId));}
  stopJob(key: string, id: string, jobId: string) {return this.perform(key, hub => hub.stopJob(id, jobId));}
  plans(key: string, id: string) {return this.sync(key, hub => hub.plans(id));}
  planOp(key: string, ...args: Parameters<SessionHub['planOp']>) {return this.perform(key, hub => hub.planOp(...args));}
  teamEvents(key: string, id: string) {return this.sync(key, hub => hub.teamEvents(id));}
  noteDraft(key: string, id: string) {return this.sync(key, hub => hub.noteDraft(id));}

  shutdown(): Promise<void> {
    return this.closing ??= (async () => {
      this.unsubscribeJobs();
      await this.savingFocus;
      this.listeners.clear();
      clearTimeout(this.notification);
      await Promise.allSettled([...this.opening.values(), ...[...this.operations.values()].flatMap(set => [...set])]);
      const results = await Promise.allSettled([...this.active].map(([key, active]) => this.closeHost(key, active)));
      this.eventListeners.clear();
      this.unsubscribeMode();
      if (!this.options.shared) await this.shared.close();
      const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
      if (errors.length) throw new AggregateError(errors, 'Some workspaces did not close');
    })();
  }
}

export function createWorkspaceHub(options?: WorkspaceHubOptions): Promise<WorkspaceHub> {
  return WorkspaceHub.open(options);
}
