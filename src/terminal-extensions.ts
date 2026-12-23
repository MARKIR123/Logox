import {createHash} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {commandCatalog, type CommandDefinition} from './commands.js';
import {InputRejected} from './runtime/input-rejected.js';
import {localCommand} from './runtime/session-query.js';
import {pluginSessions, type Terminal, type TerminalCommand, type TerminalHooks, type TerminalPluginAPI} from './terminal-plugin.js';
import {terminalTool, type RegisteredTerminalTool} from './extensions/terminal-tools.js';
import {readBuild} from './terminal-launch.js';

interface TerminalExtension {
  activate(api: TerminalPluginAPI): void | TerminalHooks | Promise<void | TerminalHooks>;
}

async function dispose(cleanups: (() => void | Promise<void>)[], report: () => void) {
  if (!cleanups.length) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(cleanups.map(async cleanup => {try {await cleanup();} catch {report();}})),
      new Promise<void>(resolve => {timer = setTimeout(() => {report(); resolve();}, 2000);}),
    ]);
  } finally {clearTimeout(timer);}
}

/** Only explicitly installed user files. No project discovery, background watcher or persisted plugin state. */
export async function loadTerminalExtensions(native: Terminal, home: string, cwd: string, env: NodeJS.ProcessEnv, prior?: Record<string, unknown>) {
  const directory = join(home, '.logox', 'terminal-extensions');
  const notice = (name: string) => native.activeSession().systemNotice(
    'Could not load terminal extension ' + name + '. Check the installation or use --no-extensions.', 'command_error');
  function scan() {
    const files = new Map<string, string>();
    try {
      for (const entry of readdirSync(directory, {withFileTypes: true})) {
        if (!entry.isFile() || !/^[a-zA-Z0-9_-]{1,57}\.mjs$/.test(entry.name)) continue;
        try {
          files.set(entry.name, createHash('sha256').update(readFileSync(join(directory, entry.name))).digest('hex'));
        } catch { files.set(entry.name, 'unreadable'); }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') notice('directory');
    }
    return [...files].sort();
  }
  // A command is visible to completion and dispatch at the same time.
  const commands = new Map<string, TerminalCommand & {session: ReturnType<typeof pluginSessions>}>();
  const reserved = new Set([...commandCatalog.map(c => c.name), 'plugins']);
  const tools = new Map<string, RegisteredTerminalTool>();
  const sources = new Map<string, ReturnType<typeof pluginSessions>>();
  const installed = scan(), statuses: string[] = [];
  const plugins: {name: string; hooks: TerminalHooks; session: ReturnType<typeof pluginSessions>; close: () => Promise<void>}[] = [];
  const context = Object.freeze({...env});
  for (const [name, digest] of installed) {
    const lifetime = new AbortController();
    const source = 'plugin-' + name.slice(0, -4);
    const session = pluginSessions(native, source, lifetime.signal);
    const cleanups: (() => void | Promise<void>)[] = [];
    const close = () => {
      lifetime.abort();
      return dispose(cleanups, () => native.activeSession().systemNotice('Could not cleanly stop ' + name + '.', 'command_error'));
    };
    const pending = new Map<string, TerminalCommand>();
    const staged = new Map<string, RegisteredTerminalTool>();
    let registering = true;
    try {
      if (digest === 'unreadable') throw new Error();
      const extension: TerminalExtension = await import(pathToFileURL(join(directory, name)).href);
      const hooks = await extension.activate({
        cwd, env: context, session,
        registerTool(key, tool) {
          const id = key.toLowerCase();
          if (!registering || tools.has(id) || staged.has(id)) throw new Error('Plugin tool already registered.');
          staged.set(id, terminalTool(key, tool, source, lifetime.signal));
        },
        registerCommand(key, command) {
          if (!registering || !/^[a-z][a-z0-9_-]*$/.test(key) || typeof command.handler !== 'function' ||
              typeof command.description !== 'string' || !command.description.trim()) throw new Error('Invalid plugin command.');
          if (reserved.has(key) || localCommand('/' + key) || commands.has(key) || pending.has(key)) {
            throw new InputRejected('Command /' + key + ' is already registered.');
          }
          pending.set(key, {description: command.description, handler: command.handler});
        },
        onDispose(cleanup) {
          if (!registering || typeof cleanup !== 'function') throw new Error('Invalid cleanup.');
          cleanups.push(cleanup);
        },
      });
      registering = false;
      if (!hooks && !pending.size && !staged.size && !cleanups.length) {lifetime.abort(); statuses.push(name + ' · inactive'); continue;}
      // Publish the entire extension only after activation succeeds.
      for (const [id, tool] of staged) tools.set(id, tool);
      sources.set(source, session);
      for (const [key, command] of pending) commands.set(key, {...command, session});
      plugins.push({name, hooks: hooks ?? {}, session, close});
      statuses.push([name, 'active', ...[...pending.keys()].map(key => '/' + key), ...[...staged.values()].map(t => t.registration.definition.name)].join(' · '));
      if (hooks?.restore && prior?.[name] !== undefined) {
        try {await hooks.restore(prior[name]);}
        catch {native.activeSession().systemNotice('Could not restore ' + name + '. Reconnect manually.', 'command_error');}
      }
    } catch (error) {
      registering = false;
      await close();
      statuses.push(name + ' · failed' + (error instanceof InputRejected ? ' · ' + error.message : ''));
      notice(name);
    }
  }
  const definitions: CommandDefinition[] = [{name: 'plugins', description: 'Inspect terminal plugins and commands', usage: '/plugins', argument: 'none'}];
  for (const [name, command] of commands) definitions.push({name, description: command.description, usage: '/' + name, argument: 'none'});
  const application: Terminal = Object.create(native);
  application.commandContext = actorId => {
    const base = native.commandContext(actorId);
    return {...base, terminalCommands: definitions,
      customCommands: (base.customCommands ?? []).filter(c => c.name !== 'plugins' && !commands.has(c.name))};
  };
  let closing: Promise<void> | undefined;
  application.submit = async (raw, source, delivery) => {
    if (closing) throw new InputRejected('Terminal is closing.');
    const text = raw.trim();
    if (!text.startsWith('/')) return native.submit(raw, source, delivery);
    const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text);
    const key = match?.[1]?.toLowerCase();
    const command = key && commands.get(key);
    if (!command && key !== 'plugins') return native.submit(raw, source, delivery);
    if (delivery?.mode === 'steer') throw new InputRejected('Submit plugin commands with Enter.');
    if (command) return command.handler(match?.[2] ?? '', command.session());
    native.activeSession().systemNotice(statuses.join('\n') || 'No terminal plugins installed.', 'command_result');
  };
  function bind() {
    if (!tools.size) return () => {};
    const active = native.activeSession();
    return active.terminalTools.bind([...tools.values()], source => {
      if (active !== native.activeSession() || active.isChanging() || active.authentication.getSnapshot()) {
        throw new InputRejected('Plugin session unavailable.');
      }
      return sources.get(source)!();
    });
  }
  let unbind = bind();
  const unsubscribe = native.subscribeSession(() => {
    unbind();
    unbind = bind();
    for (const {name, hooks, session} of plugins) {
      try {void hooks.sessionChanged?.(session())?.catch(() => notice(name));} catch {notice(name);}
    }
  });
  application.close = () => closing ??= (async () => {
    unsubscribe();
    unbind();
    try {await Promise.all(plugins.map(plugin => plugin.close()));} finally {await native.close();}
  })();

  function snapshot() {
    const states: Record<string, unknown> = {};
    for (const {name, hooks} of plugins) {
      const value = hooks.snapshot?.();
      if (value === undefined) continue;
      try {
        const json = JSON.stringify(value);
        if (Buffer.byteLength(json) > 16384) throw new Error();
        states[name] = JSON.parse(json);
      } catch {
        native.activeSession().systemNotice('Skipping invalid or oversized reload state for ' + name + '.', 'command_error');
      }
    }
    return states;
  }
  // withBuildReload reads the boot version once, then checks installed files only for explicit reloads.
  let boot = true;
  return {
    application,
    version() {
      const build = readBuild();
      const files = boot ? installed : scan();
      boot = false;
      return build && build + JSON.stringify(files);
    },
    snapshot,
  };
}
