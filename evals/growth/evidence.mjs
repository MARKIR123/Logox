import {randomUUID} from 'node:crypto';
import {lstat, readFile, rename, writeFile} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, loadSuite} from './suite.mjs';
import {listEvalReportSummaries, readEvalReportSummary, resolveTrustedRunDir} from '../../dist/src/store/eval-reports.js';

export async function read(dir, name) {
  const path = join(dir,name);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 32 * 1024 * 1024) throw Error('Invalid evidence: ' + name);
  return JSON.parse(await readFile(path,'utf8'));
}

export async function save(dir, name, data) {
  const temp = join(dir,randomUUID() + '.tmp');
  await writeFile(temp,JSON.stringify(data,null,2) + '\n',{flag:'wx'});
  await rename(temp,join(dir,name));
}

export function sumUsage(items) {
  const sum = key => items.reduce((n,u) => n + u[key],0);
  const inputTokens = sum('inputTokens'), cacheReadTokens = sum('cacheReadTokens');
  const costs = new Map();
  for (const item of items) for (const cost of item.costs ?? []) {
    const {currency} = cost;
    const bucket = costs.get(currency) ?? {currency,estimated:0,partialCount:0,zeroCostCount:0};
    for (const field of ['estimated','partialCount','zeroCostCount']) bucket[field] += cost[field];
    costs.set(currency,bucket);
  }
  return {inputTokens,outputTokens:sum('outputTokens'),cacheReadTokens,cacheWriteTokens:sum('cacheWriteTokens'),
    ...(inputTokens ? {cacheHitRate:cacheReadTokens / inputTokens} : {}),
    ...(items.length && items.every(u => u.reasoningTokens !== undefined) ? {reasoningTokens:sum('reasoningTokens')} : {}),
    costs:[...costs.values()],unpricedCalls:sum('unpricedCalls')};
}

function side(row) {
  const {requests,durationMs} = row.usage;
  return {score:row.score, passedChecks:Object.values(row.checks).filter(Boolean).length, totalChecks:row.total,
    answerHash:row.answerHash, requests,durationMs, usage:sumUsage([row.usage])};
}
const mean = rows => rows.reduce((n,r) => n + r.score,0) / rows.length;
const difference = (a,b) => Number((b-a).toFixed(2));

export function projectReport({runId,startedAt,tier,fingerprint}, fresh, personal, replayStatus = 'unverified') {
  const prior = fresh.reusedFromRunId, rows = personal?.rows ?? [];
  const baseline = mean(fresh.rows), usages = rows.map(r => r.usage);
  const freshUsage = fresh.rows.map(r => r.usage);
  const importedAssets = personal?.importedAssets ?? [];
  return {
    schemaVersion:1, runId, startedAt, tier, fingerprint,
    freshBaseline:{source:prior ? 'reused' : 'paired', ...(prior ? {reusedFromRunId:prior} : {}),
      meanScore:baseline, usage:sumUsage(freshUsage)},
    personal:{snapshotDigest:personal?.assets ?? hash('[]'),importedAssets, usage:sumUsage(usages),
      ...(personal ? {meanScore:mean(rows), requests:usages.reduce((n,u) => n+u.requests,0),
        durationMs:usages.reduce((n,u) => n+u.durationMs,0)} : {})},
    actualRunUsage:sumUsage(prior ? usages : [...freshUsage,...usages]),
    ...(personal ? {deltaScore:difference(baseline,mean(rows))} : {}),
    replayStatus, evidenceRef:runId,
    tasks:fresh.rows.map((r,i) => ({id:r.id,title:r.title,taskKey:r.key,fresh:side(r),
      ...(personal ? {personal:side(rows[i]),deltaScore:difference(r.score,rows[i].score)} : {})})),
  };
}

// Return the verified bytes with the score so a later disk change cannot switch the baseline under a paid run.
export async function verifySide(dir, tasks, fingerprint) {
  if (!(await lstat(dir)).isDirectory()) throw Error('Invalid evidence directory');
  const report = await read(dir,'summary.json');
  tasks ??= await loadSuite(report.selected.join(','));
  if (report.format !== 1 || 'interruptedAt' in report || report.rows.length !== tasks.length ||
      !equal(report.selected,tasks.map(t => t.id)) || !equal(report.fingerprint,fingerprint ?? report.fingerprint) ||
      report.assets !== hash(JSON.stringify(report.importedAssets)) ||
      report.mode !== basename(dir) || (report.mode === 'fresh' && report.importedAssets.length)) {
    throw Error('Incomplete or incompatible evidence');
  }
  const answers = new Map();
  for (const [i,task] of tasks.entries()) {
    const row = report.rows[i];
    if (row.status !== 'completed' || row.id !== task.id || row.key !== task.key ||
        row.key !== report.fingerprint.taskKeys[task.id]) throw Error('Incomplete or changed task: ' + task.id);
    const name = task.id + '.answers.json', data = await read(dir,name);
    if (!Array.isArray(data) || data.length !== task.stages.length || hash(JSON.stringify(data)) !== row.answerHash) {
      throw Error('Answer changed: ' + task.id);
    }
    const result = await task.evaluate(data);
    for (const field of Object.keys(result)) if (!equal(row[field],result[field])) throw Error('Score mismatch: ' + task.id);
    answers.set(name,data);
  }
  return {report,answers};
}

export async function findBaseline(root, fingerprint, tasks) {
  for (const prior of await listEvalReportSummaries(root)) {
    if (prior.freshBaseline.source !== 'paired' || prior.replayStatus === 'mismatch' || !equal(prior.fingerprint,fingerprint)) continue;
    try {
      const dir = await resolveTrustedRunDir(prior.runId,root);
      const verified = await verifySide(join(dir,'fresh'),tasks,fingerprint);
      const {report} = verified;
      const projected = projectReport(prior,report);
      if (report.reusedFromRunId || !equal(prior.freshBaseline,projected.freshBaseline) ||
          !prior.tasks.every((task,i) => equal(task.fresh,projected.tasks[i].fresh))) continue;
      return {...verified,runId:prior.runId};
    } catch { /* Incomplete, linked or modified evidence cannot be a baseline. */ }
  }
}

export async function replay(dir) {
  if (['fresh','personal'].includes(basename(dir))) {
    const {report} = await verifySide(dir);
    return report.rows.map(r => r.id + ' verified · ' + r.score);
  }
  const report = await readEvalReportSummary(basename(dir),dirname(dir));
  try {
    const tasks = await loadSuite(report.tasks.map(t => t.id).join(','));
    const verify = async mode => (await verifySide(join(dir,mode),tasks,report.fingerprint)).report;
    const fresh = await verify('fresh');
    const personal = report.tasks.some(t => t.personal) ? await verify('personal') : undefined;
    if (!equal(report,projectReport(report,fresh,personal,report.replayStatus))) throw Error('Evaluation summary mismatch');
  } catch (error) {
    await save(dir,'eval-summary.v1.json',{...report,replayStatus:'mismatch'});
    throw error;
  }
  await save(dir,'eval-summary.v1.json',{...report,replayStatus:'verified'});
  return report.tasks.map(t => t.id + ' verified · ' + t.fresh.score + (t.personal ? ' / ' + t.personal.score : ''));
}
