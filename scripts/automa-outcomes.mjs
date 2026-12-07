#!/usr/bin/env node
// Read-only Automa usage and outcomes from Logox session ledgers.
import {createReadStream, existsSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {basename, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {sessionsCandidates} from './project-data.mjs';

const args = process.argv.slice(2);
const given = args.find(arg => arg !== '--json');
if (!given) {
  console.error('Usage: node scripts/automa-outcomes.mjs <project | project data | projects | sessions | session> [--json]');
  process.exit(2);
}

async function children(path) {
  return await readdir(path, {withFileTypes: true}).catch(() => []);
}
async function* lines(path) {
  if (!existsSync(path)) return;
  const rows = createInterface({input: createReadStream(path), crlfDelay: Infinity});
  for await (const line of rows) {
    let row;
    try {row = JSON.parse(line);} catch {continue;}
    if (row && typeof row === 'object' && !Array.isArray(row)) yield row;
  }
}

async function sessionDirectories(path) {
  if (existsSync(join(path, 'director.jsonl')) || existsSync(join(path, 'tasks.json')) || existsSync(join(path, 'subagents', 'automa.jsonl'))) return [path];
  const projects = basename(path) === 'projects' ? (await children(path)).filter(item => item.isDirectory()).map(item => join(path, item.name)) : [path];
  const roots = projects.map(project => sessionsCandidates(project).find(existsSync) ?? project);
  return (await Promise.all(roots.map(async root => (await children(root)).filter(item => item.isDirectory()).map(item => join(root, item.name))))).flat();
}

const models = new Map();
async function summarize(path) {
  const rows = new Map(), cost = new Map(), workerCost = new Map(), shadows = [], dispatches = new Set(), open = new Map();
  const jobsByRoute = {read: 0, code: 0, vision: 0};
  let workerReplies = 0, pricedReplies = 0, jobs = 0, briefChecks = 0;
  const addCost = (usage, worker = false) => {
    if (Number.isFinite(usage?.input)) {
      if (worker) workerReplies++;
      if (Number.isFinite(usage.cost) && usage.currency) pricedReplies++;
    }
    if (!Number.isFinite(usage?.cost) || !usage.currency) return;
    cost.set(usage.currency, (cost.get(usage.currency) ?? 0) + usage.cost);
    if (worker) workerCost.set(usage.currency, (workerCost.get(usage.currency) ?? 0) + usage.cost);
  };
  const isFork = event => event.kind === 'fork' || /^<automa-result\b[^>]*\bkind="fork"/.test(event.receipt ?? '');
  const isBriefCheck = event => event?.id === 'B1' && (event.title === 'Check dispatch briefs' ||
    /^<automa-result\b[^>]*\btitle="Check dispatch briefs"/.test(event.receipt ?? ''));
  const workerEvents = join(path, 'subagents', 'automa.jsonl');
  for await (const event of lines(workerEvents)) {
    const key = JSON.stringify([event.parentActivityId, event.dispatchId, event.jobIndex]);
    if (event.event === 'start') open.set(key, {usages: [], event});
    if (event.event === 'message') {
      if (event.dispatchId) addCost(event.usage, !isFork(event));
      else {
        const active = open.get(key) ?? {usages: [], event};
        if (event.usage) active.usages.push(event.usage);
        open.set(key, active);
      }
    }
    if (event.event !== 'end' && event.event !== 'interrupted') continue;
    const worker = !isFork(event);
    const active = open.get(key);
    for (const usage of active?.usages ?? []) addCost(usage, worker);
    open.delete(key);
    if (isBriefCheck(event) || isBriefCheck(active?.event)) briefChecks++;
    else if (worker) {
      jobs++;
      if (Object.hasOwn(jobsByRoute, event.route)) jobsByRoute[event.route]++;
      if (event.dispatchId) dispatches.add(JSON.stringify([event.parentActivityId, event.dispatchId]));
    }
    if (event.event === 'end' && event.model) {
      const row = models.get(event.model) ?? {jobs: 0, done: 0, blocked: 0, failed: 0};
      row.jobs++;
      const status = event.status ?? event.state;
      if (Object.hasOwn(row, status) && status !== 'jobs') row[status]++;
      models.set(event.model, row);
    }
  }
  for (const {usages, event} of open.values()) {
    const worker = !isFork(event);
    for (const usage of usages) addCost(usage, worker);
    if (isBriefCheck(event)) briefChecks++;
    else if (worker) {
      jobs++;
      if (event.dispatchId) dispatches.add(JSON.stringify([event.parentActivityId, event.dispatchId]));
    }
  }

  const subagents = join(path, 'subagents');
  const ledgers = [join(path, 'director.jsonl'), ...(await children(subagents))
    .filter(file => file.isFile() && file.name.endsWith('.jsonl') && file.name !== 'automa.jsonl').map(file => join(subagents, file.name))];
  let ledgerJobs = 0;
  for (const ledger of ledgers) {
    for await (const entry of lines(ledger)) {
      const owner = entry.ownerId ?? (ledger === ledgers[0] ? 'logox' : basename(ledger, '.jsonl'));
      const signal = entry.step?.automaContextSignal;
      if (signal) shadows.push({actor: owner, activityId: entry.activityId, time: entry.time, ...signal});
      const swarm = entry.step?.swarm?.jobs;
      if (entry.role === 'tool' && Array.isArray(swarm)) {
        const workerJobs = swarm.filter(job => job.kind !== 'fork').length;
        if (workerJobs) {
          const callId = entry.step.swarm.dispatchId ?? entry.message?.callId ?? entry.step.callId ?? entry.step.call?.id;
          dispatches.add(JSON.stringify([entry.activityId, callId ?? entry.time]));
          ledgerJobs += workerJobs;
        }
      }
      if (entry.role !== 'assistant' || !Number.isFinite(entry.usage?.input)) continue;
      const row = rows.get(owner) ?? {requests: 0, inputTokens: 0};
      row.requests++;
      row.inputTokens += entry.usage.input;
      rows.set(owner, row);
      addCost(entry.usage);
    }
  }
  for await (const entry of lines(join(path, 'usage.jsonl'))) addCost(entry.usage);

  const [currency, total] = cost.entries().next().value ?? [];
  return {session: basename(path), path, dispatches: dispatches.size, jobs: Math.max(jobs, ledgerJobs), jobsByRoute, briefChecks, workerReplies,
    workerCostShare: cost.size === 1 && total > 0 ? (workerCost.get(currency) ?? 0) / total : null,
    recordedCost: Object.fromEntries(cost), recordedWorkerCost: Object.fromEntries(workerCost), pricedReplies,
    byActor: Object.fromEntries([...rows].map(([actor, row]) => [actor, {...row, averageContextTokens: Math.round(row.inputTokens / row.requests)}])),
    contextSignals: shadows.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))};
}

const root = resolve(given);
const sessions = [];
for (const path of await sessionDirectories(root)) sessions.push(await summarize(path));
const outcomesByModel = Object.fromEntries([...models].sort((a, b) => b[1].jobs - a[1].jobs));
if (args.includes('--json')) {
  console.log(JSON.stringify({sessions, outcomesByModel}, null, 2));
} else {
  if (!models.size) console.log('No finished Automa jobs found under ' + root);
  else {
    const pad = (value, width) => String(value).padStart(width);
    const width = Math.max(5, ...[...models.keys()].map(name => name.length));
    console.log('model'.padEnd(width) + pad('jobs', 7) + pad('done', 7) + pad('blocked', 9) + pad('failed', 8) + pad('done%', 8));
    for (const [model, row] of Object.entries(outcomesByModel)) console.log(model.padEnd(width) + pad(row.jobs, 7) + pad(row.done, 7) +
      pad(row.blocked, 9) + pad(row.failed, 8) + pad(Math.round(100 * row.done / row.jobs) + '%', 8));
  }
  for (const session of sessions) {
    const averages = Object.entries(session.byActor).map(([actor, row]) => actor + '=' + row.averageContextTokens).join(', ');
    const share = session.workerCostShare === null ? 'n/a' : (100 * session.workerCostShare).toFixed(2) + '%';
    console.log(`${session.session} · dispatches ${session.dispatches} · jobs ${session.jobs} · worker share of recorded cost ${share} · average input ${averages || 'n/a'}`);
    for (const signal of session.contextSignals) console.log('  ' + JSON.stringify(signal));
  }
}
