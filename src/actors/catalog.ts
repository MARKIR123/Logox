import {lstat, readFile, readdir, mkdir, open, link, rename, unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {immutable} from '../runtime/contracts.js';
import {withFileLock} from '../store/file-lock.js';
import {builtinActors} from './builtins.js';
import {actorIdSchema, parseActor, parseActorProfile, serializeActor, mergeActorPromptLayer, type ActorDefinition} from './definitions.js';
import {ActorModelStorage} from './actor-models-storage.js';
import {refreshShippedCompression} from './compression-migration.js';

export interface ActorIssue {readonly path: string; readonly reason: string}
export interface ActorSnapshot {readonly definitions: readonly ActorDefinition[]; readonly issues: readonly ActorIssue[]; readonly revision: number}
export interface ActorCatalogOptions {home?: string}
/** Where a crafted profile is written: the project layer (`<project>/.logox/actors/`) or the user layer (`~/.logox/actors/`, every project). */
export type ActorScope = 'project' | 'user';
export async function assertActorPath(path: string, checked?: Set<string>): Promise<void> {
  let current = resolve(path);
  if (current.split(/[\\/]/).some(part => part.toLowerCase() === 'legacy')) throw new Error('legacy paths are not loaded');
  const newlyVerified: string[] = [];
  for (;;) {
    if (checked?.has(current)) break;
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error('Actor paths must not be symbolic links');
      newlyVerified.push(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = dirname(current); if (parent === current) break; current = parent;
  }
  if (checked) for (const dir of newlyVerified) checked.add(dir);
}
async function readOptionalProfile(path: string, checked?: Set<string>): Promise<Buffer | undefined> {
  try {
    await assertActorPath(path, checked);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Invalid profile file or exceeds 64 KiB: ' + path);
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export class ActorCatalog {
  private value: ActorSnapshot = immutable({definitions: builtinActors, issues: [], revision: 0});
  readonly modelStorage: ActorModelStorage;
  constructor(readonly cwd: string, readonly options: ActorCatalogOptions = {}) {
    const home = options.home ?? homedir();
    this.modelStorage = new ActorModelStorage(join(home, '.logox', 'actor-models.json'));
  }
  snapshot(): ActorSnapshot {return this.value;}
  list(): readonly ActorDefinition[] {return this.value.definitions;}
  find(id: string): ActorDefinition | undefined {return this.list().find(actor => actor.id === id);}
  projectPath(id: string): string {return join(resolve(this.cwd), '.logox', 'actors', actorIdSchema.parse(id) + '.md');}
  userPath(id: string): string {return join(resolve(this.options.home ?? homedir()), '.logox', 'actors', actorIdSchema.parse(id) + '.md');}
  pathFor(id: string, scope: ActorScope): string {return scope === 'user' ? this.userPath(id) : this.projectPath(id);}
  async load(): Promise<ActorSnapshot> {return this.reload();}
  async reload(): Promise<ActorSnapshot> {
    const definitions = new Map(builtinActors.map(actor => [actor.id, actor])), issues: ActorIssue[] = [];
    const home = this.options.home ?? homedir();
    const directories = [
      join(home, '.logox', 'actors'),
      join(this.cwd, '.logox', 'actors'),
    ];
    const checkedPaths = new Set<string>();
    const loadDirectory = async (directory: string): Promise<Array<{actor?: ActorDefinition; issue?: ActorIssue}>> => {
      try {
        await assertActorPath(directory, checkedPaths);
        const entries = await readdir(directory, {withFileTypes: true});
        if (entries.length > 256) throw new Error('Actor directory has more than 256 entries');
        const sorted = entries.sort((a, b) => a.name.localeCompare(b.name));
        return await Promise.all(sorted.map(async (entry): Promise<{actor?: ActorDefinition; issue?: ActorIssue}> => {
          if (entry.isFile() && entry.name.endsWith('.md')) {
            const path = join(directory, entry.name);
            try {
              await assertActorPath(path, checkedPaths);
              const stat = await lstat(path);
              if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Not a regular file or exceeds 64 KiB');
              const actor = parseActor(new TextDecoder('utf-8', {fatal: true}).decode(await readFile(path)));
              if (basename(path, '.md') !== actor.id) throw new Error('File name must match the actor id');
              return {actor};
            } catch (error) {return {issue: {path, reason: error instanceof Error ? error.message : 'Load failed'}};}
          }
          if (entry.isDirectory()) {
            if (entry.name.startsWith('.')) return {};
            const actorDir = join(directory, entry.name);
            try {
              await assertActorPath(actorDir, checkedPaths);
              let configPath = join(actorDir, 'config.yaml');
              let configRaw: Buffer | undefined;
              try {
                configRaw = await readFile(configPath);
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
                  configPath = join(actorDir, 'config.yml');
                  try {configRaw = await readFile(configPath);}
                  catch (e2) {
                    if ((e2 as NodeJS.ErrnoException).code === 'ENOENT') return {};
                    throw e2;
                  }
                } else throw e;
              }
              await assertActorPath(configPath, checkedPaths);
              const personaPath = join(actorDir, 'persona.md');
              const compressionPath = join(actorDir, 'compression.md');
              const [configStat, , personaStat, compressionRaw, executionRaw, collaborationRaw] = await Promise.all([
                lstat(configPath),
                assertActorPath(personaPath, checkedPaths),
                lstat(personaPath),
                readOptionalProfile(compressionPath, checkedPaths),
                readOptionalProfile(join(actorDir, 'execution.md'), checkedPaths),
                readOptionalProfile(join(actorDir, 'collaboration.md'), checkedPaths),
              ]);
              if (configStat.size > 64 * 1024) throw new Error('config.yaml exceeds 64 KiB');
              if (!personaStat.isFile() || personaStat.size > 64 * 1024) throw new Error('persona.md is missing or exceeds 64 KiB');
              const personaRaw = await readFile(personaPath);
              const decoder = new TextDecoder('utf-8', {fatal: true});
              const config = decoder.decode(configRaw);
              const persona = decoder.decode(personaRaw);
              let compression = compressionRaw ? decoder.decode(compressionRaw) : undefined;
              const execution = executionRaw ? decoder.decode(executionRaw) : undefined;
              const collaboration = collaborationRaw ? decoder.decode(collaborationRaw) : undefined;
              let actor = parseActorProfile({config, persona, compression, execution, collaboration});
              if (entry.name !== actor.id) throw new Error('Directory name must match the actor id');
              if (compression !== undefined) {
                const outcome = await refreshShippedCompression(compressionPath, actor.id, compression);
                if (outcome === 'updated') {
                  await assertActorPath(compressionPath);
                  try {compression = decoder.decode(await readFile(compressionPath));}
                  catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; compression = undefined;}
                  actor = parseActorProfile({config, persona, compression, execution, collaboration});
                }
              }
              return {actor};
            } catch (error) {
              return {issue: {path: actorDir, reason: error instanceof Error ? error.message : 'Load failed'}};
            }
          }
          return {};
        }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return [{issue: {path: directory, reason: error instanceof Error ? error.message : 'Scan failed'}}];
        return [];
      }
    };
    const uniqueDirs = [...new Set(directories)];
    const dirResults = await Promise.all(uniqueDirs.map(loadDirectory));
    for (const results of dirResults) {
      for (const item of results) {
        if (item.issue) issues.push(item.issue);
        else if (item.actor) definitions.set(item.actor.id, definitions.has(item.actor.id) ? mergeActorPromptLayer(definitions.get(item.actor.id)!, item.actor) : item.actor);
      }
    }
    const userModels = this.modelStorage.loadSync();
    for (const [id, model] of Object.entries(userModels)) {
      const def = definitions.get(id);
      if (def) {
        definitions.set(id, {...def, defaultModel: model});
      }
    }
    this.value = immutable({definitions: issues.length ? this.value.definitions : [...definitions.values()], issues,
      revision: this.value.revision + (issues.length ? 0 : 1)});
    return this.value;
  }
  /** expected is the original text seen at approval; overwriting after a concurrent edit is rejected. undefined allows creation only. */
  async writeProject(id: string, content: string, expected?: string): Promise<string> {return this.write(id, content, expected, 'project');}
  async write(id: string, content: string, expected: string | undefined, scope: ActorScope): Promise<string> {
    const path = this.pathFor(id, scope); await assertActorPath(path);
    return withFileLock(path, () => this.commit(id, content, expected, scope));
  }
  private async commit(id: string, content: string, expected: string | undefined, scope: ActorScope): Promise<string> {
    const actor = parseActor(content); if (actor.id !== id) throw new Error('Actor id mismatch');
    const path = this.pathFor(id, scope); await assertActorPath(path);
    await mkdir(dirname(path), {recursive: true}); await assertActorPath(path);
    let previous: string | undefined;
    try {previous = await readFile(path, 'utf8');} catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
    if (previous !== expected) throw new Error('Actor file already exists or has changed; please re-approve');
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      const handle = await open(temporary, 'wx');
      try {await handle.writeFile(content, 'utf8'); await handle.sync();} finally {await handle.close();}
      await assertActorPath(path);
      if (expected === undefined) await link(temporary, path);
      else {
        if (await readFile(path, 'utf8') !== expected) throw new Error('Actor file has changed; please re-approve');
        await rename(temporary, path);
      }
    } finally {await unlink(temporary).catch(() => {});}
    return path;
  }
  render(id: string): string {const actor = this.find(id); if (!actor) throw new Error('Actor not found'); return serializeActor(actor);}
}
