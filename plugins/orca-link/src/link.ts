import type {TerminalPluginAPI, TerminalSession, TerminalHooks} from '../../../dist/src/terminal-plugin.js';
import {InputRejected} from '../../../dist/src/runtime/input-rejected.js';
import {OrcaCli, terminalId} from './orca-cli.js';
import {watchReports} from './reports.js';
import {ORCA_MESSAGE} from './prompt.js';
import {registerMessaging} from './messaging.js';

const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
const live = new Set<string>();
const recentIds = 128;
function remember(ids: Set<string>, id: string) {
  ids.add(id);
  if (ids.size > recentIds) ids.delete(ids.values().next().value!);
}

interface Pairing {
  peer: string;
  persistent: boolean;
  mode: string;
  attempts: string[];
  seen: string[];
}

/** Transferred over private parent/child IPC only. Never persisted or accepted from a peer. */
export interface Restart {
  sessionId: string;
  pairing?: Pairing;
}

interface Connection {
  app: TerminalSession;
  peer: string;
  controller: AbortController;
  done: Promise<void>;
  status: string;
  waiting: boolean;
  attempts: Set<string>;
  seen: Set<string>;
}

/** One consumer per terminal. A connection belongs to the session instance that opened it. */
class OrcaLink {
  private link?: Connection;
  private requests = new AbortController();
  private readonly received = new Map<string, {id: string; run: string; signal: AbortSignal}>();
  private processing = 0;
  constructor(private readonly env: NodeJS.ProcessEnv, private readonly cwd: string, private readonly current: () => TerminalSession) {}

  snapshot(app: TerminalSession): Restart {
    if (this.processing) throw new InputRejected('Wait for Orca to finish this batch before restarting.');
    const link = this.link;
    if (!link) return {sessionId: app.sessionId};
    if (!link.waiting || link.app !== app || link.controller.signal.aborted) throw new InputRejected('Wait for Orca to finish this batch before restarting.');
    return {sessionId: app.sessionId, pairing: {peer: link.peer, persistent: app.persistent, mode: app.permissionMode, attempts: [...link.attempts], seen: [...link.seen]}};
  }

  async command(app: TerminalSession, text: string, resume?: Pairing) {
    const terminal = this.env.ORCA_TERMINAL_HANDLE ?? '';
    const show = (message: string) => app.notice('Orca · ' + message, 'command_result');
    const [action, peer, ...extra] = text.split(/\s+/);
    const cli = new OrcaCli(this.env.ORCA_CLI_COMMAND || (this.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca'), terminal, [], this.env);
    if (!action) {
      const link = this.link;
      if (link) return show('Terminal ' + terminal + '\n' + link.status + ' · ' + link.peer + ' · Permissions ' + app.permissionMode + '\nUse /orca disconnect to stop.');
      return app.pick({
        title: 'Connect to Orca',
        description: 'Messages can use tokens and tools under ' + app.permissionMode + ' permissions. Choose a trusted terminal.',
        emptyText: 'No other online agents recognized in this project. Use /orca connect <id> for a trusted terminal.',
      }, async signal => (await cli.peers(this.cwd, signal)).map(({id, title}) => ({id, label: clean(title).slice(0, 90) || 'Terminal', detail: id})), async id => {
        if (app !== this.current()) throw new InputRejected('Session changed. Open /orca again.');
        await this.command(app, 'connect ' + id);
      });
    }
    if (action === 'disconnect' && !peer) {
      await this.stop();
      return show('Disconnected.');
    }
    if (action !== 'connect' || !peer || extra.length || !terminalId.test(peer)) throw new InputRejected('Usage: /orca [connect <terminal> | disconnect | reports]');
    if (!terminalId.test(terminal)) throw new InputRejected('Start Logox in an Orca terminal to connect.');
    if (terminal === peer) throw new InputRejected('Choose a different Orca terminal.');
    if (this.link || live.has(terminal)) throw new InputRejected('An Orca listener already owns this terminal. Disconnect it first.');
    const controller = new AbortController();
    const link: Connection = {controller, peer, app, status: 'Connecting', done: Promise.resolve(),
      waiting: false, attempts: new Set(resume?.attempts), seen: new Set(resume?.seen)};
    this.link = link;
    live.add(terminal);
    let ready = false;
    await new Promise<void>((resolve, reject) => {
      link.done = this.listen(link, cli, () => {
        ready = true;
        link.status = 'Listening';
        show('Listening to ' + peer + ' in this session. Messages can use tokens and run tools under ' + app.permissionMode + ' permissions. Switching sessions disconnects.');
        resolve();
      }).catch(error => {
        if (!ready) reject(controller.signal.aborted ? new InputRejected('Orca connection cancelled.') : error);
        else if (!controller.signal.aborted) app.notice('Orca disconnected. Check the terminal, project and Orca CLI before reconnecting.', 'task_notice');
      }).finally(() => {
        live.delete(terminal);
        if (this.link === link) delete this.link;
      });
    });
  }

  // Do not block mailbox refresh on a model turn: the turn may itself be awaiting a reply.
  incoming(app: TerminalSession, message: {id: string; from: string; subject: string; body: string}, run: string) {
    const {id, from} = message;
    if (this.current() !== app || this.received.has(id) || this.link?.attempts.has(id)) return;
    const {signal} = this.requests;
    this.received.set(id, {id: from, run, signal});
    this.processing++;
    void this.deliver(app, message, signal).finally(() => {this.processing--;});
  }

  private async deliver(app: TerminalSession, message: {id: string; from: string; subject: string; body: string}, signal: AbortSignal) {
    const {id, from, subject, body} = message;
    const prompt = [ORCA_MESSAGE, 'replyTo: ' + id, '', from + ' · ' + clean(subject), body].join('\n');
    try {
      await app.collaborate(prompt, 'Orca · ' + (clean(subject).slice(0, 90) || 'Message'), signal);
    } catch {
      if (!signal.aborted) app.notice('Orca · Could not process ' + id + '.', 'task_notice');
    }
  }

  recipient(app: TerminalSession, id: string) {
    const link = this.link;
    if (link?.app === app && !link.controller.signal.aborted && link.attempts.has(id)) return {id: link.peer, signal: link.controller.signal};
    return this.current() === app ? this.received.get(id) : undefined;
  }
  private resetRequests() {
    this.requests.abort();
    this.requests = new AbortController();
    this.received.clear();
  }
  stopUnless(current: TerminalSession) {
    this.resetRequests();
    if (this.link && this.link.app !== current) {
      void this.stop();
      current.notice('Orca disconnected on session change.', 'task_notice');
    }
  }
  async stop() {
    this.resetRequests();
    const link = this.link;
    link?.controller.abort();
    await link?.done;
  }

  private async listen(link: Connection, cli: OrcaCli, ready: () => void) {
    const {app, peer, controller: {signal}} = link;
    const notice = (text: string) => app.notice('Orca · ' + text, 'task_notice');
    if (!await cli.sameProject(peer, this.cwd, signal)) throw new InputRejected('Both Orca terminals must be connected to this project.');
    signal.throwIfAborted();
    ready();
    // Keep notification traffic from evicting recent collaboration IDs.
    const {attempts, seen} = link;
    while (!signal.aborted) {
      // Orca owns the mailbox. One blocking wait, no separate persisted queue or retry loop.
      const started = performance.now();
      link.waiting = true;
      const batch = await cli.wait(signal);
      link.waiting = false;
      signal.throwIfAborted();
      if (!batch.length && performance.now() - started < 1000) throw new Error('Orca wait returned prematurely.');
      for (const message of batch) {
        signal.throwIfAborted();
        const {id, from, type, subject, body} = message;
        if (seen.has(id) || attempts.has(id) || this.received.has(id)) continue;
        if (from !== peer || (type !== 'question' && type !== 'handoff') || subject.length > 512 || body.length > 8000 ||
            !await cli.sameProject(peer, this.cwd, signal)) {
          remember(seen, id);
          if (!signal.aborted) notice(clean(type).slice(0, 30) + ' from ' + from.slice(0, 110) + ' · ' + clean(subject + ' ' + body).slice(0, 300));
          continue;
        }
        signal.throwIfAborted();
        if (this.received.has(id)) continue;
        remember(attempts, id);
        link.status = 'Processing';
        await this.deliver(app, message, signal);
        signal.throwIfAborted();
        link.status = 'Listening';
      }
    }
  }
}

function pairingState(value: unknown): value is Pairing {
  if (!value || typeof value !== 'object') return false;
  const p = value as Pairing;
  const ids = (list: unknown) => Array.isArray(list) && list.length <= recentIds &&
    list.every(id => typeof id === 'string' && !!id);
  return typeof p.peer === 'string' && terminalId.test(p.peer) && typeof p.mode === 'string' &&
    typeof p.persistent === 'boolean' && ids(p.attempts) && ids(p.seen);
}

export function activate(api: TerminalPluginAPI): TerminalHooks | undefined {
  if (!terminalId.test(api.env.ORCA_TERMINAL_HANDLE ?? '')) return;
  const link = new OrcaLink(api.env, api.cwd, api.session);
  const cli = new OrcaCli(api.env.ORCA_CLI_COMMAND || (api.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca'), api.env.ORCA_TERMINAL_HANDLE!, [], api.env);
  const watch = (app: TerminalSession) => watchReports(app, cli, api.cwd, (message, run) => link.incoming(app, message, run));
  let reports = watch(api.session());
  registerMessaging(api, cli, (app, id) => link.recipient(app, id));
  api.registerCommand('orca', {
    description: 'Connect a trusted Orca terminal or refresh session reports with /orca reports',
    handler(args, app) {
      if (args === 'reports') return reports.manual();
      if (args === 'disconnect') reports.disconnect();
      return link.command(app, args);
    },
  });
  api.onDispose(async () => {await Promise.all([link.stop(), reports.stop()]);});
  return {
    sessionChanged(session) {
      link.stopUnless(session);
      const done = reports.stop();
      reports = watch(session);
      return done;
    },
    snapshot: () => link.snapshot(api.session()),
    async restore(value) {
      const {sessionId, pairing} = value as Restart;
      if (!pairing) return;
      const app = api.session();
      if (!pairingState(pairing) || app.sessionId !== sessionId || app.persistent !== pairing.persistent || app.permissionMode !== pairing.mode) {
        throw new InputRejected('Session or permissions changed. Reconnect manually.');
      }
      await link.command(app, 'connect ' + pairing.peer, pairing);
    },
  };
}
