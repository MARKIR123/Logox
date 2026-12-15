import type {createTerminalApplication} from './application.js';
import {DIRECTOR_ID} from './runtime/director-id.js';
import {InputRejected} from './runtime/input-rejected.js';

export interface TerminalSession {
  readonly sessionId: string;
  readonly permissionMode: string;
  readonly persistent: boolean;
  notice(text: string, kind?: 'command_result' | 'task_notice'): void;
  pick(spec: {title: string; description: string; emptyText: string},
    load: (signal: AbortSignal) => Promise<{id: string; label: string; detail?: string}[]>,
    select: (id: string) => Promise<void>): Promise<void>;
  collaborate(prompt: string, title: string, signal: AbortSignal): Promise<string | undefined>;
}

export interface TerminalCommand {
  description: string;
  handler(args: string, session: TerminalSession): void | Promise<void>;
}

/** Trusted Node code. The API narrows the host contract, it does not sandbox a module. */
export interface TerminalPluginAPI {
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  session(): TerminalSession;
  registerCommand(name: string, command: TerminalCommand): void;
  onDispose(cleanup: () => void | Promise<void>): void;
}

export interface TerminalHooks {
  sessionChanged?(session: TerminalSession): void | Promise<void>;
  snapshot?(): unknown;
  restore?(state: unknown): Promise<void>;
}

export type Terminal = Awaited<ReturnType<typeof createTerminalApplication>>;

/** Bind each callback to its original session instance, even across a rewind with the same ID. */
export function pluginSessions(native: Terminal, source: string, lifetime: AbortSignal) {
  const sessions = new WeakMap<object, TerminalSession>();
  return () => {
    const app = native.activeSession();
    const found = sessions.get(app);
    if (found) return found;
    const check = () => {
      lifetime.throwIfAborted();
      if (app !== native.activeSession() || app.isChanging() || app.authentication.getSnapshot()) {
        throw new InputRejected('Session changed or unavailable. Try again.');
      }
    };
    const session: TerminalSession = {
      sessionId: app.sessionId,
      get permissionMode() {return app.permissions.mode;},
      get persistent() {return app.isPersistent();},
      notice(text, kind = 'task_notice') {app.systemNotice(text, kind, DIRECTOR_ID);},
      async pick(spec, load, select) {
        check();
        await app.surfaces.openPicker({...spec, current: ''}, async signal => ({items: await load(signal)}),
          async id => {check(); await select(id); return {};});
      },
      async collaborate(prompt, title, request) {
        const signal = AbortSignal.any([lifetime, request]);
        check();
        signal.throwIfAborted();
        if (await app.journal.pending(app.sessionId)) throw new InputRejected('Session rewind is unfinished.');
        check();
        signal.throwIfAborted();
        await native.persistSession();
        check();
        signal.throwIfAborted();
        const task = app.ensemble.dispatch(DIRECTOR_ID, prompt, source, {
          inputKind: 'collaboration', captureReply: true, taskTitle: title,
        });
        signal.addEventListener('abort', task.cancel, {once: true});
        try {await task.done;} finally {signal.removeEventListener('abort', task.cancel);}
        signal.throwIfAborted();
        if (app === native.activeSession() && app.store.activities.get(app.sessionId, task.activityId)?.status === 'completed') return task.reply;
      },
    };
    sessions.set(app, Object.freeze(session));
    return session;
  };
}
