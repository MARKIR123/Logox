import {randomBytes, randomUUID} from 'node:crypto';
import {chmod, lstat, mkdir, open, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {replaceFile} from '../store/replace-file.js';

export interface AtomicWriteOptions {
  /**
   * For files the user owns (Write, Edit, undo): the temporary file is fsynced and takes the target's permission bits, a symbolic link target is refused,
   * and when the replace keeps failing on a locked target (Windows) the bytes are written into the target directly. Without it the call is the plain
   * temporary-file-then-rename used for Logox's own state files.
   */
  durable?: boolean;
  /** Creation mode for private state files. */
  mode?: number;
  /** The replace step, injectable for tests. */
  replace?: (from: string, to: string) => Promise<void>;
}

/** Replace failures where writing into the target in place can still succeed: a locked file on Windows, or a rename across devices. */
const IN_PLACE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EXDEV']);

const active = new Set<string>();
const scans = new Set<Set<string>>();

/** A directory listing can outlive a rename. Remember every staging path that
 * overlapped this scan, including writes which started before the scan. */
export async function collectStagingPaths<T>(list: () => Promise<T>): Promise<{listing: T; paths: ReadonlySet<string>}> {
  const paths = new Set(active);
  scans.add(paths);
  try {return {listing: await list(), paths};}
  finally {scans.delete(paths);}
}

async function stage(temporary: string, write: () => Promise<void>): Promise<void> {
  active.add(temporary);
  for (const paths of scans) paths.add(temporary);
  try {await write();}
  finally {
    await unlink(temporary).catch(() => {});
    active.delete(temporary);
  }
}

/**
 * Writes `bytes` to `path` so a reader sees the old or the new file, never half of one. A symbolic link is never written through nor replaced by
 * a regular file: Write and Edit receive resolved paths, so a link here means the target changed under the caller.
 */
export async function atomicWrite(path: string, bytes: Buffer, options: AtomicWriteOptions = {}): Promise<void> {
  await mkdir(dirname(path), {recursive: true});
  const replace = options.replace ?? replaceFile;
  if (!options.durable) {
    const temporary = join(dirname(path), '.' + randomUUID() + '.logox-tmp');
    return stage(temporary, async () => {
      await writeFile(temporary, bytes, {flag: 'wx', mode: options.mode});
      await replace(temporary, path);
    });
  }
  const existing = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing?.isSymbolicLink()) throw new Error('Refusing to write through a symbolic link: ' + path + '; write to the link target instead');
  const temporary = path + '.tmp.' + process.pid + '.' + randomBytes(6).toString('hex');
  return stage(temporary, async () => {
    const handle = await open(temporary, 'wx');
    try {await handle.writeFile(bytes); await handle.sync();}
    finally {await handle.close();}
    // Windows has no permission bits beyond read-only, and carrying that over would only make the replace fail.
    if (existing && process.platform !== 'win32') await chmod(temporary, existing.mode & 0o7777).catch(() => {});
    try {await replace(temporary, path);}
    catch (error) {
      if (!IN_PLACE_CODES.has(String((error as NodeJS.ErrnoException).code))) throw error;
      await writeFile(path, bytes);
    }
  });
}
