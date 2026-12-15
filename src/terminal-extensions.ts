import {createHash} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import type {createTerminalApplication} from './application.js';
import {readBuild} from './terminal-launch.js';

type Terminal = Awaited<ReturnType<typeof createTerminalApplication>>;
export interface TerminalExtension {
  activate(app: Terminal, context: {cwd: string; env: NodeJS.ProcessEnv; state: unknown}):
    Promise<{application: Terminal; snapshot?: () => unknown} | undefined>;
}

/** Only explicitly installed user files. No project discovery, background watcher or persisted plugin state. */
export async function loadTerminalExtensions(native: Terminal, home: string, env: NodeJS.ProcessEnv, prior?: Record<string, unknown>) {
  const directory = join(home, '.logox', 'terminal-extensions');
  const notice = (name: string) => native.activeSession().systemNotice(
    'Could not load terminal extension ' + name + '. Check the installation or use --no-extensions.', 'command_error');
  function scan() {
    const files = new Map<string, string>();
    try {
      for (const entry of readdirSync(directory, {withFileTypes: true})) {
        if (!entry.isFile() || !/^[a-zA-Z0-9_-]+\.mjs$/.test(entry.name)) continue;
        try {
          files.set(entry.name, createHash('sha256').update(readFileSync(join(directory, entry.name))).digest('hex'));
        } catch { files.set(entry.name, 'unreadable'); }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') notice('directory');
    }
    return [...files].sort();
  }
  const installed = scan();
  let application = native;
  const snapshots = new Map<string, () => unknown>();
  for (const [name, digest] of installed) {
    try {
      if (digest === 'unreadable') throw new Error();
      const extension: TerminalExtension = await import(pathToFileURL(join(directory, name)).href);
      const active = await extension.activate(application, {cwd: process.cwd(), env, state: prior?.[name]});
      if (!active) continue;
      if (typeof active.application?.submit !== 'function' || typeof active.application.close !== 'function') throw new Error();
      if (active.snapshot) snapshots.set(name, active.snapshot);
      application = active.application;
    } catch {notice(name);}
  }
  // withBuildReload reads the boot version once, then checks installed files only on /reload.
  let boot = true;
  return {
    application,
    version() {
      const build = readBuild();
      const files = boot ? installed : scan();
      boot = false;
      return build && build + JSON.stringify(files);
    },
    snapshot: () => Object.fromEntries([...snapshots].map(([name, save]) => [name, save()])),
  };
}
