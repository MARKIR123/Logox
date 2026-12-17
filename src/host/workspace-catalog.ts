import {readdir, stat} from 'node:fs/promises';
import {basename, dirname, join, sep} from 'node:path';
import {workspaceDataDir} from '../config/project-data.js';
import {SessionManager} from '../store/sessions.js';
import {SessionPins} from '../store/session-pins.js';
import {workspaceKeySchema, WorkspaceHubError, type WorkspaceSummary, type WorkspaceSessionSummary} from './contracts.js';
import {recover, WorkspaceRegistry} from './workspace-registry.js';

type Browse = {signal?: AbortSignal};
type Rows = readonly WorkspaceSessionSummary[];
export type BrowseSessions = Browse & {onChange?: (rows: Rows) => void;
  /** A multi-project preview shares its I/O limit with background refreshes. */
  scheduleRefresh?: (read: () => Promise<void>) => void};
type Project = Pick<WorkspaceSummary, 'key' | 'path'>;
const cold = {host: 'cold', open: 0, running: 0, waiting: 0, backgroundJobs: 0} as const;

async function inspect(entry: WorkspaceSummary, signal?: AbortSignal): Promise<WorkspaceSummary> {
  signal?.throwIfAborted();
  if (!entry.path) return entry;
  try {
    if ((await stat(entry.path)).isDirectory()) return entry;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return {...entry, error: String(error)};
    }
  }
  return {...entry, state: 'missing'};
}

function distinguish(entries: WorkspaceSummary[]): readonly WorkspaceSummary[] {
  const parents = entries.map(w => w.path ? dirname(w.path).split(sep) : []);
  const names = new Set<string>();
  return Object.freeze(entries.map((entry, i) => {
    const group = entries.flatMap((other, j) => i !== j && other.name === entry.name ? [j] : []);
    const parts = parents[i]!;
    let name = entry.name;
    if (group.length) {
      name += ' · ' + entry.key;
      for (let n = 1; n <= parts.length; n++) {
        const suffix = parts.slice(-n).join(sep);
        if (suffix && group.every(j => parents[j]!.slice(-n).join(sep) !== suffix)) {
          name = entry.name + ' · ' + suffix;
          break;
        }
      }
    }
    while (names.has(name)) name += ' · ' + entry.key;
    names.add(name);
    return Object.freeze({...entry, name});
  }));
}

export class WorkspaceCatalog {
  private readonly results = new Map<string, {path: string | undefined; rows?: Rows}>();
  private readonly readers = new Map<string, SessionManager>();
  constructor(readonly registry = new WorkspaceRegistry()) {}

  async list({signal}: Browse = {}): Promise<readonly WorkspaceSummary[]> {
    signal?.throwIfAborted();
    const home = this.registry.home;
    const [{workspaces: entries, hiddenHistory}, dirs] = await Promise.all([this.registry.inventory(),
      readdir(join(home, '.logox', 'projects'), {withFileTypes: true}).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      })]);
    signal?.throwIfAborted();
    const known = new Set([...entries.map(w => w.key), ...hiddenHistory ?? []]);
    const registered = entries.filter(w => !w.hidden).map(({key, path, name, lastOpenedAt, pinned}) =>
      inspect({...cold, key, path, name, state: 'registered', pinned: !!pinned, lastOpenedAt}, signal));
    const history = dirs.filter(dir => dir.isDirectory() && !known.has(dir.name) && workspaceKeySchema.safeParse(dir.name).success)
      .map(async ({name: key}) => {
        const path = await recover(workspaceDataDir(key, home), signal);
        return inspect({...cold, key, ...(path ? {path} : {}), state: 'history-only', pinned: false,
          name: path ? basename(path) || path : 'History only · ' + key}, signal);
      });
    const result = await Promise.all([...registered, ...history]);
    signal?.throwIfAborted();
    const visible = new Set(result.map(w => w.key));
    for (const key of this.readers.keys()) if (!visible.has(key)) this.readers.delete(key);
    for (const key of this.results.keys()) if (!visible.has(key)) this.results.delete(key);
    return distinguish(result);
  }

  private manager({key, path}: Project, writable = false) {
    const data = workspaceDataDir(key, this.registry.home);
    if (writable && !path) throw new WorkspaceHubError('WORKSPACE_HISTORY_ONLY', 'Unknown project path: ' + key);
    if (writable) return SessionManager.forData(data, path!, {writable: true});
    const cached = this.readers.get(key);
    if (cached && cached.project === path) return cached;
    const reader = SessionManager.forData(data, path ?? data);
    this.readers.set(key, reader);
    return reader;
  }
  private pins(key: string) {return new SessionPins(workspaceDataDir(key, this.registry.home));}

  invalidate(key: string) {this.results.delete(key);}
  cached(entry: Project) {
    const result = this.results.get(entry.key);
    return result?.path === entry.path ? result?.rows : undefined;
  }

  async sessions(entry: Project, {signal, onChange, scheduleRefresh}: BrowseSessions = {}, load?: () => Promise<Rows>): Promise<Rows> {
    signal?.throwIfAborted();
    const cached = this.cached(entry);
    const result = {path: entry.path, ...(cached ? {rows: cached} : {})};
    this.results.set(entry.key, result);
    const refresh = async () => {
      const rows = await (load ? load() : this.readRows(entry, signal));
      signal?.throwIfAborted();
      if (this.results.get(entry.key) !== result || (cached && JSON.stringify(rows) === JSON.stringify(cached))) return rows;
      result.rows = rows;
      if (cached) onChange?.(rows);
      return rows;
    };
    if (!cached) return refresh();
    // Navigation can supersede this preview before the next turn. Keep the last good list on read failure.
    const revalidate = async () => {
      if (!signal?.aborted && this.results.get(entry.key) === result) await refresh().catch(() => {});
    };
    if (scheduleRefresh) scheduleRefresh(revalidate);
    else setImmediate(revalidate);
    return cached;
  }

  private async readRows(entry: Project, signal?: AbortSignal): Promise<Rows> {
    signal?.throwIfAborted();
    const [{sessions}, pins] = await Promise.all([this.manager(entry).browse(signal), this.pins(entry.key).read()]);
    signal?.throwIfAborted();
    return Object.freeze(sessions.map(({id, title, created, updated}) => Object.freeze({
      workspaceKey: entry.key, pinned: pins.has(id), id, title, created, updated, persistent: true,
      state: 'available' as const, active: 0, queued: 0, pendingApprovals: 0, pendingQuestions: 0, busy: false, waiting: false,
    })));
  }

  private async edit(entry: Project, id: string, action: (manager: SessionManager) => Promise<void>) {
    const manager = this.manager(entry, true);
    try {
      await action(manager);
      this.invalidate(entry.key);
    } catch (error) {
      const reason = String(error);
      const code = /in use|lock owner|another process/i.test(reason) ? 'SESSION_IN_USE'
        : /No session for this project/.test(reason) ? 'SESSION_NOT_FOUND' : 'SESSION_FAILED';
      throw new WorkspaceHubError(code, reason, {cause: error});
    }
  }

  renameSession(entry: Project, id: string, title: string): Promise<void> {
    return this.edit(entry, id, async manager => {
      const lease = await manager.acquire(id);
      try {await manager.rename(id, title);} finally {await lease.release();}
    });
  }
  async pinSession(entry: Project, id: string, pinned: boolean): Promise<void> {
    const reader = this.manager(entry);
    if (!await reader.info(id) && !await reader.hasContent(id)) {
      throw new WorkspaceHubError('SESSION_NOT_FOUND', 'Unknown session: ' + id);
    }
    await this.pins(entry.key).set(id, pinned);
    this.invalidate(entry.key);
  }
  deleteSession(entry: Project, id: string): Promise<void> {
    return this.edit(entry, id, async manager => {
      await manager.remove(id);
      await this.pins(entry.key).set(id, false);
    });
  }
}
