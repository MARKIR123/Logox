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

// Match only direct CLI invocations, not commands quoted in a script, file content or output.
// The PowerShell loop used to consult several peers emits one JSON line per target, in order.
function command(text: string) {
  const loop = /^(?:\$\w+\s*=\s*'[^']*';\s*)?foreach\s*\((\$\w+)\s+in\s+([\w,'"\s-]+)\)\s*\{\s*([^{}]+)\}$/i.exec(text);
  const cmd = (loop?.[3] ?? text).trim();
  const verb = /^orca(?:-dev)?\s+orchestration\s+(worker-start|send)\s/.exec(cmd)?.[1];
  if (!verb) return /\borca(?:-dev)?['",\s\[]+(?:orchestration['",\s]+(?:inbox|check)|terminal['",\s]+wait)\b/.test(text) ? 'check' : undefined;
  const flags = cmd.replace(/'[^']*'|"[^"]*"/g, s => s.slice(1, -1).match(/^term_[\w-]+$/) ? s.slice(1, -1) : '_');
  if (/[;|&\r\n]|--help\b/.test(flags) || !/\s--json(?:\s|$)/.test(flags)) return;
  if (verb === 'worker-start') return 'worker';
  const target = /\s--to\s+(\S+)/.exec(flags)?.[1];
  if (!target || !/\s--type\s+question\b/.test(flags)) return;
  const targets = loop && loop[1] === target ? loop[2]!.split(',').map(v => v.trim().replace(/^['"]|['"]$/g, '')) : [target];
  if (targets.every(v => terminalId.test(v))) return targets;
}

/** Per-session evidence only. A read of the inbox may trigger a refresh, never establish ownership. */
class Sent {
  private readonly jobs = new Map<string, ReturnType<typeof command>>();
  private readonly questions = new Map<string, {peer: string; run: unknown}>();
  private readonly workers = new Map<string, Row>();
  get any() {return this.questions.size + this.workers.size > 0;}

  add({name, arguments: raw, text}: ToolReceipt): boolean {
    const args = parse(raw);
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
    if (op === 'check') return true;
    const results = text.split(/\r?\n/).filter(s => s.startsWith('{')).map(s => {
      // ShellJob clips long lines. Discard only the trailing CLI hint, never repair a partial ID.
      const row = parse(op === 'worker' ? s.replace(/,"next":"[^"\\]*…$/u, '}}') : s);
      return row.ok === true && object(row.result) ? row.result : {};
    });
    if (op === 'worker') {
      const r = results[0];
      if (results.length !== 1 || !r || !id(r.dispatchId, 'ctx_') || !id(r.taskId, 'task_') || !id(r.runId, 'run_')) return false;
      this.workers.set(r.dispatchId, r);
    } else {
      if (results.length !== op.length) return false;
      results.forEach(({messageId, runId}, i) => {
        if (id(messageId, 'msg_')) this.questions.set(messageId, {peer: op[i]!, run: runId});
      });
    }
    return true;
  }

  match(row: unknown, run: string) {
    if (!object(row) || row.run_id !== run || row.to_handle !== 'run:' + run || !id(row.id, 'msg_') ||
      typeof row.from_handle !== 'string' || !terminalId.test(row.from_handle) || typeof row.subject !== 'string' ||
      typeof row.body !== 'string' || !row.body.trim()) return;
    let model = '';
    if (row.type === 'status' && id(row.thread_id, 'msg_')) {
      const sent = this.questions.get(row.thread_id);
      if (!sent || sent.peer !== row.from_handle || (sent.run !== undefined && sent.run !== run)) return;
    } else if (row.type === 'worker_done') {
      const payload = typeof row.payload === 'string' ? parse(row.payload) : row.payload;
      if (!object(payload) || !id(payload.dispatchId, 'ctx_')) return;
      const sent = this.workers.get(payload.dispatchId);
      if (!sent || sent.runId !== run || sent.taskId !== payload.taskId || sent.terminal !== row.from_handle) return;
      model = label(sent.model);
    } else return;
    return {key: row.id, peer: row.from_handle, model, title: row.subject, body: row.body, time: Date.parse(String(row.created_at)) || 0};
  }
}

export function watchReports(app: TerminalSession, cli: OrcaCli, cwd: string) {
  const controller = new AbortController();
  const {signal} = controller;
  const sent = new Sent(), shown = new Set<string>();
  async function read() {
    const {runId, messages} = await cli.reports(signal);
    signal.throwIfAborted();
    const rows = messages.flatMap(m => sent.match(m, runId) ?? []).filter(r => !shown.has(r.key));
    const peers = rows.some(r => !r.model) ? await cli.peers(cwd, signal).catch(() => []) : [];
    for (const {peer, model, ...report} of rows.sort((a, b) => a.time - b.time)) {
      signal.throwIfAborted();
      if (shown.has(report.key)) continue;
      const sender = 'Orca · ' + (model || label(peers.find(p => p.id === peer)?.identity) || peer.slice(0, 13));
      app.report({...report, sender});
      shown.add(report.key);
    }
  }
  // Coalesce bursts without missing a receipt that arrives during the query.
  let pending: Promise<void> | undefined, again = false;
  async function drain() {
    try {
      do {again = false; await read();} while (again && !signal.aborted);
    } finally {pending = undefined;}
  }
  const off = app.onToolReceipts(receipts => {
    let refresh = false;
    for (const r of receipts) if (sent.add(r)) refresh = true;
    if (refresh && sent.any) {
      if (pending) again = true;
      else void (pending = drain()).catch(() => {}); // best effort; manual refresh surfaces errors
    }
  });
  return {
    async manual() {
      if (sent.any) await (pending ??= drain());
      if (!signal.aborted) app.notice('Orca · ' + (sent.any ? `Matched ${shown.size} reports in this session.` : 'No matching dispatch or question receipts in this session.'), 'command_result');
    },
    async stop() {off(); controller.abort(); await pending?.catch(() => {});},
  };
}
