import {formatSessionOpenError, resumeTitle, sessionItemId, sessionRows} from './app/session-browser.js';
import {createSessionPool, sessionPersistence} from './app/session-pool.js';
import {sessionQuery} from './runtime/session-query.js';
import {DIRECTOR_ID} from './runtime/director-id.js';
import {InputRejected} from './runtime/input-rejected.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {SessionLease} from './store/sessions.js';
import {SessionPins} from './store/session-pins.js';
import {ProjectHost, type SessionApplication} from './project-host.js';
import type {createSessionApplication, ApplicationOptions, SubmitDelivery} from './application.js';

/** Project services stay stable; the session runtime is replaced as a whole once the candidate loads successfully. */
export async function createManagedApplication(options: ApplicationOptions, createSession: typeof createSessionApplication, terminal = false) {
  // Single-session callers replace the runtime. The terminal only changes focus.
  const host = await ProjectHost.open(options, createSession);
  const {manager, journal, actors, permissions, usage, extensions, tools} = host;
  const recent = options.sessionId === undefined ? await manager.recent() : undefined;
  let sessionId = options.sessionId?.trim() ?? recent ?? (options.resume ? undefined : randomUUID());
  if (!sessionId) throw new Error('No session to resume');
  // The engine may be driven without ids by legacy callers: resolve them against the session this adapter currently shows.
  const pool = terminal ? createSessionPool(host) : undefined;
  const pins = new SessionPins(host.dataDir);
  function bind(id: string) {
    if (!pool) {permissions.bindSession(id); extensions.mcp.bindSession(id);}
  }
  bind(sessionId);
  const owners = (id: string) => host.owners(id);
  let current: SessionApplication, previousSessionId: string | undefined;
  const earlyNotices: string[] = [...host.notices];
  const diagnose = (text: string) => {if (current) current.systemNotice(text); else earlyNotices.push(text);};
  host.noticeSink = diagnose;
  let lease: SessionLease;
  let closed = false, transition: Promise<void> | undefined;
  let entry: Promise<void> = Promise.resolve();
  let snapshot: Readonly<{revision: number; sessionId: string}> = Object.freeze({revision: 0, sessionId});
  const listeners = new Set<() => void>();
  const publish = () => {snapshot = Object.freeze({revision: snapshot.revision + 1, sessionId: current.sessionId}); for (const listener of listeners) listener();};
  const notice = (text: string) => current.systemNotice(text);
  const assertCurrent = (source: SessionApplication) => {
    if (closed || source !== current) throw new InputRejected('The session view changed. Choose the session again.');
  };
  const starting = new Map<SessionApplication, number>();
  const hasWork = (app: SessionApplication) => starting.has(app) || app.isBusy() || app.shellJobs.running() > 0 || app.shellJobs.undelivered() > 0 ||
    app.store.getSnapshot().pending.length > 0 || app.store.getSnapshot().interactions.some(item => item.status === 'pending');
  function backgroundBusy() {
    if (pool) for (const app of pool.sessions()) if (app !== current && hasWork(app)) return true;
    return false;
  }
  if (pool) permissions.guardModeChanges(() => {
    if (backgroundBusy()) throw new InputRejected('Permission mode affects all sessions. Wait for background work to finish.');
  });
  const requireWorkspaceIdle = () => {
    if (pool && (backgroundBusy() || hasWork(current))) throw new InputRejected('Wait for tasks and jobs in all sessions before restoring files.');
  };
  const requireIdle = (switching = false) => {
    if (closed) throw new Error('Application is closed');
    if (transition || (switching && pool ? current.isChanging() : current.isBusy())) throw new InputRejected('Tasks are running. Cancel or wait for completion before switching sessions or rewinding.');
    if (current.authentication.getSnapshot()) throw new InputRejected('Complete or cancel the login first');
  };
  const persistence = new WeakMap<SessionApplication, {saved: boolean; save(): Promise<void>}>();
  let requestReload: ((activityId: string) => string) | undefined;
  const create = async (id: string) => {
    const state = await sessionPersistence(host, id);
    const application: SessionApplication = await host.createSession({sessionId: id, sessionCommand: text => {
      assertCurrent(application);
      return sessionCommand(text);
    }, ...(terminal ? {requestReload(activityId: string) {
      assertCurrent(application);
      if (!requestReload) throw new Error('Reload requires a terminal launch host.');
      return requestReload(activityId);
    }} : {}), beforeTask: () => state.save(), isPersistent: () => state.saved});
    persistence.set(application, state);
    return application;
  };
  const waiting = new Set<string>(), attentionListeners = new Set<() => void>();
  function attach(app: SessionApplication, writer: SessionLease) {
    if (!pool) return;
    const entry = pool.attach(app, writer, persistence.get(app)!);
    entry.stopData?.();
    const update = () => {
      const pending = app.store.getSnapshot().interactions.some(item => item.status === 'pending');
      if (pending === waiting.has(app.sessionId)) return;
      if (pending) waiting.add(app.sessionId); else waiting.delete(app.sessionId);
      if (app !== current) for (const notify of attentionListeners) notify();
    };
    update();
    entry.stopData = app.store.subscribeTo(['interactions'], update);
  }
  function select(next: SessionApplication, nextLease: SessionLease) {
    attach(next, nextLease);
    if (pool && current.sessionId !== next.sessionId) previousSessionId = current.sessionId;
    current = next; lease = nextLease;
    bind(next.sessionId);
    current.activate(); publish();
  }
  async function discardCandidate(id: string, candidate: SessionApplication | undefined, writer: SessionLease | undefined) {
    if (pool && writer) {
      const entry = pool.beginOpen(id);
      entry.app = candidate;
      entry.lease = writer;
      await pool.closeLive(entry);
    } else {
      await candidate?.close();
      await writer?.release();
    }
  }
  const sessionOpenError = (error: unknown): unknown =>
    error instanceof z.ZodError ? new Error(formatSessionOpenError(error), {cause: error}) : error;
  const change = (id: string, fresh = false): Promise<void> => {
    requireIdle(true);
    const operation = (async () => {
      const open = pool?.get(id);
      if (open && pool) {
        if (open === current) return;
        if (pool.live.get(id)?.state !== 'open') throw new InputRejected('Close the failed session before reopening it.');
        if (open.isPersistent()) await manager.remember(id);
        previousSessionId = current.sessionId;
        current = open; lease = pool.lease(id);
        publish();
        return;
      }
      try {
        if (!fresh && !await host.hasHistory(id)) throw new Error('No session for this project: ' + id);
        const same = id === current.sessionId;
        let nextLease: SessionLease | undefined, next: typeof current | undefined;
        try {
          nextLease = same ? lease : await manager.acquire(id);
          await usage.flush();
          next = await create(id);
          if (persistence.get(next)!.saved) {await manager.touch(id); await manager.remember(id);}
        } catch (error) {
          await discardCandidate(id, next, same ? undefined : nextLease);
          throw error;
        }
        if (!pool) {
          await current.close();
          if (!same) await lease.release();
          permissions.clearSession(current.sessionId);
        }
        select(next, nextLease);
        if (await journal.pending(id)) notice('This session has an unfinished rewind. Use /rewind to retry the same target; no new model tasks start until it completes.');
      } catch (error) {
        throw sessionOpenError(error);
      }
    })();
    transition = operation;
    return operation.finally(() => {transition = undefined;});
  };
  const turns = async () => {
    const ledgers = await Promise.all((await owners(current.sessionId)).map(async owner => ({owner, entries: await journal.load(current.sessionId, owner)})));
    const entries = ledgers.flatMap(ledger => ledger.entries);
    // The round's own synopsis title and summary name it better than the first input does.
    const memories = new Map<string, {title: string; summary?: string | undefined}>();
    for (const ledger of ledgers) {
      try {
        for (const record of await journal.rounds(current.sessionId, ledger.owner, ledger.entries))
          if (record.memory?.source === 'model') memories.set(record.activityId, {title: record.memory.title, summary: record.memory.summary});
      } catch {}
    }
    const tasks = await journal.activeTasks(current.sessionId);
    const records = new Map(tasks.map(task => [task.activityId, {id: task.activityId, owner: task.ownerId, text: task.prompt, time: task.time}]));
    for (const entry of entries) if (entry.role === 'user' && entry.activityId)
      records.set(entry.activityId, {id: entry.activityId, owner: entry.ownerId, text: entry.text, time: records.get(entry.activityId)?.time ?? entry.time ?? 0});
    return [...records.values()].sort((a, b) => a.time - b.time).map(round => ({...round, memory: memories.get(round.id)}));
  };
  const rewind = (target: string): Promise<void> => {
    requireIdle(); requireWorkspaceIdle();
    const operation = (async () => {
      const id = current.sessionId, pending = await journal.pending(id), rounds = await turns();
      if (pending && pending.target !== target) throw new Error('Retry the unfinished rewind target first: ' + pending.target);
      const index = rounds.findIndex(round => round.id === target);
      if (!pending && index < 0) throw new Error('The rewind round is no longer valid. Select again.');
      const activities = pending?.activities ?? rounds.slice(index).map(round => round.id);
      await journal.savePending(id, {target, activities});
      const result = await tools.snapshots.restore(activities, id);
      if (!result.success) throw new Error('Rewind incomplete; the conversation branch did not advance. Restored: ' + (result.restored.join(', ') || 'none') + '\nFailed: ' + result.failed.join(', ') + '\n' + result.error + '\nFix the cause and use /rewind to retry the same target. Shell/MCP side effects are not restored.');
      await journal.fork(id, await owners(id), activities);
      await usage.flush();
      const next = await create(id);
      try {await journal.savePending(id, null);} catch (error) {await next.close(); throw error;}
      const previousId = current.sessionId;
      await current.close(); permissions.clearSession(previousId); select(next, lease);
      notice('Rewound the selected round and everything after it, including file changes.\n' + (result.restored.join('\n') || 'No file tool changes in this range') + '\nShell/MCP side effects are not restored by a file rewind.');
    })();
    transition = operation;
    return operation.finally(() => {transition = undefined;});
  };
  const recover = (sourceId: string): Promise<void> => {
    requireIdle(true);
    if (pool?.get(sourceId)) throw new InputRejected('Close the session before recovering it.');
    const operation = (async () => {
      const sourceLease = sourceId === current.sessionId ? undefined : await manager.acquire(sourceId);
      const id = randomUUID();
      let nextLease: SessionLease | undefined, next: typeof current | undefined;
      try {
        if (await journal.pending(sourceId)) throw new Error('The source session has an unfinished file rewind. Repair the original ledger and finish the rewind before recovering a branch.');
        const inspected = await Promise.all((await owners(sourceId)).map(async owner => ({owner, ...await journal.inspect(sourceId, owner)})));
        if (!inspected.some(item => item.issue)) throw new Error('The source ledger is intact. Use a normal resume.');
        nextLease = await manager.acquire(id);
        for (const {owner, entries} of inspected) {
          let activity: string | undefined, round: string | undefined;
          const rounds = await journal.rounds(sourceId, owner, entries).catch(() => []);
          // A record is keyed by the first activity of its round, so an activity that continued a round takes that round's status.
          const finish = async () => {if (activity) await journal.finish(id, owner, activity, rounds.find(item => item.activityId === (round ?? activity))?.status ?? 'cancelled');};
          for (const entry of entries) {
            if (entry.role === 'user' && entry.activityId !== activity) {await finish(); activity = entry.activityId; round = entry.roundId;}
            await journal.append({...entry, sessionId: id});
          }
          await finish();
        }
        await usage.flush();
        next = await create(id);
        await persistence.get(next)!.save();
        await manager.touch(id, 'Recovered branch: ' + sourceId);
        await manager.remember(id);
      } catch (error) {await discardCandidate(id, next, nextLease); throw error;}
      finally {await sourceLease?.release();}
      if (!pool) {
        await current.close(); await lease.release();
        permissions.clearSession(current.sessionId);
      }
      select(next, nextLease);
      notice('Recovered the intact valid prefix as a new session. The source ledger is preserved; damaged lines and everything after them are not in the new branch, and tasks will not resume automatically.');
    })();
    transition = operation;
    return operation.finally(() => {transition = undefined;});
  };
  async function resume(id: string): Promise<void> {
    requireIdle(true);
    if (pool?.get(id)) return change(id);
    const source = current;
    const surface = source.surfaces.getSnapshot();
    try {
      await manager.info(id);
      const reports = await Promise.all((await owners(id)).map(owner => journal.inspect(id, owner)));
      if (current !== source || source.surfaces.getSnapshot() !== surface) throw new InputRejected('The session view changed. Choose the session again.');
      const issue = reports.find(report => report.issue)?.issue;
      if (!issue) return await change(id);
      requireIdle(true);
      await source.surfaces.replacePicker({title: 'Ledger Diagnosis', description: id + ' · ' + issue + '. The source ledger is preserved; cancelling does not switch.', current: ''},
        async () => ({items: [{id, label: 'Recover the intact valid prefix as a new session'}]}), async selected => {assertCurrent(source); await recover(selected); return {};});
    } catch (error) {
      throw sessionOpenError(error);
    }
  }
  async function openResume(): Promise<void> {
    const source = current;
    const alternate = previousSessionId && pool?.get(previousSessionId);
    await source.surfaces.replacePicker({title: resumeTitle, description: 'Current project · Search by title or ID', current: sessionItemId(source.sessionId),
      ...(pool ? {layout: 'sessions' as const} : {}), ...(alternate ? {focus: sessionItemId(alternate.sessionId)} : {}),
      emptyText: 'No saved sessions for this project yet. Keep working; sessions are saved as you go, then use /resume again.'},
      async signal => {
        const {sessions, issues} = await manager.browse(signal);
        const pinned = pool ? await pins.read().catch(error => {
          issues.push(error.message);
          return new Set<string>();
        }) : undefined;
        return {items: sessionRows(source, sessions, pool ? [...pool.sessions()] : [], hasWork, signal, pinned), warning: issues.join('\n')};
      }, async value => {
        const [id, mode] = z.tuple([z.string(), z.union([z.literal(false), z.literal('new')])]).parse(JSON.parse(value));
        assertCurrent(source);
        if (mode === 'new') await change(id, true); else await resume(id);
        return {};
      }, {onTogglePin: async (id, pinned) => {
        assertCurrent(source);
        await pins.set(id, pinned);
      }, onRename: async (id, title) => {
        assertCurrent(source);
        await manager.rename(id, title);
      }, editLabel: 'Close session', onEdit: async value => {
        assertCurrent(source);
        const [id] = z.tuple([z.string(), z.literal(false)]).parse(JSON.parse(value));
        const target = pool?.live.get(id);
        if (!pool || !target || !target.app || target.app === source) throw new InputRejected('Select a background session.');
        await source.surfaces.replacePicker({title: 'Close Session', description: 'Discard unsent drafts and release this session. Saved history stays on disk.', current: 'cancel'},
          async () => ({items: [{id: 'cancel', label: 'Cancel'}, {id: 'close', label: 'Close session'}]}), async choice => {
            assertCurrent(source);
            if (choice === 'close') {
              requireIdle(true);
              if (!target.app || target !== pool.live.get(id) || hasWork(target.app)) throw new InputRejected('Wait for this session to finish before closing it.');
              transition = pool.closeLive(target);
              try {await transition;} finally {transition = undefined;}
            }
            await openResume(); return {};
          });
      }, deleteLabel: 'Delete session', onDelete: async value => {
        assertCurrent(source);
        requireIdle(true);
        const [id] = z.tuple([z.string(), z.boolean()]).parse(JSON.parse(value));
        if (pool?.get(id)) throw new InputRejected('Close the session before deleting it.');
        if (id === current.sessionId) throw new Error('The current session cannot be deleted. Use /new first.');
        const info = await manager.info(id), title = info?.title ?? id;
        assertCurrent(source);
        await source.surfaces.replacePicker({title: 'Delete Session', description: title + ' · ' + id + '; the record moves to the local recycle folder and project files are untouched', current: 'cancel'},
          async () => ({items: [{id: 'cancel', label: 'Cancel'}, {id: 'delete', label: 'Move to recycle folder'}]}), async choice => {
            assertCurrent(source);
            if (choice === 'delete') {
              requireIdle(true);
              if (pool?.get(id)) throw new InputRejected('Close the session before deleting it.');
              if (id === current.sessionId) throw new Error('The current session cannot be deleted. Use /new first.');
              const operation = (async () => {
                await usage.flush();
                const result = await manager.remove(id, actors.list().map(actor => actor.id));
                notice('Session moved to the recycle folder: ' + result.archive + (result.remaining.length ? '\nUncleaned records remain in the active directory: ' + result.remaining.join(', ') : ''));
              })();
              transition = operation;
              try {await operation;} finally {transition = undefined;}
            }
            await openResume(); return {};
          });
      }});
  }
  async function sessionCommand(text: string): Promise<boolean> {
    if (text === '/new') {await change(randomUUID(), true); return true;}
    if (text === '/clear') {
      const source = current;
      requireIdle();
      if (await journal.pending(current.sessionId)) throw new Error('Finish the unfinished rewind first');
      requireIdle();
      assertCurrent(source);
      current.store.clearTimeline(current.sessionId); publish();
      current.systemNotice('Conversation view cleared. Model context, history and files are unchanged.', 'command_result', DIRECTOR_ID, undefined, {presentation: 'status'});
      return true;
    }
    if (text === '/resume') {await openResume(); return true;}
    if (text.startsWith('/resume ')) {
      const id = text.slice(8).trim(); if (!id) throw new Error('Usage: /resume [session ID]');
      await resume(id);
      return true;
    }
    if (text === '/rewind') {
      requireIdle(); requireWorkspaceIdle();
      const source = current;
      await current.surfaces.openPicker({title: 'Rewind to Before Round', description: 'Undo the selected round and later conversation and file tool changes; Shell/MCP side effects are not restored', current: '', emptyText: 'No conversation rounds to rewind yet. Send a message first; rounds appear here once a task has run.'},
        async () => {
          const rounds = await turns(), pending = await journal.pending(current.sessionId);
          return {items: pending ? [{id: pending.target, label: 'Retry unfinished rewind', description: pending.target}] : rounds.map((round, index) => ({id: round.id, label: (index + 1) + '. ' + (round.memory?.title ?? round.text.replace(/\s+/g, ' ').slice(0, 100)),
            description: round.owner + (round.memory ? ' · ' + (round.memory.summary || round.text).replace(/\s+/g, ' ').slice(0, 160) : '')})).reverse()};
        }, async id => {assertCurrent(source); await rewind(id); return {};});
      return true;
    }
    throw new Error('Usage: /new, /resume [session ID], /clear or /rewind');
  }
  let initial: typeof current | undefined;
  let startupIssue: string | undefined;
  try {
    try {
      lease = await manager.acquire(sessionId);
      await manager.info(sessionId);
      await journal.pending(sessionId);
      initial = await create(sessionId);
    } catch (error) {
      await initial?.close(); await lease!?.release();
      const formatted = sessionOpenError(error);
      if (options.sessionId !== undefined || options.resume || !recent) throw formatted;
      startupIssue = 'Cannot open the recent session: ' + recent + '\n' + formatSessionOpenError(formatted) + '\nSelect another session or start a new temporary session.';
      sessionId = randomUUID(); lease = await manager.acquire(sessionId); initial = await create(sessionId);
    }
    current = initial;
    attach(current, lease);
    bind(sessionId);
    snapshot = Object.freeze({revision: 0, sessionId});
    if (persistence.get(current)!.saved) {await manager.touch(sessionId); await manager.remember(sessionId);}
    current.activate();
    for (const message of earlyNotices.splice(0)) diagnose(message);
    if (await journal.pending(sessionId)) notice('The last rewind did not finish. Use /rewind to retry; new model tasks are blocked until it completes.');
    if (startupIssue) {notice(startupIssue); await sessionCommand('/resume');}
  } catch (error) {try {await initial?.close();} finally {try {await lease!?.release();} finally {await host.close();}} throw error;}
  let closeTask: Promise<void> | undefined;
  return {
    terminal, backgroundBusy, activeSession: () => current,
    onReloadRequest(handler: (activityId: string) => string) {requestReload = handler;},
    /** A terminal host may replace its process only between tasks, including parked sessions. */
    canRestart(hasDraft: (store: SessionApplication['store']) => boolean) {
      if (!pool || closed || transition) return false;
      for (const {app, state} of pool.live.values()) {
        if (!app || state !== 'open' || hasWork(app) || tools.background.open(app.sessionId) || app.authentication.getSnapshot() || hasDraft(app.store)) return false;
      }
      return true;
    },
    getBackgroundWaiting: () => waiting.size - Number(waiting.has(current.sessionId)),
    subscribeAttention(listener: () => void) {attentionListeners.add(listener); return () => {attentionListeners.delete(listener);};},
    get sessionId() {return current.sessionId;}, get store() {return current.store;}, get ensemble() {return current.ensemble;},
    get automaJournalPath() {return current.automaJournalPath;},
    get journal() {return current.journal;}, get tools() {return tools;}, get plans() {return current.plans;}, get authentication() {return current.authentication;},
    get permissions() {return permissions;}, get extensions() {return extensions;}, get resources() {return extensions.resources;},
    get surfaces() {return current.surfaces;}, get contexts() {return current.contexts;}, sessions: manager,
    get actors() {return actors;}, get taskModels() {return current.taskModels;},
    get statusbar() {return current.statusbar;}, get notices() {return current.notices;}, get shellJobs() {return current.shellJobs;}, get anamnesis() {return current.anamnesis;},
    status: (ownerId: string) => current.status(ownerId),
    getStatusSnapshot: () => snapshot.revision + ':' + current.getStatusSnapshot(),
    subscribeStatus(listener: () => void) {
      let unsubscribeCurrent = current.subscribeStatus(listener);
      const unsubscribeSession = () => {
        unsubscribeCurrent(); unsubscribeCurrent = current.subscribeStatus(listener); listener();
      };
      listeners.add(unsubscribeSession);
      return () => {listeners.delete(unsubscribeSession); unsubscribeCurrent();};
    },
    persistSession: () => persistence.get(current)!.save(),
    isSessionPersistent: () => persistence.get(current)!.saved,
    getSessionSnapshot: () => snapshot,
    subscribeSession(listener: () => void) {listeners.add(listener); return () => {listeners.delete(listener);};},
    commandContext: () => current.commandContext(), noteDraft: () => current.noteDraft(),
    getInputQueue: (ownerId?: string) => current.getInputQueue(ownerId),
    sendPendingNow: (id: string) => current.sendPendingNow(id), discardPending: (id: string) => current.discardPending(id),
    mailbox: {
      items: (ownerId: string) => current.mailbox.items(ownerId), revision: () => snapshot.revision * 1e6 + current.mailbox.revision(),
      send: (ownerId: string, ids?: readonly string[]) => current.mailbox.send(ownerId, ids),
      subscribe(listener: () => void) {
        let unsubscribeCurrent = current.mailbox.subscribe(listener);
        const unsubscribeSession = () => {unsubscribeCurrent(); unsubscribeCurrent = current.mailbox.subscribe(listener); listener();};
        listeners.add(unsubscribeSession);
        return () => {listeners.delete(unsubscribeSession); unsubscribeCurrent();};
      },
    },
    cancel: (activityId: string, options?: {recall?: boolean}) => current.cancel(activityId, options),
    cancelTool: (callId: string) => current.cancelTool(callId),
    async submit(raw: string, source = DIRECTOR_ID, delivery: SubmitDelivery = {mode: 'queue'}): Promise<void> {
      // Serialize only the entry checks and call start; long tasks stay protected by each module's busy state.
      // The async pending read must not let a later /new overtake the previous setting save.
      const active = current, previous = entry;
      let release!: () => void;
      entry = new Promise<void>(resolve => {release = resolve;});
      await previous;
      const text = raw.trim();
      let operation: Promise<void>;
      try {
        if (closed) return;
        assertCurrent(active);
        if (transition) throw new InputRejected('The session is switching or rewinding. Wait for it to finish.');
        if (text.startsWith('/permissions ') && await journal.pending(active.sessionId)) throw new InputRejected('Session rewind is unfinished. Use /rewind to retry first.');
        if (text && !sessionQuery(text) && !/^\/(new|resume|rewind|permissions|skills)(?:\s|$)/.test(text) && await journal.pending(active.sessionId)) throw new InputRejected('Session rewind is unfinished. Use /rewind to retry first.');
        if (transition || active !== current || closed) throw new InputRejected('The session is switching or closing. Wait for it to finish.');
        if (pool && text === '/undo') {
          requireWorkspaceIdle();
          transition = active.submit(raw, source, delivery);
          operation = transition.finally(() => {transition = undefined;});
        } else if (pool && text && !text.startsWith('/')) {
          // Protect the interval before persistence and task registration have completed.
          starting.set(active, (starting.get(active) ?? 0) + 1);
          operation = active.submit(raw, source, delivery).finally(() => {
            const remaining = starting.get(active)! - 1;
            if (remaining) starting.set(active, remaining); else starting.delete(active);
          });
        } else operation = active.submit(raw, source, delivery);
      } catch (error) {await active.recordError(error, source); throw error;}
      finally {release();}
      try {
        await operation;
      } catch (error) {await active.recordError(error, source); throw error;}
      if (delivery.mode === 'queue' && text && !text.startsWith('/') && !/^@[a-z][a-z0-9_-]*$/.test(text) && persistence.get(active)!.saved) {
        // Initial registration completed before dispatch; a title update failure must not turn an accepted task into a failed submission.
        try {await manager.touch(active.sessionId, text);}
        catch (error) {await active.recordError(error, source);}
      }
    },
    close(): Promise<void> {
      closeTask ??= (async () => {
        closed = true;
        await transition?.catch(() => {});
        if (pool) return pool.shutdown();
        try {await current.close();}
        finally {
          const id = current.sessionId;
          try {await usage.flush(); permissions.clearSession(id);}
          finally {try {await lease.release();} finally {await host.close();}}
        }
      })();
      return closeTask;
    },
  };
}
