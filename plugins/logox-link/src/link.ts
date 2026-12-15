import type {TerminalPluginAPI, TerminalSession, TerminalHooks} from '../../../dist/src/terminal-plugin.js';
import {InputRejected} from '../../../dist/src/runtime/input-rejected.js';
import {OrcaCli, terminalId, type OrcaMessage} from './orca-cli.js';
import {ORCA_MESSAGE} from './prompt.js';

const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
const live = new Set<string>();
const limit = 6;
const listening = (attempts: Set<string>) => attempts.size < limit ? 'Listening' : 'Notifications only. Reconnect to allow more messages';

/** Only the final answer of this exact activity may leave the terminal. Never forward a steered human turn. */
async function answer(app: TerminalSession, message: OrcaMessage, signal: AbortSignal) {
  const subject = clean(message.subject);
  const prompt = [ORCA_MESSAGE, subject, message.body].filter(Boolean).join('\n\n');
  const text = await app.collaborate(prompt, 'Orca · ' + (subject.slice(0, 90) || 'Message'), signal);
  // A malformed code fence can leave a private synopsis in the captured answer.
  if (text?.trim() && text.length <= 8000 && !/\0|<\s*\/?\s*synopsis\b/i.test(text)) return text;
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
  constructor(private readonly env: NodeJS.ProcessEnv, private readonly cwd: string, private readonly current: () => TerminalSession) {}

  snapshot(app: TerminalSession): Restart {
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
        description: 'Trust this terminal with session answers, tokens and tools under ' + app.permissionMode + ' permissions.',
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
    if (action !== 'connect' || !peer || extra.length || !terminalId.test(peer)) throw new InputRejected('Usage: /orca [connect <terminal> | disconnect]');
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
        link.status = listening(link.attempts);
        show(link.attempts.size >= limit ? link.status : 'Listening to ' + peer + ' in this session. Messages can use tokens, run tools under ' + app.permissionMode + ' permissions and share answers from this conversation. Switching sessions disconnects.');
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

  stopUnless(current: TerminalSession) {
    if (this.link && this.link.app !== current) {
      void this.stop();
      current.notice('Orca disconnected on session change.', 'task_notice');
    }
  }
  async stop() {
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
    const respond = async (message: OrcaMessage) => {
      const {id} = message;
      let reply: string | undefined;
      try {reply = await answer(app, message, signal);}
      catch {return 'Could not answer ' + id + '.';}
      signal.throwIfAborted();
      if (!reply || !await cli.sameProject(peer, this.cwd, signal)) return 'No reply sent for ' + id + '.';
      signal.throwIfAborted();
      try {await cli.reply(id, reply, signal);}
      catch {return 'Reply delivery unknown for ' + id + '. Not retrying.';}
      return 'Replied to ' + id + '.';
    };
    // Keep the six attempted IDs even if notifications evict them from the recent batch history.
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
        if (seen.has(id) || attempts.has(id)) continue;
        seen.add(id);
        if (seen.size > 128) seen.delete(seen.values().next().value!);
        if (from !== peer || (type !== 'question' && type !== 'handoff') || attempts.size >= limit || subject.length > 512 || body.length > 8000 ||
            !await cli.sameProject(peer, this.cwd, signal)) {
          if (!signal.aborted) notice(clean(type).slice(0, 30) + ' from ' + from.slice(0, 110) + ' · ' + clean(subject + ' ' + body).slice(0, 300));
          continue;
        }
        signal.throwIfAborted();
        attempts.add(id);
        link.status = 'Answering';
        const result = await respond(message);
        signal.throwIfAborted();
        link.status = listening(attempts);
        notice(result);
        if (attempts.size === limit && !signal.aborted) notice(link.status);
      }
    }
  }
}

function pairingState(value: unknown): value is Pairing {
  if (!value || typeof value !== 'object') return false;
  const p = value as Pairing;
  const ids = (list: unknown, max: number) => Array.isArray(list) && list.length <= max &&
    list.every(id => typeof id === 'string' && !!id);
  return typeof p.peer === 'string' && terminalId.test(p.peer) && typeof p.mode === 'string' &&
    typeof p.persistent === 'boolean' && ids(p.attempts, limit) && ids(p.seen, 128);
}

export function activate(api: TerminalPluginAPI): TerminalHooks | undefined {
  if (!terminalId.test(api.env.ORCA_TERMINAL_HANDLE ?? '')) return;
  const link = new OrcaLink(api.env, api.cwd, api.session);
  api.registerCommand('orca', {
    description: 'Choose a trusted Orca terminal or inspect the connection',
    handler: (args, app) => link.command(app, args),
  });
  api.onDispose(() => link.stop());
  return {
    sessionChanged: session => link.stopUnless(session),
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
