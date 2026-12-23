import {stripVTControlCharacters} from 'node:util';
import type {TerminalSession, ToolReceipt} from '../../../dist/src/terminal-plugin.js';
import {OrcaCli, terminalId} from './orca-cli.js';

type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
function parse(text: string): Row {
  try {const value: unknown = JSON.parse(text); if (object(value)) return value;} catch { /* Not a CLI envelope. */ }
  return {};
}
const id = (v: unknown, prefix: string): v is string => typeof v === 'string' && v.startsWith(prefix) && /^[\w-]{1,128}$/.test(v);
const label = (v: unknown) => typeof v === 'string' && /^[\w./:-]{1,64}$/.test(v) ? v : '';

// Keep the CLI receipt for worker-start only. A shell command is not evidence of an OrcaLink ask.
function command(text: string) {
  if (/^orca(?:-dev)?\s+orchestration\s+worker-start\s/.test(text)) {
    const flags = text.replace(/'[^']*'|"[^"]*"/g, '_');
    if (!/[;|&\r\n]|--help\b/.test(flags) && /\s--json(?:\s|$)/.test(flags)) return 'worker';
  }
  if (/\borca(?:-dev)?['",\s\[]+(?:orchestration['",\s]+(?:inbox|check)|terminal['",\s]+wait)\b/.test(text)) return 'check';
}

/** Per-session evidence only. A read of the inbox may trigger a refresh, never establish ownership. */
class Sent {
  private readonly jobs = new Map<string, ReturnType<typeof command>>();
  private readonly questions = new Map<string, {peer: string; run: string; name: string; replyTo: ToolReceipt['replyTo']}>();
  readonly liveRuns = new Set<string>();
  // The CLI timestamps mail to the second. Never admit a request from the
  // ambiguous second in which a session opened or a new contact was added.
  readonly contacts = new Map<string, number>();
  private readonly workers = new Map<string, Row>();
  get any() {return this.questions.size + this.workers.size > 0;}

  add({name, arguments: raw, text, receipt, replyTo, live}: ToolReceipt): boolean {
    const args = parse(raw);
    if (name === 'OrcaLink') {
      if (!receipt || args.action !== 'ask' || !Array.isArray(args.to)) return false;
      const {run, accepted} = parse(receipt);
      if (typeof run !== 'string' || !/^run_[\w-]{1,120}$/.test(run) || !Array.isArray(accepted)) return false;
      let added = false;
      for (const item of accepted) {
        if (object(item) && id(item.messageId, 'msg_') && typeof item.peer === 'string' &&
            terminalId.test(item.peer) && args.to.includes(item.peer)) {
          if (this.questions.has(item.messageId)) continue;
          added = true;
          if (replyTo) {
            if (live) this.liveRuns.add(run);
            const key = run + ':' + item.peer;
            if (!this.contacts.has(key)) this.contacts.set(key, Date.now());
          }
          this.questions.set(item.messageId, {peer: item.peer, run, replyTo, name: typeof item.name === 'string' ? item.name.slice(0, 90) : ''});
        }
      }
      return added;
    }
    let op: ReturnType<typeof command>;
    if (name === 'ShellJob' && typeof args.id === 'string') op = this.jobs.get(args.id);
    else {
      const cmd = name === 'Shell' ? args.command : args.run;
      if (typeof cmd !== 'string') return false;
      op = command(cmd.trim());
      const job = /^Background job (job-\d+) \(pid \d+\) running/.exec(text)?.[1];
      if (job) this.jobs.set(job, op); // IDs can be reused on restart.
    }
    if (!op) return false;
    if (op === 'check') return this.workers.size > 0;
    const results = text.split(/\r?\n/).filter(s => s.startsWith('{')).map(s => {
      // ShellJob clips long lines. Discard only the trailing CLI hint, never repair a partial ID.
      const row = parse(s.replace(/,"next":"[^"\\]*…$/u, '}}'));
      return row.ok === true && object(row.result) ? row.result : {};
    });
    const r = results[0];
    if (results.length !== 1 || !r || !id(r.dispatchId, 'ctx_') || !id(r.taskId, 'task_') || !id(r.runId, 'run_')) return false;
    this.workers.set(r.dispatchId, r);
    return true;
  }

  match(row: unknown, run: string, current: boolean) {
    if (!object(row) || row.run_id !== run || row.to_handle !== 'run:' + run || !id(row.id, 'msg_') ||
      typeof row.from_handle !== 'string' || !terminalId.test(row.from_handle) || typeof row.subject !== 'string' ||
      typeof row.body !== 'string' || !stripVTControlCharacters(row.body).replace(/\p{Cc}/gu, '').trim()) return;
    const time = Date.parse(String(row.created_at)) || 0;
    let model = '', replyTo: ToolReceipt['replyTo'], request = false;
    if (row.type === 'question' || row.type === 'handoff') {
      const since = this.contacts.get(run + ':' + row.from_handle);
      if (!current || since === undefined || row.thread_id != null || !/^msg_[\w-]{1,120}$/.test(row.id) ||
          typeof row.created_at !== 'string' || time <= since || time > Date.now() || row.subject.length > 512 || row.body.length > 8000) return;
      request = true;
    } else if (row.type === 'status' && id(row.thread_id, 'msg_')) {
      const sent = this.questions.get(row.thread_id);
      if (!sent || sent.peer !== row.from_handle || sent.run !== run) return;
      model = sent.name;
      replyTo = sent.replyTo;
    } else if (row.type === 'worker_done') {
      const payload = typeof row.payload === 'string' ? parse(row.payload) : row.payload;
      if (!object(payload) || !id(payload.dispatchId, 'ctx_')) return;
      const sent = this.workers.get(payload.dispatchId);
      if (!sent || sent.runId !== run || sent.taskId !== payload.taskId || sent.terminal !== row.from_handle) return;
      model = label(sent.model);
    } else return;
    return {key: row.id, peer: row.from_handle, model, title: row.subject, body: row.body, time, request, replyTo};
  }
}

export function watchReports(app: TerminalSession, cli: OrcaCli, cwd: string,
  incoming: (message: {id: string; from: string; subject: string; body: string}, run: string) => void) {
  const controller = new AbortController();
  const {signal} = controller;
  const sent = new Sent(), shown = new Set<string>();
  let timer: NodeJS.Timeout | undefined, pending: Promise<void> | undefined;
  let refreshCurrent = false, again = false, warned = false;
  let quiet = 0, listening = true;
  const following = () => listening && sent.contacts.size > 0;

  async function read(run?: string) {
    const {runId, messages} = await cli.reports(signal, run);
    signal.throwIfAborted();
    const rows = messages.flatMap(m => object(m) && !shown.has(String(m.id)) ? sent.match(m, runId, !run && listening) ?? [] : []);
    const peers = rows.some(r => !r.model) ? await cli.peers(cwd, signal).catch(() => undefined) : [];
    signal.throwIfAborted();
    const replies: Array<Parameters<TerminalSession['replies']>[0][number]> = [];
    const batch = new Set<string>();
    for (const {peer, model, replyTo, request, ...report} of rows.sort((a, b) => a.time - b.time)) {
      if (batch.has(report.key)) continue;
      if (request) {
        if (!peers) continue; // transient discovery failure: retry on the next read
        batch.add(report.key);
        if (listening && peers.some(p => p.id === peer)) {
          incoming({id: report.key, from: peer, subject: report.title, body: report.body}, runId);
        }
        continue;
      }
      batch.add(report.key);
      const sender = 'Orca · ' + (model || label(peers?.find(p => p.id === peer)?.identity) || peer.slice(0, 13));
      if (replyTo) replies.push({...report, sender, replyTo});
      else app.report({...report, sender});
    }
    if (replies.length) await app.replies(replies);
    for (const key of batch) shown.add(key);
    return runId;
  }

  // One reader per session. A consuming wait steals other work; peek --wait
  // returns immediately on old unread mail. Back off between completed reads.
  async function drain() {
    try {
      do {
        again = false;
        const runs = new Set(sent.liveRuns);
        const current = refreshCurrent || following();
        refreshCurrent = false;
        const before = shown.size;
        let failed = false;
        if (current) {
          try {runs.delete(await read());} catch {failed = true;}
        }
        for (const run of runs) {
          if (signal.aborted) return;
          try {await read(run);} catch {failed = true;}
        }
        if (signal.aborted) return;
        if (failed && !warned) app.notice('Orca · Could not refresh reports. Use /orca reports to retry.');
        warned = failed;
        if (shown.size !== before) quiet = 0;
      } while (again);
    } finally {
      pending = undefined;
      if (!signal.aborted && (following() || sent.liveRuns.size)) {
        const delay = quiet < 12 ? 5000 : 15_000;
        quiet++;
        timer = setTimeout(() => {void refresh(false);}, delay);
        timer.unref();
      }
    }
  }
  function refresh(current: boolean) {
    clearTimeout(timer);
    refreshCurrent ||= current;
    if (pending) {again = true; return pending;}
    return pending = drain();
  }
  const off = app.onToolReceipts(receipts => {
    let current = false, live = false;
    for (const r of receipts) if (sent.add(r)) {
      if (r.name === 'OrcaLink' && r.live && r.replyTo) live = true;
      else current = true;
    }
    if (live) quiet = 0;
    if (live || current) void refresh(current);
  });
  return {
    disconnect() {listening = false;},
    async manual() {
      if (sent.any) await (pending ?? refresh(true));
      if (!signal.aborted && !warned) app.notice('Orca · ' + (sent.any ? `Matched ${shown.size} reports in this session.` : 'No matching dispatch or question receipts in this session.'), 'command_result');
    },
    async stop() {off(); clearTimeout(timer); controller.abort(); await pending;},
  };
}
