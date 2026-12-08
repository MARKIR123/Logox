import {existsSync} from 'node:fs';
import {cp, mkdir, readdir, rm, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

/** Shipped roles that must exist in the user actor directory. */
export const BUILTIN_ACTOR_IDS = ['logox', 'techne', 'kalon', 'aletheia'] as const;

function packagedProfilesDir(): string {
  const local = fileURLToPath(new URL('./profiles/', import.meta.url));
  if (existsSync(local)) return local;
  const bundled = fileURLToPath(new URL('../src/actors/profiles/', import.meta.url));
  return existsSync(bundled) ? bundled : local;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function assertProfile(directory: string): Promise<void> {
  const results = await Promise.all(['config.yaml', 'persona.md'].map(async file => ({file, ok: await exists(join(directory, file))})));
  const missing = results.find(item => !item.ok);
  if (missing) throw new Error('Missing actor profile file: ' + join(directory, missing.file));
}

/** Copies shipped profiles into a user directory, never overwriting existing files. */
export async function seedActorProfiles(home = homedir(), options: {force?: boolean} = {}): Promise<string[]> {
  const source = packagedProfilesDir();
  const target = join(home, '.logox', 'actors');
  const checks = await Promise.all(BUILTIN_ACTOR_IDS.map(async id => {
    const to = join(target, id);
    return {id, from: join(source, id), to, skip: !options.force && await exists(to)};
  }));
  const toInstall = checks.filter(item => !item.skip);
  if (!toInstall.length) return [];
  await mkdir(target, {recursive: true});
  await Promise.all(toInstall.map(async item => {
    if (options.force) await rm(item.to, {recursive: true, force: true});
    await cp(item.from, item.to, {recursive: true});
  }));
  return toInstall.map(item => item.id);
}

/** Throws with an actionable message when the installed profile set is incomplete. */
export async function assertActorProfiles(home = homedir()): Promise<void> {
  const target = join(home, '.logox', 'actors');
  const results = await Promise.all(BUILTIN_ACTOR_IDS.map(async id => {
    try {
      await assertProfile(join(target, id));
      return undefined;
    } catch {
      return id;
    }
  }));
  const missing = results.filter((id): id is (typeof BUILTIN_ACTOR_IDS)[number] => id !== undefined);
  if (missing.length) {
    throw new Error('LOGOX actor profiles are missing or incomplete in ' + target + ' (missing: ' + missing.join(', ') +
      '). Run `logox --install-profiles` after installing the package.');
  }
}

/** Lists shipped profile ids, useful for sync diagnostics. */
export async function packagedActorIds(): Promise<string[]> {
  return (await readdir(packagedProfilesDir(), {withFileTypes: true})).filter(entry => entry.isDirectory()).map(entry => entry.name);
}
