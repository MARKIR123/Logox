import {constants} from 'node:fs';
import {lstat, open, opendir, realpath} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {skillRevision} from './skill-provenance.js';

export interface SkillPackage {
  revision: string;
  entryRevision: string;
  entry: Buffer;
  /** Sorted, slash-separated paths relative to the directory containing the entry. Includes the entry. */
  files: {path: string; bytes: Buffer}[];
}

export const isSkillEntry = (path: string) => basename(path).toLowerCase() === 'skill.md';
const maxPackageBytes = 8 * 1024 * 1024;
const maxEntryBytes = 64 * 1024;

/** A direct Read of a reference is not an activation, even before reload or with a malformed parent entry. */
export async function insideSkillPackage(path: string, root: string): Promise<boolean> {
  let folder = isSkillEntry(path) ? dirname(dirname(path)) : dirname(path);
  for (;;) {
    const rel = relative(root, folder);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false;
    try {await lstat(join(folder, 'SKILL.md')); return true;}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
    folder = dirname(folder);
  }
}

async function readRegular(path: string, limit: number, entry: boolean): Promise<Buffer> {
  const initial = await lstat(path);
  if (!initial.isFile() || initial.nlink !== 1) throw new Error('Skill contains a link or non-regular file');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== initial.dev || stat.ino !== initial.ino) throw new Error('Skill file changed during scan');
    if (entry && stat.size > maxEntryBytes) throw new Error('Skill entry exceeds 64 KiB');
    if (stat.size > limit) throw new Error('Skill package exceeds byte budget (8 MiB per package)');
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const {bytesRead} = await handle.read(bytes, count, bytes.length - count, null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== stat.size) throw new Error('Skill file changed during scan');
    return bytes.subarray(0, count);
  } finally {await handle.close();}
}

/** Bind one entry to its sibling resources. No file is executed, interpreted as another skill, or silently left out. */
export async function readSkillPackage(path: string, root = dirname(path), budget?: {remaining: number}): Promise<SkillPackage> {
  const folder = dirname(path), entryName = basename(path), packaged = isSkillEntry(path);
  const rel = relative(root, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Skill outside skill root');
  if (packaged && entryName !== 'SKILL.md') throw new Error('Expected uppercase SKILL.md');
  let parent = root;
  for (const part of ['.', ...rel.split(sep).slice(0, -1)]) {
    parent = join(parent, part);
    if (!(await lstat(parent)).isDirectory()) throw new Error('Skill path contains a link or non-directory');
  }
  if (await insideSkillPackage(path, root)) throw new Error('A package attachment is not a separate skill');
  if (relative(await realpath(root), await realpath(folder)) !== relative(resolve(root), resolve(folder))) throw new Error('Skill path changed during scan');
  let remaining = maxPackageBytes, count = 1;
  const read = async (file: string, entry: boolean) => {
    const bytes = await readRegular(file, Math.min(remaining, budget?.remaining ?? remaining), entry);
    remaining -= bytes.length;
    if (budget) budget.remaining -= bytes.length;
    return bytes;
  };
  const entry = await read(path, true);
  const files = [{path: entryName, bytes: entry}];
  async function visit(dir: string, prefix: string, depth: number): Promise<void> {
    if (depth > 16) throw new Error('Skill package exceeds 16 directory levels');
    for await (const item of await opendir(dir)) {
      if (!prefix && item.name === entryName) continue;
      if (++count > 256) throw new Error('Skill package exceeds 256 entries');
      if (item.name.startsWith('.') || /[\\\x00-\x1f\x7f]/.test(item.name) || item.name.toLowerCase() === 'legacy') throw new Error('Hidden or unsafe path in skill package');
      if (!prefix && isSkillEntry(item.name)) throw new Error('Ambiguous skill entry');
      const full = join(dir, item.name), name = prefix + item.name;
      if (item.isDirectory()) {
        if (!(await lstat(full)).isDirectory()) throw new Error('Skill directory changed during scan');
        await visit(full, name + '/', depth + 1);
      } else {
        if (!item.isFile()) throw new Error('Skill contains a link or non-regular file');
        const bytes = await read(full, false);
        files.push({path: name, bytes});
      }
    }
  }
  if (packaged) await visit(folder, '', 0);
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const entryRevision = skillRevision(entry);
  const revision = files.length === 1 ? entryRevision : packageRevision(files);
  return {revision, entryRevision, entry, files};
}

/** Input is sorted in path code-unit order, including the entry. */
export function packageRevision(files: readonly {path: string; bytes: Buffer}[]): string {
  if (!files.length) throw new Error('Empty skill package');
  return files.length === 1 ? skillRevision(files[0]!.bytes) : skillRevision(JSON.stringify(files.map(file => [file.path, skillRevision(file.bytes)])));
}
