import {lstat, opendir} from 'node:fs/promises';
import {join} from 'node:path';
import {programName} from '../store/program-usage.js';

/** On-demand file names only. No module evaluation, source reads or directory watchers. */
export async function scanPrograms(cwd: string) {
  const base = join(cwd, '.logox'), root = join(base, 'programs');
  const names: string[] = [], queue = [''];
  let partial = false, entries = 0;
  try {
    if (!(await lstat(base)).isDirectory() || !(await lstat(root)).isDirectory()) return {names, partial: true};
  } catch (error) {
    return {names, partial: (error as NodeJS.ErrnoException).code !== 'ENOENT'};
  }
  scan: for (const prefix of queue) {
    try {
      for await (const item of await opendir(join(root, prefix))) {
        if (++entries > 1024) {partial = true; break scan;}
        const path = prefix + item.name;
        if (item.isDirectory() && programName.test(path) && path.length < 159) {
          if (queue.length < 64) queue.push(path + '/');
          else partial = true;
        } else if (item.isFile() && path.endsWith('.js')) {
          const name = path.slice(0, -3);
          if (name.length <= 160 && programName.test(name)) names.push(name);
        }
      }
    } catch {partial = true;}
  }
  return {names: names.sort(), partial};
}

/** The workbench page limit must not hide subdirectories from actor discovery. */
export async function listPrograms(cwd: string) {
  const {names, partial} = await scanPrograms(cwd);
  return {names: names.slice(0, 128), partial: partial || names.length > 128};
}
