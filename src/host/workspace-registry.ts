import {homedir} from 'node:os';
import {basename, join} from 'node:path';
import {readdir, readFile, stat} from 'node:fs/promises';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';
import {canonicalPath, isWorkspacePath, normalizeForHash, samePath, workspaceDataDir, workspaceKeyFor, projectKey} from '../config/project-data.js';
import {workspaceKeySchema, workspaceEntrySchema, WorkspaceHubError, type WorkspaceEntry} from './contracts.js';

const registryFile = z.strictObject({
  hiddenHistory: z.array(workspaceKeySchema).readonly().optional(),
  version: z.literal(1), workspaces: z.array(workspaceEntrySchema).max(500).readonly(),
}).refine(({workspaces}) => new Set(workspaces.map(w => w.key)).size === workspaces.length
  && new Set(workspaces.map(w => normalizeForHash(w.path))).size === workspaces.length);

export async function recover(data: string, signal?: AbortSignal): Promise<string | undefined> {
  const catalog = join(data, 'state', 'catalog');
  async function field(file: string, name: string) {
    try {
      const path = JSON.parse(await readFile(file, {encoding: 'utf8', signal}))[name];
      if (typeof path === 'string' && isWorkspacePath(path)) return path;
    } catch {signal?.throwIfAborted();}
    return undefined;
  }
  const files = await readdir(catalog, {withFileTypes: true}).catch(() => []);
  signal?.throwIfAborted();
  const sample = files.find(file => file.isFile() && file.name.endsWith('.json'));
  return (sample && await field(join(catalog, sample.name), 'project')) ?? field(join(data, 'permissions.json'), 'root');
}

async function availableKey(path: string, home: string, entries: readonly WorkspaceEntry[]) {
  const base = projectKey(path);
  const owner = entries.find(w => w.key === base)?.path ?? await recover(workspaceDataDir(base, home));
  return workspaceKeyFor(path, () => owner);
}

/** Diagnostics and preference reads must not register projects or change recency. */
export async function resolveWorkspaceDataDir(cwd: string, home = homedir(), readOnly = false): Promise<string> {
  const registry = new WorkspaceRegistry(home);
  const path = await canonicalPath(cwd);
  const entries = await registry.read();
  const key = entries.find(w => samePath(w.path, path))?.key ?? (readOnly
    ? await availableKey(path, home, entries)
    : (await registry.register(path, {touch: false})).key);
  return workspaceDataDir(key, home);
}

export class WorkspaceRegistry {
  private readonly file: StateFile<z.infer<typeof registryFile>>;
  constructor(readonly home = homedir()) {
    this.file = new StateFile(join(home, '.logox', 'workspaces.json'), registryFile);
  }
  async inventory(): Promise<z.infer<typeof registryFile>> {
    return await this.file.read() ?? {version: 1, workspaces: []};
  }
  async read(): Promise<readonly WorkspaceEntry[]> {
    return (await this.inventory()).workspaces;
  }

  private async update(change: (entries: readonly WorkspaceEntry[]) => WorkspaceEntry | Promise<WorkspaceEntry>): Promise<WorkspaceEntry> {
    let result: WorkspaceEntry;
    try {
      await this.file.update(async current => {
        const entries = current?.workspaces ?? [];
        result = workspaceEntrySchema.parse(await change(entries));
        const hidden = current?.hiddenHistory?.filter(key => key !== result.key);
        return {version: 1, ...(hidden?.length ? {hiddenHistory: hidden} : {}), workspaces: [...entries.filter(w => w.key !== result.key), result]};
      });
    } catch (error) {
      // StateFile wraps transform failures. Preserve the public error code.
      if (error instanceof Error && error.cause instanceof WorkspaceHubError) throw error.cause;
      throw error;
    }
    return result!;
  }

  async register(input: string, opts: {name?: string; touch?: boolean; historyKey?: string} = {}): Promise<WorkspaceEntry> {
    if (!isWorkspacePath(input)) throw new Error('Workspace path must be absolute, including the drive or network share on Windows.');
    const path = await canonicalPath(input);
    if (!(await stat(path)).isDirectory()) throw new WorkspaceHubError('WORKSPACE_MISSING', 'Not a project directory: ' + path);
    return this.update(async entries => {
      const previous = entries.find(w => samePath(w.path, path));
      const key = previous?.key ?? opts.historyKey ?? await availableKey(path, this.home, entries);
      const owner = !previous && (opts.historyKey || key.includes('~')) ? await recover(workspaceDataDir(key, this.home)) : undefined;
      if ((owner && !samePath(owner, path)) || (opts.historyKey && key !== opts.historyKey) || (!previous && entries.some(w => w.key === key))) {
        throw new WorkspaceHubError('HOST_FAILED', 'Workspace identity conflict: ' + key);
      }
      return {key, path, name: opts.name ?? previous?.name ?? (basename(path) || path).slice(0, 100),
        lastOpenedAt: opts.touch === false ? previous?.lastOpenedAt ?? 0 : Date.now(),
        ...(previous?.pinned ? {pinned: true} : {})};
    });
  }

  private async patch(key: string, fields: Partial<WorkspaceEntry>): Promise<void> {
    await this.update(entries => {
      const entry = entries.find(w => w.key === key);
      if (!entry) throw new WorkspaceHubError('WORKSPACE_NOT_FOUND', 'Unknown workspace: ' + key);
      return {...entry, ...fields};
    });
  }
  touch(key: string) {return this.patch(key, {lastOpenedAt: Date.now()});}
  rename(key: string, name: string) {return this.patch(key, {name});}
  pin(key: string, pinned: boolean) {return this.patch(key, {pinned});}
  async hide(key: string) {
    // Discovered history may have no project path. Reserve only its key without registering a project.
    await this.file.update(current => {
      const entries = current?.workspaces ?? [];
      if (entries.some(w => w.key === key)) return {...current, version: 1,
        workspaces: entries.map(w => w.key === key ? {...w, hidden: true} : w)};
      return {version: 1, workspaces: entries, hiddenHistory: [...new Set([...current?.hiddenHistory ?? [], key])]};
    });
  }
  unhide(key: string) {return this.patch(key, {hidden: false});}
}
