import type {createTerminalApplication} from '../../../dist/src/application.js';
import type {SessionApplication} from '../../../dist/src/project-host.js';
import {DIRECTOR_ID} from '../../../dist/src/runtime/director-id.js';
import {InputRejected} from '../../../dist/src/runtime/input-rejected.js';
import {OrcaCli, terminalId, type OrcaMessage} from './orca-cli.js';
import {ORCA_MESSAGE} from './prompt.js';

type Terminal = Awaited<ReturnType<typeof createTerminalApplication>>;
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
const live = new Set<string>();
const limit = 6;
const listening = (attempts: Set<string>) => attempts.size < limit ? 'Listening' : 'Notifications only. Reconnect to allow more messages';

/** Only the final answer of this exact activity may leave the terminal. Never forward a steered human turn. */
async function answer(app: SessionApplication, message: OrcaMessage, signal: AbortSignal) {
  signal.throwIfAborted();
  const task = app.ensemble.dispatch(DIRECTOR_ID, ORCA_MESSAGE + '\n' + JSON.stringify({subject: message.subject, body: message.body}), 'orca',
    {inputKind: 'collaboration', captureReply: true, taskTitle: 'Orca · ' + (clean(message.subject).slice(0, 90) || 'Message')});
  signal.addEventListener('abort', task.cancel, {once: true});
  try {await task.done;} finally {signal.removeEventListener('abort', task.cancel);}
  signal.throwIfAborted();
  if (app.store.activities.get(app.sessionId, task.activityId)?.status !== 'completed') return;
  const text = task.reply;
  if (!text) return;
  const body = /^<orca-reply>([\s\S]*?)<\/orca-reply>$/.exec(text)?.[1]?.trim();
  if (body && body.length <= 8000 && !/<\/?orca-reply>|\0/.test(body)) return body;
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
  app: SessionApplication;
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
  constructor(private readonly env: NodeJS.ProcessEnv, private readonly cwd: string, private readonly current: () => SessionApplication,
    private readonly prepare: (app: SessionApplication, signal: AbortSignal) => Promise<void>) {}

  snapshot(app: SessionApplication): Restart {
    const link = this.link;
    if (!link) return {sessionId: app.sessionId};
    if (!link.waiting || link.app !== app || link.controller.signal.aborted) throw new InputRejected('Wait for Orca to finish this batch before restarting.');
    return {sessionId: app.sessionId, pairing: {peer: link.peer, persistent: app.isPersistent(), mode: app.permissions.mode, attempts: [...link.attempts], seen: [...link.seen]}};
  }

  async command(app: SessionApplication, text: string, resume?: Pairing) {
    const terminal = this.env.ORCA_TERMINAL_HANDLE ?? '';
    const show = (message: string) => app.systemNotice('Orca · ' + message, 'command_result', DIRECTOR_ID);
    const [, action, peer, ...extra] = text.split(/\s+/);
    const cli = new OrcaCli(this.env.ORCA_CLI_COMMAND || (this.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca'), terminal, [], this.env);
    if (!action) {
      const link = this.link;
      if (link) return show('Terminal ' + terminal + '\n' + link.status + ' · ' + link.peer + ' · Permissions ' + app.permissions.mode + '\nUse /orca disconnect to stop.');
      return app.surfaces.openPicker({
        title: 'Connect to Orca', current: '',
        description: 'Trust this terminal with session answers, tokens and tools under ' + app.permissions.mode + ' permissions.',
        emptyText: 'Open another Orca terminal in this project, then run /orca again.',
      }, async signal => ({
        items: (await cli.peers(this.cwd, signal)).map(({id, title}) => ({id, label: clean(title).slice(0, 90) || 'Terminal', detail: id})),
      }), async id => {
        if (app !== this.current() || app.isChanging()) throw new InputRejected('Session changed. Open /orca again.');
        await this.command(app, '/orca connect ' + id);
        return {};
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
        show(link.attempts.size >= limit ? link.status : 'Listening to ' + peer + ' in this session. Messages can use tokens, run tools under ' + app.permissions.mode + ' permissions and share answers from this conversation. Switching sessions disconnects.');
        resolve();
      }).catch(error => {
        if (!ready) reject(controller.signal.aborted ? new InputRejected('Orca connection cancelled.') : error);
        else if (!controller.signal.aborted) app.systemNotice('Orca disconnected. Check the terminal, project and Orca CLI before reconnecting.', 'task_notice', DIRECTOR_ID);
      }).finally(() => {
        live.delete(terminal);
        if (this.link === link) delete this.link;
      });
    });
  }

  stopUnless(current: SessionApplication) {
    if (this.link && this.link.app !== current) {
      void this.stop();
      current.systemNotice('Orca disconnected on session change.', 'task_notice', DIRECTOR_ID);
    }
  }
  async stop() {
    const link = this.link;
    link?.controller.abort();
    await link?.done;
  }

  private async listen(link: Connection, cli: OrcaCli, ready: () => void) {
    const {app, peer, controller: {signal}} = link;
    const notice = (text: string) => app.systemNotice('Orca · ' + text, 'task_notice', DIRECTOR_ID);
    if (!await cli.sameProject(peer, this.cwd, signal)) throw new InputRejected('Both Orca terminals must be connected to this project.');
    signal.throwIfAborted();
    ready();
    const respond = async (message: OrcaMessage) => {
      const {id} = message;
      let reply: string | undefined;
      try {reply = await answer(app, message, signal);}
      catch {return 'Could not answer ' + id + '.';}
      signal.throwIfAborted();
      if (!reply || !await cli.sameProject(peer, this.cwd, signal)) return 'No public reply sent for ' + id + '.';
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
        await this.prepare(app, signal);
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

export async function activate(native: Terminal, {cwd, env, state}: {cwd: string; env: NodeJS.ProcessEnv; state: unknown}) {
  if (!terminalId.test(env.ORCA_TERMINAL_HANDLE ?? '')) return;
  const application = withOrca(native, cwd, env);
  if (state) {
    try {await application.restorePairing(state as Restart);}
    catch {native.activeSession().systemNotice('Orca disconnected. Check the project and permissions before reconnecting.');}
  }
  return {application, snapshot: application.prepareReload};
}

export function withOrca(native: Terminal, cwd: string, env: NodeJS.ProcessEnv) {
  const link = new OrcaLink(env, cwd, native.activeSession, async (app, signal) => {
    if (app !== native.activeSession() || await app.journal.pending(app.sessionId) || app !== native.activeSession()) {
      throw new InputRejected('The selected session is no longer available.');
    }
    signal.throwIfAborted();
    await native.persistSession();
    if (app !== native.activeSession() || app.isChanging() || app.authentication.getSnapshot()) {
      throw new InputRejected('Finish the session change first.');
    }
  });
  const unsubscribe = native.subscribeSession(() => link.stopUnless(native.activeSession()));
  const wrapped: Terminal & {prepareReload(): Restart; restorePairing(state: Restart): Promise<void>} = Object.create(native);
  wrapped.restorePairing = async ({sessionId, pairing}) => {
    if (!pairing) return;
    const app = native.activeSession();
    if (app.sessionId !== sessionId || app.isPersistent() !== pairing.persistent || app.permissions.mode !== pairing.mode) {
      throw new InputRejected('Session or permissions changed. Reconnect manually.');
    }
    await link.command(app, '/orca connect ' + pairing.peer, pairing);
  };
  wrapped.prepareReload = () => {
    const target = link.snapshot(native.activeSession());
    void link.stop();
    return target;
  };
  wrapped.commandContext = () => {
    const context = native.commandContext();
    return {...context, terminalCommands: [...(context.terminalCommands ?? []),
      {name: 'orca', usage: '/orca', description: 'Choose a trusted Orca terminal or inspect the connection', argument: 'none'}]};
  };
  wrapped.submit = async (raw, source, delivery) => {
    const text = raw.trim();
    if (!/^\/orca(?:\s|$)/i.test(text)) return native.submit(raw, source, delivery);
    if (delivery?.mode === 'steer') throw new InputRejected('Submit Orca commands with Enter.');
    await link.command(native.activeSession(), text);
  };
  wrapped.close = async () => {
    unsubscribe();
    try {await link.stop();} finally {await native.close();}
  };
  return wrapped;
}
