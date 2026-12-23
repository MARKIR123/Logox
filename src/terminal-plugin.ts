import {stripVTControlCharacters} from 'node:util';
import type {createTerminalApplication} from './application.js';
import {messageFrame, changedIndices, type MessageFrame} from './runtime/message-frame.js';
import {isOpenStep, type Message} from './runtime/contracts.js';
import type {ToolCall} from './runtime/messages.js';
import {DIRECTOR_ID} from './runtime/director-id.js';
import {InputRejected} from './runtime/input-rejected.js';

import {receiptId} from './runtime/system-events.js';
import {EXTERNAL_REPLY} from './runtime/provenance.js';
import {externalReplies} from './prompts/collaboration/external.js';

type ReplyTarget = {readonly activityId: string; readonly callId: string; readonly receiptId: string};
interface Report {key: string; sender: string; title: string; body: string; time?: number}
export interface ToolReceipt {readonly name: string; readonly arguments: string; readonly text: string; readonly time: number;
  readonly receipt?: string; readonly replyTo?: ReplyTarget; readonly live?: boolean}

/** Only finished command-bearing calls and runtime job receipts, not human or assistant prose. */
function collectReceipts(message: Message, out: ToolReceipt[], source: string, live: boolean) {
  const time = message.time ?? 0;
  if (message.notice?.kind === 'shell' && message.notice.jobId) {
    out.push({name: 'ShellJob', arguments: JSON.stringify({id: message.notice.jobId}), text: message.text, time});
    return;
  }
  if (message.kind !== 'tool' || !message.step || isOpenStep(message.step)) return;
  const add = (call: ToolCall, text: string) => {
    if (call.name !== 'Shell' && call.name !== 'ShellJob' && call.name !== 'Write' && call.name !== 'Edit') return;
    out.push({name: call.name, arguments: call.arguments, text: text.startsWith(call.name + '\n') ? text.slice(call.name.length + 1) : text, time});
  };
  const {state, call, script} = message.step;
  const receipt = message.step.facts?.pluginReceipt;
  if (call && receipt?.source === source) {
    out.push({name: call.name, arguments: call.arguments, time, receipt: receipt.receipt, live,
      ...(message.activityId ? {replyTo: {activityId: message.activityId, callId: call.id, receiptId: receiptId(receipt.receipt)}} : {}),
      text: message.text.startsWith(call.name + '\n') ? message.text.slice(call.name.length + 1) : message.text});
  }
  if (state === 'completed' && call) add(call, message.text);
  for (const child of script ?? []) if (child.state === 'completed') add(child.call, child.text);
}

export interface TerminalSession {
  readonly sessionId: string;
  readonly permissionMode: string;
  readonly persistent: boolean;
  /** Replays this session's command receipts, then follows new ones. */
  onToolReceipts(listener: (receipts: readonly ToolReceipt[]) => void): () => void;
  /** Display only. Does not enqueue work, deliver model input or acknowledge remote mail. */
  report(input: Report): void;
  /** Display matched replies once. Only a live send can continue work. */
  replies(inputs: readonly (Report & {replyTo: ReplyTarget})[]): Promise<void>;
  notice(text: string, kind?: 'command_result' | 'task_notice'): void;
  pick(spec: {title: string; description: string; emptyText: string},
    load: (signal: AbortSignal) => Promise<{id: string; label: string; detail?: string}[]>,
    select: (id: string) => Promise<void>): Promise<void>;
  collaborate(prompt: string, title: string, signal: AbortSignal): Promise<void>;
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
  registerTool(name: string, tool: import('./extensions/terminal-tools.js').TerminalTool): void;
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
  const live = new Set<string>();
  const queued = new Map<string, () => void>();
  let epoch = 0;
  const reset = () => {
    epoch++;
    live.clear();
    for (const cancel of queued.values()) cancel();
    queued.clear();
  };
  const off = native.subscribeSession(reset);
  lifetime.addEventListener('abort', () => {off(); reset();}, {once: true});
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
    const known = new Map<string, {subject: string; id: string}>();
    const targetKey = (target: ReplyTarget) => JSON.stringify([target.activityId, target.callId, target.receiptId]);
    const display = ({key, sender, title, body, time}: Report, replyTo?: ReplyTarget) => {
      check();
      const label = (s: string) => stripVTControlCharacters(s).replace(/[\p{Cc}\u2028\u2029]/gu, ' ').trim();
      const name = label(sender);
      const text = stripVTControlCharacters(body).replace(/\r\n?/g, '\n').replace(/(?![\n\t])\p{Cc}/gu, '');
      if (!name || !key || !text.trim()) throw new InputRejected('Incomplete plugin report.');
      const now = Date.now();
      return app.externalReport({source, key, sender: name, ...(replyTo ? {replyTo} : {})}, label(title), text,
        time !== undefined && time > 0 && time <= now ? time : now) ? {sender: name, body: text} : undefined;
    };
    const session: TerminalSession = {
      sessionId: app.sessionId,
      get permissionMode() {return app.permissions.mode;},
      get persistent() {return app.isPersistent();},
      notice(text, kind = 'task_notice') {app.systemNotice(text, kind, DIRECTOR_ID);},
      report(input) {display(input);},
      async replies(inputs) {
        check();
        const current = epoch;
        const groups = new Map<string, {sender: string; subject: string; body: string}[]>();
        for (const input of inputs) {
          const {activityId, callId} = input.replyTo;
          const receipt = known.get(targetKey(input.replyTo));
          if (!receipt) throw new InputRejected('Unknown plugin receipt.');
          const shown = display(input, {activityId, callId, receiptId: input.replyTo.receiptId});
          if (!shown || !live.has(receipt.id)) continue;
          const group = groups.get(activityId) ?? [];
          group.push({...shown, subject: receipt.subject});
          groups.set(activityId, group);
        }
        for (const [activityId, group] of groups) {
          if (epoch !== current) return;
          const message = externalReplies(group);
          const {ensemble, store, sessionId} = app;
          const active = ensemble.getActiveTask(DIRECTOR_ID);
          // A second batch can arrive while a continuation is running or being stopped.
          const continuation = active?.source === EXTERNAL_REPLY && active.origin.resumeTaskId === activityId;
          const recipient = continuation ? active.activityId : activityId;
          if (await ensemble.injectTaskMessage(DIRECTOR_ID, message, EXTERNAL_REPLY, undefined, 'queue', {reply: true, activityId: recipient})) continue;
          const wake = () => {
            if (epoch !== current || lifetime.aborted || app !== native.activeSession() || app.isChanging() || app.authentication.getSnapshot()) return;
            const original = store.activities.get(sessionId, activityId);
            if (original?.status !== 'completed' || original.ownerId !== DIRECTOR_ID) return;
            if (store.getSnapshot().activities.some(a => a.resumeTaskId === activityId && a.ownerId === DIRECTOR_ID && a.status === 'cancelled')) return;
            const task = ensemble.dispatch(DIRECTOR_ID, message, EXTERNAL_REPLY, {inputKind: 'collaboration',
              rootActivityId: original.rootActivityId ?? activityId, resumeTaskId: activityId, taskTitle: 'External replies'});
            queued.set(task.activityId, () => {if (store.activities.get(sessionId, task.activityId)?.status === 'queued') task.cancel();});
            void task.done.then(() => queued.delete(task.activityId));
          };
          // The final drain may already be sealed. Wait for its outcome without stalling the plugin's receive loop.
          if (active?.activityId === recipient) void active.done.then(wake).catch(() => app.systemNotice('External reply not delivered.', 'command_error'));
          else wake();
        }
      },
      onToolReceipts(listener) {
        lifetime.throwIfAborted();
        let previous: MessageFrame | undefined;
        const seen = new Set<string>();
        const publish = () => {
          if (lifetime.aborted || app !== native.activeSession()) return;
          const frame = messageFrame(app.store.getSnapshot());
          const following = !!previous;
          const delta = previous && changedIndices(previous, frame);
          previous = frame;
          const receipts: ToolReceipt[] = [];
          const visit = (message: Message) => {
            if (seen.has(message.id)) return;
            const before = receipts.length;
            collectReceipts(message, receipts, source, following);
            const target = receipts[before]?.replyTo;
            if (target) {
              known.set(targetKey(target), {subject: message.step?.facts?.outbound?.summary ?? '', id: message.id});
              if (following && message.step?.state !== 'cancelled') live.add(message.id);
            }
            if (receipts.length !== before) seen.add(message.id);
          };
          if (delta) {for (const i of delta) visit(frame.at(i)!);}
          else {for (let i = 0; i < frame.length; i++) visit(frame.at(i)!);}
          if (receipts.length) listener(receipts);
        };
        publish();
        const off = app.store.subscribeTo(['messages'], () => {
          try {publish();} catch {stop(); app.systemNotice('Plugin receipt listener stopped: ' + source, 'command_error', DIRECTOR_ID);}
        });
        const stop = () => {off(); lifetime.removeEventListener('abort', stop);};
        lifetime.addEventListener('abort', stop, {once: true});
        return stop;
      },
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
          inputKind: 'collaboration', taskTitle: title,
        });
        signal.addEventListener('abort', task.cancel, {once: true});
        try {await task.done;} finally {signal.removeEventListener('abort', task.cancel);}
        signal.throwIfAborted();
        if (app.store.activities.get(app.sessionId, task.activityId)?.status !== 'completed') throw new Error('Collaboration did not complete.');
      },
    };
    sessions.set(app, Object.freeze(session));
    return session;
  };
}
