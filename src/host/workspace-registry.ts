import {homedir} from 'node:os';
import {basename, join} from 'node:path';
import {stat} from 'node:fs/promises';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';
import {canonicalPath, normalizeForHash, samePath, workspaceKeyFor} from '../config/project-data.js';
import {workspaceEntrySchema, WorkspaceHubError, type WorkspaceEntry} from './contracts.js';

const registryFile = z.strictObject({
  version: z.literal(1), workspaces: z.array(workspaceEntrySchema).max(500).readonly(),
}).refine(({workspaces}) => new Set(workspaces.map(w => w.key)).size === workspaces.length
  && new Set(workspaces.map(w => normalizeForHash(w.path))).size === workspaces.length);

export class WorkspaceRegistry {
  private readonly file: StateFile<z.infer<typeof registryFile>>;
  constructor(readonly home = homedir()) {
    this.file = new StateFile(join(home, '.logox', 'workspaces.json'), registryFile);
  }
  async read(): Promise<readonly WorkspaceEntry[]> {
    return (await this.file.read())?.workspaces ?? Object.freeze([]);
  }

  private async update(change: (entries: readonly WorkspaceEntry[]) => WorkspaceEntry): Promise<WorkspaceEntry> {
    let result: WorkspaceEntry;
    try {
      await this.file.update(current => {
        const entries = current?.workspaces ?? [];
        result = workspaceEntrySchema.parse(change(entries));
        return {version: 1, workspaces: [...entries.filter(w => w.key !== result.key), result]};
      });
    } catch (error) {
      // StateFile wraps transform failures. Preserve the public error code.
      if (error instanceof Error && error.cause instanceof WorkspaceHubError) throw error.cause;
      throw error;
    }
    return result!;
  }

  async register(input: string, opts: {name?: string; touch?: boolean; historyKey?: string} = {}): Promise<WorkspaceEntry> {
    const path = await canonicalPath(input);
    if (!(await stat(path)).isDirectory()) throw new WorkspaceHubError('WORKSPACE_MISSING', 'Not a project directory: ' + path);
    return this.update(entries => {
      const previous = entries.find(w => samePath(w.path, path));
      const key = previous?.key ?? opts.historyKey ?? workspaceKeyFor(path, k => entries.find(w => w.key === k)?.path);
      if ((opts.historyKey && key !== opts.historyKey) || (!previous && entries.some(w => w.key === key))) {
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
  hide(key: string) {return this.patch(key, {hidden: true});}
  unhide(key: string) {return this.patch(key, {hidden: false});}
}
