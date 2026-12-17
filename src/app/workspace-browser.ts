import {isWorking} from '../runtime/activity-status.js';
import type {WorkspaceSessionSummary} from '../host/contracts.js';
import type {WorkspaceHub} from '../host/workspace-hub.js';
import type {SessionApplication} from '../project-host.js';
import {ALL_WORKSPACES, type PickerItem, type WorkspaceRow} from '../runtime/command-surface.js';
import {InputRejected} from '../runtime/input-rejected.js';
import {resumeTitle} from './session-browser.js';

interface BrowserOptions {
  hub: WorkspaceHub;
  source: SessionApplication;
  current: string;
  selected: string;
  assertCurrent(): void;
  hasWork(app: SessionApplication): boolean;
  open(key: string, id?: string): Promise<void>;
  close(key: string, id: string): Promise<void>;
}
const token = (key: string, id?: string) => JSON.stringify([id ?? '', id ? false : 'new', key]);

/** Read at most four project catalogs at once, including deferred cache revalidation. */
async function browseProjects(keys: readonly string[], signal: AbortSignal, read: (key: string) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(4, keys.length)}, async () => {
    while (next < keys.length) {
      signal.throwIfAborted();
      await read(keys[next++]!);
    }
  }));
  signal.throwIfAborted();
}

/** The left pane is synchronous. A preview never activates a host. */
export async function openWorkspaceBrowser(options: BrowserOptions) {
  const {hub, source, current, assertCurrent, hasWork} = options;
  const {surfaces} = source;
  const snapshot = (): readonly WorkspaceRow[] => {
    const rows = hub.getSnapshot().workspaces;
    const all: WorkspaceRow = {key: ALL_WORKSPACES, name: 'All workspaces', state: 'all', pinned: false, host: 'cold',
      running: rows.reduce((n, w) => n + w.running, 0), waiting: rows.reduce((n, w) => n + w.waiting, 0)};
    return [all, ...rows.map(row => {
      const disabledReason = row.state === 'missing' ? 'Missing project directory' :
        !row.path ? 'History only (unknown path)' : row.host === 'closing' ? 'Workspace closing…' : undefined;
      return disabledReason ? {...row, disabledReason} : row;
    })];
  };
  const workspaces = snapshot();
  const initial = workspaces.find(row => row.key === options.selected) ?? workspaces[0]!;
  const selected = initial.key;
  const picker = () => {
    assertCurrent();
    const state = surfaces.getSnapshot();
    if (state?.kind !== 'picker' || !state.browser) throw new InputRejected('Session browser closed.');
    return state;
  };
  function update(item: PickerItem): PickerItem {
    const key = item.session?.workspaceKey;
    const app = key && item.detail && hub.application(key, item.detail);
    if (!app) return item;
    const pending = app.store.getSnapshot().interactions.find(i => i.status === 'pending');
    const running = hasWork(app) || app.store.getSnapshot().activities.some(activity => isWorking(activity.status));
    const state = pending ? pending.kind === 'permission' ? 'approval' : 'question' : running ? 'running' : 'open';
    const editable = app !== source && !running;
    if (item.session?.state === state && item.editable === editable && item.session.running === running) return item;
    const description = {approval: 'Needs approval', question: 'Needs input', running: 'Running', open: 'Open'}[state];
    return {...item, editable, deletable: false, description: (app === source ? 'Current · ' : '') + description,
      session: {...item.session, state, running}};
  }
  async function previewWorkspace(key: string, signal: AbortSignal) {
    const projects = snapshot();
    if (key !== ALL_WORKSPACES) {
      const workspace = projects.find(row => row.key === key)!;
      const sessions = await hub.sessions(key, {signal, onChange: rows => {
        signal.throwIfAborted();
        surfaces.refreshPreview(key, rowsFor(workspace, rows));
      }});
      signal.throwIfAborted();
      return rowsFor(workspace, sessions);
    }

    const rows = new Map<string, PickerItem[]>(), refreshes = new Map<string, () => Promise<void>>();
    const projectsByKey = new Map(projects.filter(w => w.state !== 'missing' && w.state !== 'all').map(w => [w.key, w]));
    const merged = () => [...rows.values()].flat().sort((a, b) =>
      (b.session?.updated ?? 0) - (a.session?.updated ?? 0) || a.id.localeCompare(b.id));
    let scheduled = false;
    await browseProjects([...projectsByKey.keys()], signal, async project => {
      const workspace = projectsByKey.get(project)!;
      const sessions = await hub.sessions(project, {signal, scheduleRefresh: refresh => refreshes.set(project, refresh),
        onChange: fresh => {
          signal.throwIfAborted();
          // Preserve edits and live badges on projects that did not revalidate.
          if (!scheduled) {
            rows.clear();
            for (const item of picker().items) {
              const owner = item.session!.workspaceKey!;
              if (!rows.has(owner)) rows.set(owner, []);
              rows.get(owner)!.push(item);
            }
          }
          rows.set(project, rowsFor(workspace, fresh, true));
          if (scheduled) return;
          scheduled = true;
          setImmediate(() => {
            scheduled = false;
            if (!signal.aborted) surfaces.refreshPreview(key, merged());
          });
        }});
      rows.set(project, rowsFor(workspace, sessions, true));
    });
    if (refreshes.size) setImmediate(() => {
      void browseProjects([...refreshes.keys()], signal, project => refreshes.get(project)!()).catch(() => {});
    });
    return merged();
  }
  function rowsFor(workspace: WorkspaceRow, sessions: readonly WorkspaceSessionSummary[], global = false) {
    const {key} = workspace;
    const items = sessions.map((row): PickerItem => {
      const disabledReason = workspace.disabledReason ?? (row.state === 'closing' ? 'Session closing…' :
        row.state === 'opening' ? 'Session opening…' : undefined);
      return update({id: token(key, row.id), detail: row.id, disabled: !!disabledReason, disabledReason,
        deletable: !disabledReason && row.state === 'available',
        label: row.persistent || row.title !== 'New session' ? row.title : 'Temporary session · ' + row.id.slice(0, 8),
        session: {workspaceKey: key, ...(global ? {workspaceName: workspace.name} : {}),
          state: 'history', pinned: row.pinned, updated: row.updated, created: row.created}});
    });
    if (!global && workspace.state === 'registered' && !workspace.disabledReason)
      items.push({id: token(key), label: '+ New session in ' + workspace.name, session: {workspaceKey: key, state: 'new'}});
    return items;
  }
  async function confirm(value: string, action: 'close' | 'delete') {
    const item = picker().items.find(i => i.id === value), key = item?.session?.workspaceKey, id = item?.detail;
    if (!key || !id) return;
    const close = action === 'close', previous = picker().browser!.selected;
    await surfaces.replacePicker({title: close ? 'Close Session' : 'Delete Session', current: 'cancel',
      description: close ? 'Discard unsent drafts and release this session. Saved history stays on disk.' :
        item.label + ' · ' + id + '. The record moves to the local recycle folder. Project files are untouched.'},
    async () => ({items: [{id: 'cancel', label: 'Cancel'}, {id: action, label: close ? 'Close session' : 'Move to recycle folder'}]}),
    async choice => {
      assertCurrent();
      if (choice === action) {
        if (close) await options.close(key, id);
        else {
          if (hub.session(key, id)) throw new InputRejected('Close the session before deleting it.');
          await hub.deleteSession(key, id);
        }
      }
      await openWorkspaceBrowser({...options, selected: previous});
      return {};
    });
  }
  const cached = selected === ALL_WORKSPACES ? undefined : hub.cachedSessions(selected);
  await surfaces.replacePicker({title: resumeTitle, items: cached ? rowsFor(initial, cached) : [], description: 'Search by title or ID', layout: 'sessions',
    current: token(current, source.sessionId), browser: {workspaces, current, selected, loading: !cached}},
  signal => {
    const id = picker().id;
    const refresh = () => surfaces.refreshWorkspaces(id, snapshot(), update);
    signal.addEventListener('abort', hub.subscribe(refresh), {once: true});
  }, async value => {
    const item = picker().items.find(row => row.id === value);
    const key = item?.session?.workspaceKey;
    if (key) await options.open(key, item.detail ?? hub.blankSession(key)?.id);
    return {};
  }, {
    previewWorkspace,
    async addWorkspace(path) {
      assertCurrent();
      const entry = await hub.addWorkspace(path);
      surfaces.refreshWorkspaces(picker().id, snapshot(), update);
      return entry;
    },
    async pinWorkspace(key, pinned) {
      assertCurrent();
      await hub.pinWorkspace(key, pinned);
      surfaces.refreshWorkspaces(picker().id, snapshot(), update);
    },
    async manageWorkspace(key, action) {
      assertCurrent();
      if ('rename' in action) await hub.renameWorkspace(key, action.rename.trim());
      else if ('hide' in action) await hub.hideWorkspace(key);
      else await hub.closeWorkspace(key);
      return snapshot();
    },
    async stopSession(key, id) {assertCurrent(); await hub.stopSession(key, id);},
    onTogglePin: (key, id, pinned) => hub.pinSession(key, id, pinned),
    onRename: (key, id, title) => hub.renameSession(key, id, title),
    editLabel: 'Close session', onEdit: value => confirm(value, 'close'),
    deleteLabel: 'Delete session', onDelete: value => confirm(value, 'delete'),
  });
  const state = surfaces.getSnapshot();
  if (state?.kind !== 'picker' || !state.browser) return;
  await new Promise<void>(resolve => setImmediate(resolve));
  const now = surfaces.getSnapshot();
  if (now?.kind === 'picker' && now.id === state.id && now.browser?.selected === selected)
    await surfaces.previewWorkspace(state.id, selected, true);
}
