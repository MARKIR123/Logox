import {isWorking} from '../runtime/activity-status.js';
import {resolve} from 'node:path';
import type {WorkspaceSessionSummary} from '../host/contracts.js';
import type {WorkspaceHub} from '../host/workspace-hub.js';
import type {SessionApplication} from '../project-host.js';
import type {PickerItem} from '../runtime/command-surface.js';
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

/** The left pane is synchronous. Only the selected project's preview reads its catalog. */
export async function openWorkspaceBrowser(options: BrowserOptions) {
  const {hub, source, current, selected, assertCurrent, hasWork} = options;
  const {surfaces} = source;
  const snapshot = () => hub.getSnapshot().workspaces;
  const picker = () => {
    assertCurrent();
    const state = surfaces.getSnapshot();
    if (state?.kind !== 'picker' || !state.browser) throw new InputRejected('Session browser closed.');
    return state;
  };
  const selectedKey = () => picker().browser!.selected;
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
    const sessions = await hub.sessions(key, {signal, onChange: rows => {
      signal.throwIfAborted();
      surfaces.refreshPreview(key, rowsFor(key, rows));
    }});
    signal.throwIfAborted();
    return rowsFor(key, sessions);
  }
  function rowsFor(key: string, sessions: readonly WorkspaceSessionSummary[]) {
    const workspace = snapshot().find(row => row.key === key)!;
    const items = sessions.map((row): PickerItem => {
      const unavailable = row.state === 'closing' || row.state === 'opening';
      return update({id: token(key, row.id), detail: row.id,
        disabled: !workspace.path || workspace.state === 'missing' || unavailable,
        deletable: !!workspace.path && row.state === 'available',
        label: row.persistent || row.title !== 'New session' ? row.title : 'Temporary session · ' + row.id.slice(0, 8),
        session: {workspaceKey: key, state: 'history', pinned: row.pinned, updated: row.updated, created: row.created}});
    });
    if (workspace.state === 'registered') items.push({id: token(key), label: '+ New session in ' + workspace.name,
      session: {workspaceKey: key, state: 'new'}});
    return items;
  }
  async function confirm(value: string, action: 'close' | 'delete') {
    const item = picker().items.find(i => i.id === value), key = item?.session?.workspaceKey, id = item?.detail;
    if (!key || !id) return;
    const close = action === 'close';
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
      await openWorkspaceBrowser({...options, selected: key});
      return {};
    });
  }
  const cached = hub.cachedSessions(selected);
  await surfaces.replacePicker({title: resumeTitle, items: cached ? rowsFor(selected, cached) : [], description: 'Search by title or ID', layout: 'sessions',
    current: token(current, source.sessionId), browser: {workspaces: snapshot(), current, selected, loading: !cached}},
  signal => {
    const id = picker().id;
    const refresh = () => surfaces.refreshWorkspaces(id, snapshot(), update);
    signal.addEventListener('abort', hub.subscribe(refresh), {once: true});
  }, async value => {
    const item = picker().items.find(row => row.id === value);
    if (item?.session?.workspaceKey) await options.open(item.session.workspaceKey, item.detail);
    return {};
  }, {
    previewWorkspace,
    async addWorkspace(path) {
      assertCurrent();
      const entry = await hub.addWorkspace(resolve(source.projectRoot, path));
      surfaces.refreshWorkspaces(picker().id, snapshot(), update);
      return entry;
    },
    async pinWorkspace(key, pinned) {
      assertCurrent();
      await hub.pinWorkspace(key, pinned);
      surfaces.refreshWorkspaces(picker().id, snapshot(), update);
    },
    async stopSession(key, id) {assertCurrent(); await hub.stopSession(key, id);},
    onTogglePin: (id, pinned) => hub.pinSession(selectedKey(), id, pinned),
    onRename: (id, title) => hub.renameSession(selectedKey(), id, title),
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
