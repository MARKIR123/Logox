import {formatSessionOpenError, resumeTitle, sessionItemId, sessionRows} from './app/session-browser.js';
import {createWorkspaceHub} from './host/workspace-hub.js';
import {workspaceDataDir} from './config/project-data.js';
import {SessionManager} from './store/sessions.js';
import {sessionPersistence} from './app/session-pool.js';
import {sessionQuery} from './runtime/session-query.js';
import {DIRECTOR_ID} from './runtime/director-id.js';
import {InputRejected} from './runtime/input-rejected.js';
import {randomUUID} from 'node:crypto';
import type {Message} from './runtime/contracts.js';
import {validAttachments, pastedImageFile} from './context/images.js';
import {z} from 'zod';
import type {SessionLease} from './store/sessions.js';
import {openWorkspaceBrowser} from './app/workspace-browser.js';
import {ProjectHost, type SessionApplication} from './project-host.js';
import type {createSessionApplication, ApplicationOptions, SubmitDelivery} from './application.js';

export interface MessageRewindPreview {
  readonly sessionId: string;
  readonly messageId: string;
  readonly activityId: string;
  readonly ownerId: string;
  readonly text: string;
  readonly attachments: NonNullable<Message['attachments']>;
  readonly rounds: number;
  readonly files: readonly string[];
}

/** Project services stay stable; the session runtime is replaced as a whole once the candidate loads successfully. */
export async function createManagedApplication(options: ApplicationOptions, createSession: typeof createSessionApplication, terminal = false) {
  // Single-session callers replace the runtime. The terminal only changes focus.
  let current: SessionApplication, host: ProjectHost, lease: SessionLease;
  let focus = {workspaceKey: '', sessionId: ''};
  let draftCheck = (_key: string, _id: string) => false;
  let resetView = (_key: string, _id: string) => {};
  let forgetView = (_key: string, _id: string) => {};
  let requestReload: ((activityId: string) => string) | undefined;
  const waiting = new Set<string>(), attentionListeners = new Set<() => void>();
  const identity = (key: string, id: string) => key + '\0' + id;
  const starting = new Map<SessionApplication, number>();
  const {cwd, sessionId: requested, resume: resumeRecent, extensions: _extensions, dataDir: _data, ...sharedOptions} = options;
  const hub: import('./host/workspace-hub.js').WorkspaceHub | undefined = terminal ? await createWorkspaceHub({...sharedOptions,
    foregroundKey: () => focus.workspaceKey,
    hasDraft: (key, id) => draftCheck(key, id) || starting.has(hub!.application(key, id)!),
    terminalBindings(key, project) {
      const notices = [...project.notices];
      project.noticeSink = text => {
        if (focus.workspaceKey === key && current) current.systemNotice(text);
        else notices.push(text);
      };
      return {
        command(app, text) {assertCurrent(app); return sessionCommand(text);},
        reload(app, activity) {
          assertCurrent(app);
          if (!requestReload) throw new Error('Reload requires a terminal launch host.');
          return requestReload(activity);
        },
        attach(app) {
          for (const message of notices.splice(0)) app.systemNotice(message);
          const token = identity(key, app.sessionId);
          const update = () => {
            const pending = app.store.getSnapshot().interactions.some(item => item.status === 'pending');
            if (pending === waiting.has(token)) return;
            if (pending) waiting.add(token); else waiting.delete(token);
            if (app !== current) for (const notify of attentionListeners) notify();
          };
          update();
          const stop = app.store.subscribeTo(['interactions'], update);
          return () => {stop(); waiting.delete(token);};
        },
      };
    },
  }) : undefined;
  const activeSession = () => hub?.application(focus.workspaceKey, focus.sessionId) ?? current;
  const project = () => hub?.project(focus.workspaceKey) ?? host;
  const owners = (id: string) => host.owners(id);
  const earlyNotices: string[] = [];
  const diagnose = (text: string) => {if (current) current.systemNotice(text); else earlyNotices.push(text);};
  let closed = false, transition: Promise<void> | undefined;
  const restartBlocker = (hasDraft = draftCheck): string | undefined => {
    if (!hub || closed) return 'terminal unavailable';
    if (transition) return 'session change in progress';
    if (starting.size) return 'a submission is starting';
    return hub.restartBlocker(hasDraft);
  };
  let entry: Promise<void> = Promise.resolve();
  let snapshot = Object.freeze({revision: 0 as number, ...focus});
  const listeners = new Set<() => void>();
  const publish = () => {snapshot = Object.freeze({revision: snapshot.revision + 1, ...focus}); for (const listener of listeners) listener();};
  const notice = (text: string) => current.systemNotice(text);
  const assertCurrent = (source: SessionApplication) => {
    if (closed || source !== current) throw new InputRejected('The session view changed. Choose the session again.');
  };
  const hasWork = (app: SessionApplication) => starting.has(app) || app.isBusy() || app.shellJobs.running() > 0 || app.shellJobs.undelivered() > 0 ||
    app.store.getSnapshot().pending.length > 0 || app.store.getSnapshot().interactions.some(item => item.status === 'pending');
  function backgroundBusy() {
    if (hub) for (const app of hub.applications()) if (app !== current && hasWork(app)) return true;
    return false;
  }
  const requireWorkspaceIdle = () => {
    if (hub && [...hub.applications(focus.workspaceKey)].some(hasWork)) throw new InputRejected('Wait for tasks and jobs in all sessions before restoring files.');
  };
  const requireIdle = (switching = false) => {
    if (closed) throw new Error('Application is closed');
    if (transition || (switching && hub ? current.isChanging() : current.isBusy())) throw new InputRejected('Tasks are running. Cancel or wait for completion before switching sessions or rewinding.');
    if (current.authentication.getSnapshot()) throw new InputRejected('Complete or cancel the login first');
  };
  const persistence = new WeakMap<SessionApplication, Awaited<ReturnType<typeof sessionPersistence>>>();
  const create = async (id: string) => {
    const state = await sessionPersistence(host, id);
    const application: SessionApplication = await host.createSession({sessionId: id, sessionCommand: text => {
      assertCurrent(application);
      return sessionCommand(text);
    }, beforeTask: () => state.save(), isPersistent: () => state.saved});
    persistence.set(application, state);
    return application;
  };
  function select(next: SessionApplication, nextLease: SessionLease) {
    current = next; lease = nextLease;
    host.permissions.bindSession(next.sessionId);
    host.extensions.mcp.bindSession(next.sessionId);
    focus = {...focus, sessionId: next.sessionId};
    current.activate(); publish();
  }
  const sessionOpenError = (error: unknown): unknown => {
    let cause = error;
    while (cause instanceof Error && cause.cause && !(cause instanceof z.ZodError)) cause = cause.cause;
    return cause instanceof z.ZodError ? new Error(formatSessionOpenError(cause), {cause: error}) : error;
  };
  async function focusSession(key: string, id?: string, create = false) {
    if (!hub) throw new InputRejected('Workspace switching requires a terminal.');
    const existing = !create && id ? hub.session(key, id) : undefined;
    if (existing && key === focus.workspaceKey && id === focus.sessionId) return;
    const handle = existing ?? (create || !id ? await hub.createSession(key, id) : await hub.openSession(key, id));
    host = hub.project(key)!;
    focus = {workspaceKey: key, sessionId: handle.id};
    current = hub.application(key, handle.id)!;
    hub.setForeground(key, handle.id);
    publish();
    if (existing) hub.rememberFocus(key, handle.id);
  }
  const change = (id: string | undefined, fresh = false, key = focus.workspaceKey): Promise<void> => {
    requireIdle(true);
    const operation = (async () => {
      if (hub) return focusSession(key, fresh ? undefined : id);
      if (!id) throw new Error('No session to resume');
      if (!fresh && !await host.hasHistory(id)) throw new Error('No session for this project: ' + id);
      const same = id === current.sessionId;
      let nextLease: SessionLease | undefined, next: typeof current | undefined;
      try {
        nextLease = same ? lease : await host.manager.acquire(id);
        await host.usage.flush();
        next = await create(id);
        if (next.isPersistent()) {await host.manager.touch(id); await host.manager.remember(id);}
      } catch (error) {
        await next?.close();
        if (!same) await nextLease?.release();
        throw error;
      }
      await current.close();
      if (!same) await lease.release();
      host.permissions.clearSession(current.sessionId);
      select(next, nextLease);
      if (await host.journal.pending(id)) notice('This session has an unfinished rewind. Use /rewind to retry the same target; no new model tasks start until it completes.');
    })().catch(error => {throw sessionOpenError(error);});
    transition = operation;
    return operation.finally(() => {transition = undefined;});
  };
  const turns = async () => {
    const {journal} = host;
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
  const stale = () => new InputRejected('The rewind selection changed. Preview the message again.');
  type Selection = {session: typeof snapshot; activities: string[]; revision: string; preview: MessageRewindPreview};
  const selections = new WeakMap<MessageRewindPreview, Selection>();
  function original(messageId: string) {
    const {messages} = current.store.getSnapshot();
    const message = messages.find(item => item.id === messageId);
    if (!message?.activityId || message.sessionId !== current.sessionId || message.role !== 'user' || message.inputKind !== 'human' ||
        message.source === 'steered' || messages.find(item => item.activityId === message.activityId && item.role === 'user') !== message)
      throw new InputRejected('Choose the original human message at the start of a round.');
    const dir = current.ensemble.deliveries.pastedImages;
    const attachments = validAttachments(message.text, message.attachments).filter(ref => dir && pastedImageFile(dir, ref.number));
    return {sessionId: message.sessionId, messageId, activityId: message.activityId, ownerId: message.ownerId, text: message.text, attachments};
  }
  const requireSelectionIdle = () => {
    requireWorkspaceIdle();
    if (hasWork(current)) throw new InputRejected('Finish queued tasks and jobs before rewinding.');
  };
  async function previewMessageRewind(messageId: string): Promise<MessageRewindPreview> {
    requireIdle(); requireSelectionIdle();
    const session = snapshot, input = original(messageId), {journal, tools} = host;
    if (await journal.pending(input.sessionId)) throw new InputRejected('Finish the unfinished rewind with /rewind first.');
    if (session !== snapshot) throw stale();
    const rounds = await turns();
    const index = rounds.findIndex(round => round.id === input.activityId && round.owner === input.ownerId);
    if (index < 0 || session !== snapshot) throw stale();
    const activities = rounds.slice(index).map(round => round.id);
    const {files, revision} = await tools.snapshots.previewRestore(activities, input.sessionId);
    requireIdle(); requireSelectionIdle();
    if (session !== snapshot) throw stale();
    const preview = Object.freeze({...input, attachments: Object.freeze(input.attachments), rounds: activities.length, files: Object.freeze(files)});
    selections.set(preview, {session, activities, revision, preview});
    return preview;
  }
  async function confirmMessageRewind(preview: MessageRewindPreview, onSuccess?: () => void): Promise<void> {
    const selection = selections.get(preview);
    selections.delete(preview);
    if (!selection || selection.session !== snapshot) throw stale();
    requireSelectionIdle();
    await rewind(preview.activityId, selection, onSuccess);
  }
  const rewind = (target: string, selection?: Selection, onSuccess?: () => void): Promise<void> => {
    requireIdle(); requireWorkspaceIdle();
    const {journal, tools, usage, permissions} = host;
    const operation = (async () => {
      const id = current.sessionId, pending = await journal.pending(id), rounds = await turns();
      if (pending && pending.target !== target) throw new Error('Retry the unfinished rewind target first: ' + pending.target);
      const index = rounds.findIndex(round => round.id === target);
      if (!pending && index < 0) throw new Error('The rewind round is no longer valid. Select again.');
      const activities = pending?.activities ?? rounds.slice(index).map(round => round.id);
      const begin = () => journal.savePending(id, {target, activities});
      if (!selection) await begin();
      const result = await tools.snapshots.restore(activities, id, selection ? async revision => {
        requireSelectionIdle();
        const input = original(selection.preview.messageId);
        if (closed || pending || current.authentication.getSnapshot() || selection.session !== snapshot || revision !== selection.revision ||
            JSON.stringify(input.attachments) !== JSON.stringify(selection.preview.attachments) || activities.length !== selection.activities.length ||
            activities.some((activity, i) => activity !== selection.activities[i])) throw stale();
        await begin();
      } : undefined);
      if (!result.success) throw new Error('Rewind incomplete; the conversation branch did not advance. Restored: ' + (result.restored.join(', ') || 'none') + '\nFailed: ' + result.failed.join(', ') + '\n' + result.error + '\nFix the cause and use /rewind to retry the same target. Shell/MCP side effects are not restored.');
      await journal.fork(id, await owners(id), activities);
      await usage.flush();
      if (hub) {
        await hub.rebuildSession(focus.workspaceKey, id, () => journal.savePending(id, null));
        resetView(focus.workspaceKey, id);
        current = hub.application(focus.workspaceKey, id)!;
        try {onSuccess?.();} finally {publish();}
      } else {
        const next = await create(id);
        try {await journal.savePending(id, null);} catch (error) {await next.close(); throw error;}
        await current.close(); permissions.clearSession(id); select(next, lease);
        onSuccess?.();
      }
      notice('Rewound the selected round and everything after it, including file changes.\n' + (result.restored.join('\n') || 'No file tool changes in this range') + '\nShell/MCP side effects are not restored by a file rewind.');
    })();
    transition = operation;
    return operation.finally(() => {transition = undefined;});
  };
  const recover = (sourceId: string): Promise<void> => {
    requireIdle(true);
    const {manager, journal, usage, permissions} = host;
    if (hub?.session(focus.workspaceKey, sourceId)) throw new InputRejected('Close the session before recovering it.');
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
        if (hub) {
          await nextLease.release();
          nextLease = undefined;
          await focusSession(focus.workspaceKey, id, true);
          await hub.persistSession(focus.workspaceKey, id);
        } else {
          next = await create(id);
          await persistence.get(next)!.save();
        }
        await manager.touch(id, 'Recovered branch: ' + sourceId);
        await manager.remember(id);
      } catch (error) {await next?.close(); await nextLease?.release(); throw error;}
      finally {await sourceLease?.release();}
      if (!hub) {
        await current.close(); await lease.release();
        permissions.clearSession(current.sessionId);
        select(next!, nextLease!);
      }
      notice('Recovered the intact valid prefix as a new session. The source ledger is preserved; damaged lines and everything after them are not in the new branch, and tasks will not resume automatically.');
    })();
    transition = operation;
    return operation.finally(() => {transition = undefined;});
  };
  async function resume(id: string): Promise<void> {
    requireIdle(true);
    const {manager, journal} = host;
    if (hub?.session(focus.workspaceKey, id)) return change(id);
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
    const {manager, usage, actors} = host;
    if (hub) return openWorkspaceBrowser({hub, source, current: focus.workspaceKey, selected: focus.workspaceKey,
      assertCurrent: () => assertCurrent(source), hasWork,
      open: (key, id) => id && key === focus.workspaceKey ? resume(id) : change(id, !id, key),
      async close(key, id) {
        requireIdle(true);
        const target = hub.application(key, id);
        if (!target || target === source || hasWork(target)) throw new InputRejected('Select an idle background session.');
        transition = hub.closeSession(key, id).then(() => forgetView(key, id));
        try {await transition;} finally {transition = undefined;}
      },
    });
    await source.surfaces.replacePicker({title: resumeTitle, description: 'Current project · Search by title or ID', current: sessionItemId(source.sessionId),
      emptyText: 'No saved sessions for this project yet. Keep working; sessions are saved as you go, then use /resume again.'},
      async signal => {
        const {sessions, issues} = await manager.browse(signal);
        return {items: sessionRows(source, sessions), warning: issues.join('\n')};
      }, async value => {
        const [id, mode] = z.tuple([z.string(), z.union([z.literal(false), z.literal('new')])]).parse(JSON.parse(value));
        assertCurrent(source);
        if (mode === 'new') await change(id, true); else await resume(id);
        return {};
      }, {deleteLabel: 'Delete session', onDelete: async value => {
        assertCurrent(source);
        requireIdle(true);
        const [id] = z.tuple([z.string(), z.boolean()]).parse(JSON.parse(value));
        if (id === current.sessionId) throw new Error('The current session cannot be deleted. Use /new first.');
        const info = await manager.info(id), title = info?.title ?? id;
        assertCurrent(source);
        await source.surfaces.replacePicker({title: 'Delete Session', description: title + ' · ' + id + '; the record moves to the local recycle folder and project files are untouched', current: 'cancel'},
          async () => ({items: [{id: 'cancel', label: 'Cancel'}, {id: 'delete', label: 'Move to recycle folder'}]}), async choice => {
            assertCurrent(source);
            if (choice === 'delete') {
              requireIdle(true);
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
    const {journal} = host;
    if (text === '/new') {await change(randomUUID(), true); return true;}
    if (text === '/clear') {
      const source = current;
      requireIdle();
      if (await journal.pending(current.sessionId)) throw new Error('Finish the unfinished rewind first');
      requireIdle();
      assertCurrent(source);
      current.store.clearTimeline(current.sessionId);
      resetView(focus.workspaceKey, current.sessionId);
      publish();
      current.systemNotice('Conversation view cleared. Model context, history and files are unchanged.', 'command_result', DIRECTOR_ID, undefined, {presentation: 'status'});
      return true;
    }
    if (/^\/rename(?:\s|$)/.test(text)) {
      const source = current, {sessionId: id} = source, key = focus.workspaceKey;
      const state = persistence.get(source);
      const title = (await host.manager.info(id))?.title ?? hub?.sessionTitle(key, id) ?? state?.pendingTitle ?? 'New session';
      assertCurrent(source);
      await source.surfaces.openPicker({layout: 'rename', title: 'Rename session', current: title, description: text.slice(7).trim()},
        () => {}, async value => {
          assertCurrent(source);
          const next = value.trim().replace(/\s+/g, ' ');
          if (!next || next === title) throw new InputRejected('Enter a different title.');
          if (next.length > 100) throw new InputRejected('A session title is limited to 100 characters');
          if (hub) await hub.renameSession(key, id, next);
          else if (state && !state.saved) state.pendingTitle = next;
          else await host.manager.rename(id, next);
          return {};
        });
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
    throw new Error('Usage: /new, /resume [session ID], /rename [new title], /clear or /rewind');
  }
  let initial: typeof current | undefined;
  try {
    let manager: SessionManager;
    if (hub) {
      const workspace = await hub.addWorkspace(cwd);
      focus.workspaceKey = workspace.key;
      manager = SessionManager.forData(workspaceDataDir(workspace.key, hub.shared.home), workspace.path!);
    } else {
      host = await ProjectHost.open(options, createSession);
      manager = host.manager;
      earlyNotices.push(...host.notices);
      host.noticeSink = diagnose;
    }
    // Logox opens on its start page; the last session is one key away there. `--resume` skips it.
    const sessionId = requested?.trim() ?? (resumeRecent ? await manager.recent() : randomUUID());
    if (!sessionId) throw new Error('No session to resume');
    const start = async (id: string) => {
      if (hub) return focusSession(focus.workspaceKey, id, true);
      host.permissions.bindSession(id);
      host.extensions.mcp.bindSession(id);
      lease = await manager.acquire(id);
      await manager.info(id);
      await host.journal.pending(id);
      initial = await create(id);
      if (initial.isPersistent()) {await manager.touch(id); await manager.remember(id);}
      select(initial, lease);
    };
    try {await start(sessionId);}
    catch (error) {throw sessionOpenError(error);}
    for (const message of earlyNotices.splice(0)) diagnose(message);
    if (!hub && await host!.journal.pending(sessionId)) notice('The last rewind did not finish. Use /rewind to retry; new model tasks are blocked until it completes.');
  } catch (error) {
    if (hub) await hub.shutdown();
    else try {await initial?.close();} finally {try {await lease!?.release();} finally {await host!?.close();}}
    throw error;
  }
  let closeTask: Promise<void> | undefined;
  return {
    terminal, backgroundBusy, activeSession, workspaceHub: hub, openWorkspaceBrowser: openResume,
    async openRecent(view: typeof snapshot, id: string) {
      if (view !== snapshot) throw new InputRejected('The session view changed. Choose the session again.');
      assertCurrent(activeSession());
      if (!hub || !current.startRecent?.some(row => row.sessionId === id)) throw new InputRejected('Choose a recent session from this project.');
      await resume(id);
    },
    previewMessageRewind, confirmMessageRewind,
    get projectRoot() {return hub?.session(focus.workspaceKey, focus.sessionId)?.projectRoot ?? current.projectRoot;},
    switchWorkspace: (key: string, id?: string) => change(id, !id, key),
    bindViews(check: typeof draftCheck, forget: typeof forgetView, reset: typeof resetView) {draftCheck = check; forgetView = forget; resetView = reset;},
    onReloadRequest(handler: (activityId: string) => string) {requestReload = handler;},
    /** A terminal host may replace its process only between tasks, including parked sessions. */
    restartBlocker,
    canRestart: (hasDraft = draftCheck) => !restartBlocker(hasDraft),
    getBackgroundWaiting: () => waiting.size - Number(waiting.has(identity(focus.workspaceKey, focus.sessionId))),
    subscribeAttention(listener: () => void) {attentionListeners.add(listener); return () => {attentionListeners.delete(listener);};},
    get sessionId() {return current.sessionId;}, get store() {return current.store;}, get ensemble() {return current.ensemble;},
    get automaJournalPath() {return current.automaJournalPath;},
    get journal() {return current.journal;}, get tools() {return project().tools;}, get plans() {return current.plans;}, get authentication() {return current.authentication;},
    get permissions() {return project().permissions;}, get extensions() {return project().extensions;}, get resources() {return project().extensions.resources;},
    get surfaces() {return current.surfaces;}, get contexts() {return current.contexts;}, get sessions() {return project().manager;},
    get actors() {return project().actors;}, get taskModels() {return current.taskModels;},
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
    persistSession: async () => {
      if (hub) return hub.persistSession(focus.workspaceKey, focus.sessionId);
      const app = current;
      await persistence.get(app)!.save();
      await app.authentication.accounts?.persist();
    },
    isSessionPersistent: () => current.isPersistent(),
    getSessionSnapshot: () => snapshot,
    subscribeSession(listener: () => void) {listeners.add(listener); return () => {listeners.delete(listener);};},
    commandContext: (actorId?: string) => current.commandContext(actorId), noteDraft: () => current.noteDraft(),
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
      const active = current, previous = entry, {manager, journal} = host, key = focus.workspaceKey;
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
        if (hub && text === '/undo') {
          requireWorkspaceIdle();
          transition = active.submit(raw, source, delivery);
          operation = transition.finally(() => {transition = undefined;});
        } else if (hub && text && !text.startsWith('/')) {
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
      if (delivery.mode === 'queue' && text && !text.startsWith('/') && !/^@[a-z][a-z0-9_-]*$/.test(text) && active.isPersistent()) {
        // Initial registration completed before dispatch; a title update failure must not turn an accepted task into a failed submission.
        try {
          if (hub) await hub.touchSession(key, active.sessionId, text);
          else await manager.touch(active.sessionId, text);
        }
        catch (error) {await active.recordError(error, source);}
      }
    },
    close(): Promise<void> {
      closeTask ??= (async () => {
        closed = true;
        await transition?.catch(() => {});
        if (hub) return hub.shutdown();
        const {usage, permissions} = host;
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
