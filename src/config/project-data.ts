import {createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute, join, resolve, win32} from 'node:path';

/** On Windows a rooted path without a drive still depends on the caller's current drive. */
export function isWorkspacePath(input: string): boolean {
  if (process.platform !== 'win32') return isAbsolute(input);
  return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(input);
}

function normalized(path: string): string {
  if (process.platform !== 'win32') return resolve(path);
  const plain = path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  return win32.resolve(plain).replace(/^[a-z]:/, drive => drive.toUpperCase());
}

export async function canonicalPath(input: string): Promise<string> {
  return normalized(await realpath(resolve(input)));
}

/** Standalone tools and diagnostics may describe a directory that does not exist yet. */
export function canonicalPathSync(input: string, allowMissing = false): string {
  const path = resolve(input);
  try {return normalized(realpathSync.native(path));}
  catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return normalized(path);
    throw error;
  }
}

export function normalizeForHash(p: string): string {
  const path = normalized(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
}

export function samePath(a: string, b: string): boolean {
  return normalizeForHash(a) === normalizeForHash(b);
}

/** An absolute project path as a folder name: every character outside `[A-Za-z0-9]` becomes `-` (`G:\hz\Logox` -> `G--hz-Logox`, `/home/a/b` -> `-home-a-b`). */
export function projectKey(absolutePath: string): string {
  return absolutePath.replace(/[^A-Za-z0-9]/g, '-');
}

/** The registry owns the allocation. Only the second project with the same base key needs a suffix. */
export function workspaceKeyFor(canonical: string, lookupKey: (key: string) => string | undefined): string {
  const base = projectKey(canonical), existing = lookupKey(base);
  if (!existing || samePath(existing, canonical)) return base;
  return base + '~' + createHash('sha256').update(normalizeForHash(canonical)).digest('hex').slice(0, 10);
}

export function workspaceDataDir(key: string, home: string = homedir()): string {
  if (!/^[A-Za-z0-9-]+(~[0-9a-f]{10})?$/.test(key)) throw new Error('Invalid workspace key');
  return join(home, '.logox', 'projects', key);
}

/** Single-project default. Registered workspaces pass their allocated directory explicitly. */
export function projectDataDir(cwd: string, home: string = homedir()): string {
  return workspaceDataDir(projectKey(normalized(cwd)), home);
}
