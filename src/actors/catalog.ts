import {lstat, readFile, readdir, mkdir, open, link, rename, unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {immutable} from '../runtime/contracts.js';
import {withFileLock} from '../store/file-lock.js';
import {builtinActors} from './builtins.js';
import {actorIdSchema, parseActor, parseActorProfile, serializeActor, mergeActorPromptLayer, type ActorDefinition} from './definitions.js';
import {ActorModelStorage} from './actor-models-storage.js';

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

// Known shipped files, not fragments. Hash the same trimmed UTF-8 text as parseActorProfile, with LF line endings.
const installedCopies = new Map([
  ['logox/collaboration.md', [
    '8b0d22a369c76ecd95a2317c345f9465ce2ecc29fc69559c51e0b3c1084d9ff2', // 364d1e28
    'cd63c1ca39fe427abde6b0b6475988b28b1be4f6b579c8702fb0cbc819aa5938', // b30b829c
    'f343aca5932cee80153b060a7981f88b49c4efb3c23e93b1ccabbf2196795397', // before read-only asks
  ]],
]);

export class ActorCatalog {
  private value: ActorSnapshot = immutable({definitions: builtinActors, issues: [], revision: 0});
  private profiles: readonly ActorDefinition[] = builtinActors;
  private appliedModels: ReturnType<ActorModelStorage['all']> | undefined;
  readonly modelStorage: ActorModelStorage;
  constructor(readonly cwd: string, readonly options: ActorCatalogOptions = {}, models?: ActorModelStorage) {
    const home = options.home ?? homedir();
    this.modelStorage = models ?? new ActorModelStorage(join(home, '.logox', 'actor-models.json'));
  }
  snapshot(): ActorSnapshot {
    if (this.appliedModels && this.modelStorage.all() !== this.appliedModels) this.applyModels();
    return this.value;
  }
  private applyModels() {
    const models = this.appliedModels = this.modelStorage.all();
    const definitions = this.profiles.map(actor => {
      const model = models[actor.id];
      return model ? {...actor, defaultModel: model} : actor;
    });
    this.value = immutable({...this.value, definitions, revision: this.value.revision + 1});
  }
  list(): readonly ActorDefinition[] {return this.snapshot().definitions;}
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
              const compression = compressionRaw ? decoder.decode(compressionRaw) : undefined;
              const execution = executionRaw ? decoder.decode(executionRaw) : undefined;
              const collaboration = collaborationRaw ? decoder.decode(collaborationRaw) : undefined;
              // Omit a seeded sidecar *before* parsing, so the user's YAML value still wins.
              const copies = directory === directories[0] && installedCopies.get(entry.name + '/collaboration.md');
              const seeded = copies && collaboration && copies.includes(createHash('sha256').update(collaboration.trim().replaceAll('\r\n', '\n')).digest('hex'));
              const actor = parseActorProfile({config, persona, compression, execution, collaboration: seeded ? undefined : collaboration});
              if (entry.name !== actor.id) throw new Error('Directory name must match the actor id');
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
    this.value = immutable({...this.value, issues});
    if (!issues.length) {
      this.profiles = [...definitions.values()];
      this.applyModels();
    }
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
