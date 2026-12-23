import {spawn} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import {relative} from 'node:path';
import {terminate} from '../../../dist/src/extensions/process.js';

export interface OrcaMessage {
  id: string;
  from: string;
  type: string;
  subject: string;
  body: string;
}

export const terminalId = /^term_[a-zA-Z0-9_-]{1,100}$/;
const waitMs = 120_000;
const maxBytes = 4 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(value);
}

function message(value: unknown): OrcaMessage {
  if (object(value)) {
    const {id, from, type, subject, body} = value;
    if (identifier(id) && identifier(from) && typeof type === 'string' && type &&
        typeof subject === 'string' && typeof body === 'string') return {id, from, type, subject, body};
  }
  throw new Error('Invalid Orca message.');
}

function abortError(): Error {
  return new DOMException('Orca request cancelled.', 'AbortError');
}

export class OrcaCli {
  constructor(private readonly executable: string, private readonly terminal: string, private readonly prefix: readonly string[] = [], private readonly env = process.env) {}

  async sameProject(peer: string, cwd: string, signal: AbortSignal): Promise<boolean> {
    return (await this.peers(cwd, signal, peer)).some(item => item.id === peer);
  }

  async peers(cwd: string, signal: AbortSignal, target?: string) {
    const data = await this.run('list', ['--worktree', 'current'], signal);
    const terminals = object(data.result) ? data.result.terminals : undefined;
    if (!Array.isArray(terminals)) throw new Error('Invalid Orca terminal list.');
    const root = await realpath(cwd);
    const paths = new Map<string, boolean>();
    const peers = new Map<string, {id: string; title: string; identity?: string}>();
    for (const entry of terminals) {
      if (!object(entry) || typeof entry.handle !== 'string' || !terminalId.test(entry.handle) ||
          (target && entry.handle !== this.terminal && entry.handle !== target) ||
          entry.connected !== true || entry.orphaned || typeof entry.worktreePath !== 'string' || !entry.worktreePath) continue;
      // Identity filters discovery only, not the local endpoint or an explicit connection.
      if (!target && entry.handle !== this.terminal && (typeof entry.agentIdentity !== 'string' || !entry.agentIdentity.trim())) continue;
      const path = entry.worktreePath;
      if (!paths.has(path)) paths.set(path, await realpath(path).then(p => relative(root, p) === '', () => false));
      if (paths.get(path)) peers.set(entry.handle, {id: entry.handle,
        ...(typeof entry.agentIdentity === 'string' ? {identity: entry.agentIdentity} : {}), title: typeof entry.title === 'string' ? entry.title : ''});
    }
    return peers.delete(this.terminal) ? [...peers.values()] : [];
  }

  async currentRun(signal: AbortSignal): Promise<string> {
    const {result} = await this.run('run-current', [], signal);
    if (!object(result) || typeof result.runId !== 'string' || !/^run_[\w-]{1,120}$/.test(result.runId)) {
      throw new Error('No current Orca run.');
    }
    return result.runId;
  }

  async ask(peer: string, subject: string, body: string, run: string, signal: AbortSignal) {
    const {result} = await this.run('send', ['--to', peer, '--type', 'question', '--subject', subject, '--body-file', '-'], signal, body);
    if (!object(result) || typeof result.messageId !== 'string' || !/^msg_[\w-]{1,120}$/.test(result.messageId) ||
        (result.runId !== undefined && result.runId !== run)) throw new Error('Orca send unconfirmed.');
    return result.messageId;
  }

  async reply(id: string, body: string, signal: AbortSignal, run?: string) {
    const args = ['--id', id, '--body-file', '-'];
    if (run) args.push('--run', run);
    const {result} = await this.run('reply', args, signal, body);
    if (!object(result) || typeof result.messageId !== 'string' || !/^msg_[\w-]{1,120}$/.test(result.messageId)) throw new Error('Orca reply unconfirmed.');
    return result.messageId;
  }

  async reports(signal: AbortSignal, run?: string): Promise<{runId: string; messages: unknown[]}> {
    const args = ['--all', '--full'];
    if (run !== undefined) {
      if (!/^run_[\w-]{1,120}$/.test(run)) throw new Error('Invalid Orca run.');
      args.push('--run', run);
    }
    const {result} = await this.run('check', args, signal);
    if (!object(result) || !identifier(result.runId) || (run && result.runId !== run) || !Array.isArray(result.messages)) throw new Error('Invalid Orca report response.');
    return {runId: result.runId, messages: result.messages};
  }

  async wait(signal: AbortSignal): Promise<OrcaMessage[]> {
    const data = await this.run('check', ['--terminal', this.terminal, '--wait', '--timeout-ms', String(waitMs)], signal);
    const messages = object(data.result) ? data.result.messages : undefined;
    if (Array.isArray(messages)) return messages.map(message);
    throw new Error('Invalid Orca check response.');
  }

  private async run(command: 'check' | 'list' | 'run-current' | 'send' | 'reply', args: string[], signal: AbortSignal, body?: string): Promise<Record<string, unknown>> {
    if (signal.aborted) throw abortError();
    if (!identifier(this.terminal)) throw new Error('Invalid Orca terminal.');
    const checking = args.includes('--wait');
    const {stdout, code} = await this.execute([...this.prefix, command === 'list' ? 'terminal' : 'orchestration', command, ...args, '--json'],
      checking ? waitMs + 15_000 : 30_000, signal, body);
    if (code !== 0) throw new Error(`Orca ${command} failed (exit ${code}).`);
    // Never propagate native process errors, JSON excerpts or CLI diagnostics: all may contain the body.
    let data: unknown;
    try {data = JSON.parse(stdout);} catch {data = undefined;}
    if (!object(data)) throw new Error('Invalid Orca JSON response.');
    if (data.ok === false || data.error != null) throw new Error(`Orca ${command} failed.`);
    if (data.ok !== true) throw new Error('Invalid Orca response.');
    return data;
  }

  private execute(args: string[], deadline: number, signal: AbortSignal, body?: string): Promise<{stdout: string; code: number}> {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.executable, args, {env: this.env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe']});
      } catch {reject(new Error('Could not start Orca.')); return;}

      const chunks: Buffer[] = [];
      let bytes = 0;
      let failure: Error | undefined;
      const stop = (error: Error) => {
        if (failure) return;
        failure = error;
        child.stdout.destroy();
        child.stderr.destroy();
        void terminate(child).catch(() => child.kill('SIGKILL'));
      };
      const abort = () => stop(abortError());
      const timer = setTimeout(() => stop(new Error('Orca process exceeded its deadline.')), deadline);
      signal.addEventListener('abort', abort, {once: true});
      const count = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) stop(new Error('Orca output limit exceeded.'));
      };
      // Keepalives on stderr count against the limit but are not part of the JSON protocol.
      child.stderr.on('data', count);
      child.stdout.on('data', (chunk: Buffer) => {count(chunk); if (!failure) chunks.push(chunk);});
      const readError = () => stop(new Error('Could not read Orca output.'));
      child.stdout.on('error', readError);
      child.stderr.on('error', readError);
      child.on('error', () => stop(new Error('Could not run Orca.')));
      child.stdin.on('error', () => stop(new Error('Could not write to Orca.')));
      child.stdin.end(body);
      child.once('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (failure) reject(failure);
        else if (code === null) reject(new Error('Orca process interrupted.'));
        else resolve({stdout: Buffer.concat(chunks).toString('utf8'), code});
      });
    });
  }
}
