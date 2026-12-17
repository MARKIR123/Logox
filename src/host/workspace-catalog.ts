import {readdir, readFile, stat} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, sep} from 'node:path';
import {workspaceDataDir} from '../config/project-data.js';
import {SessionManager} from '../store/sessions.js';
import {SessionPins} from '../store/session-pins.js';
import {workspaceKeySchema, WorkspaceHubError, type WorkspaceSummary, type WorkspaceSessionSummary} from './contracts.js';
import {WorkspaceRegistry} from './workspace-registry.js';

type Browse = {signal?: AbortSignal};
type Project = Pick<WorkspaceSummary, 'key' | 'path'>;
const cold = {host: 'cold', open: 0, running: 0, waiting: 0, backgroundJobs: 0} as const;

async function recover(data: string, signal?: AbortSignal): Promise<string | undefined> {
  const catalog = join(data, 'state', 'catalog');
  async function field(file: string, name: string) {
    try {
      const path = JSON.parse(await readFile(file, {encoding: 'utf8', signal}))[name];
      if (typeof path === 'string' && isAbsolute(path)) return path;
    } catch {signal?.throwIfAborted();}
    return undefined;
  }
  const files = await readdir(catalog, {withFileTypes: true}).catch(() => []);
  signal?.throwIfAborted();
  const sample = files.find(file => file.isFile() && file.name.endsWith('.json'));
  return (sample && await field(join(catalog, sample.name), 'project')) ?? field(join(data, 'permissions.json'), 'root');
}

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
  private readonly readers = new Map<string, SessionManager>();
  constructor(readonly registry = new WorkspaceRegistry()) {}

  async list({signal}: Browse = {}): Promise<readonly WorkspaceSummary[]> {
    signal?.throwIfAborted();
    const home = this.registry.home;
    const [entries, dirs] = await Promise.all([this.registry.read(),
      readdir(join(home, '.logox', 'projects'), {withFileTypes: true}).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      })]);
    signal?.throwIfAborted();
    const known = new Set(entries.map(w => w.key));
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

  async sessions(entry: Project, {signal}: Browse = {}): Promise<readonly WorkspaceSessionSummary[]> {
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
  }
  deleteSession(entry: Project, id: string): Promise<void> {
    return this.edit(entry, id, async manager => {
      await manager.remove(id);
      await this.pins(entry.key).set(id, false);
    });
  }
}
