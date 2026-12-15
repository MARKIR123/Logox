import {lstat, readFile, readdir, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {z} from 'zod';
import type {EvalReportSummaryV1} from '../runtime/workbench-contracts.js';

export const evalRoot = (home = homedir()) => join(home, '.logox-evals', 'growth');
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const text = z.string().min(1).regex(/^[^\x00-\x1f\x7f]+$/);
const count = z.int().nonnegative(), score = z.number().min(0).max(100);
const usage = z.object({
  inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count,
  reasoningTokens: count.optional(), cacheHitRate: z.number().nonnegative().optional(), unpricedCalls: count,
  costs: z.array(z.object({currency: text, estimated: z.number().nonnegative(), partialCount: count, zeroCostCount: count})),
});
const side = z.object({
  score: score.optional(), passedChecks: count, totalChecks: count, answerHash: text.optional(),
  requests: count.optional(), durationMs: count.optional(), usage: usage.optional(),
}).refine(value => value.passedChecks <= value.totalChecks);
const summary = z.object({
  schemaVersion: z.literal(1), runId: id, startedAt: z.iso.datetime({offset:true}), tier: z.enum(['quick','full']),
  fingerprint: z.object({
    provider: text, model: text, endpointHash: text, reasoningEffort: text.optional(), promptConfigHash: text,
    cliHash: text, runnerHash: text, graderHash: text, taskKeys: z.record(id, text), seed: text.optional(),
    budget: text.optional(), environment: text, protocol: text,
  }),
  freshBaseline: z.object({
    source: z.enum(['paired','reused']), reusedFromRunId: id.optional(), meanScore: score.optional(), usage: usage.optional(),
  }),
  personal: z.object({
    snapshotDigest: text, meanScore: score.optional(), requests: count.optional(), durationMs: count.optional(), usage,
    importedAssets: z.array(z.object({
      kind: z.enum(['memory','skill','program']), assetId: text, name: text, digest: text, originRef: text.optional(),
    })),
  }),
  actualRunUsage: usage, deltaScore: z.number().optional(), replayStatus: z.enum(['verified','unverified','mismatch']),
  evidenceRef: text, tasks: z.array(z.object({
    id, title: text, taskKey: text, fresh: side.optional(), personal: side.optional(), deltaScore: z.number().optional(),
  })).nonempty(),
}).refine(r => r.tasks.length === Object.keys(r.fingerprint.taskKeys).length &&
  new Set(r.tasks.map(t => t.id)).size === r.tasks.length &&
  r.tasks.every(t => t.taskKey === r.fingerprint.taskKeys[t.id] && (t.fresh || t.personal)) &&
  (r.freshBaseline.source === 'reused') === Boolean(r.freshBaseline.reusedFromRunId));

/** Only existing, direct, non-link children of the backend-selected root can supply evidence. */
export async function resolveTrustedRunDir(runId: string, rootDir = evalRoot()): Promise<string> {
  if (!id.safeParse(runId).success || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(runId)) throw Error('Invalid evaluation run ID.');
  const root = await realpath(resolve(rootDir)), dir = join(root,runId);
  if (!(await lstat(dir)).isDirectory() || dirname(await realpath(dir)) !== root) throw Error('Invalid evaluation directory.');
  return dir;
}

export async function readEvalReportSummary(runId: string, rootDir = evalRoot()): Promise<EvalReportSummaryV1> {
  const file = join(await resolveTrustedRunDir(runId,rootDir),'eval-summary.v1.json');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw Error('Invalid evaluation summary file.');
  const report = summary.parse(JSON.parse(await readFile(file,'utf8')));
  if (report.runId !== runId) throw Error('Evaluation run ID mismatch.');
  return report as EvalReportSummaryV1;
}

/** Read projections only. Replay and any model work belong to the explicit command lane. */
export async function listEvalReportSummaries(rootDir = evalRoot()): Promise<readonly EvalReportSummaryV1[]> {
  const entries = await readdir(rootDir, {withFileTypes:true}).catch(() => []);
  const reports: EvalReportSummaryV1[] = [];
  for (let i = 0; i < entries.length; i += 16) {
    await Promise.all(entries.slice(i,i+16).filter(entry => entry.isDirectory()).map(async entry => {
      const report = await readEvalReportSummary(entry.name,rootDir).catch(() => undefined);
      if (report) reports.push(report);
    }));
  }
  return reports.sort((a,b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.runId.localeCompare(a.runId));
}
