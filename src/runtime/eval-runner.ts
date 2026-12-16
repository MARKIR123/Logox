import {execFile, fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {evalRoot, readEvalReportSummary, resolveTrustedRunDir} from '../store/eval-reports.js';
import type {EvalEstimateV1, EvalRunnerControlV1, EvalRunOptionsV1} from './workbench-contracts.js';

const run = promisify(execFile);
// Both the split bundle and tsc output resolve to the checkout's runner, independent of the current project.
const cli = fileURLToPath(new URL(import.meta.url.includes('/dist/bundle/') ?
  '../../evals/growth/run.mjs' : '../../../evals/growth/run.mjs', import.meta.url));
type Status = Awaited<ReturnType<EvalRunnerControlV1['status']>>;
interface Job {status: Status; cancel(): Promise<void>}

function args(options: EvalRunOptionsV1, root: string): string[] {
  const result = ['--paired','--out',root,'--tier',options.tier,'--provider',options.provider,'--model',options.model];
  if (options.includePrograms) result.push('--include-programs');
  if (options.contextWindow !== undefined) result.push('--context-window',String(options.contextWindow));
  for (const [name,value] of Object.entries({endpoint:options.endpoint,project:options.projectDir,user:options.userDir,
    'reasoning-effort':options.reasoningEffort,seed:options.seed,budget:options.budget})) {
    if (value !== undefined) result.push('--' + name,value);
  }
  return result;
}

function failure(error: unknown): string {
  if (error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' && error.stderr.trim()) return error.stderr.trim();
  return error instanceof Error ? error.message : String(error);
}

export function createEvalRunnerControl(rootDir = evalRoot(), changed?: (jobId: string) => void): EvalRunnerControlV1 {
  const root = resolve(rootDir);
  const jobs = new Map<string,Job>();
  function jobFor(jobId: string) {
    const job = jobs.get(jobId);
    if (!job) throw Error('Unknown evaluation job.');
    return job;
  }
  async function estimate(flags: string[]): Promise<EvalEstimateV1> {
    try {
      const {stdout} = await run(process.execPath,[cli,'estimate',...flags],{windowsHide:true});
      return JSON.parse(stdout);
    } catch (error) {throw Error(failure(error));}
  }
  return {
    estimate: options => estimate(args(options,root)),
    async start(options,expectedEstimateFingerprint) {
      const flags = args(options,root);
      const current = await estimate(flags);
      if (current.estimateFingerprint !== expectedEstimateFingerprint) {
        throw Error('Evaluation estimate changed. Review and confirm a new estimate before starting.');
      }
      // The child repeats this check on the in-memory evidence it actually uses, before any paid call.
      const child = fork(cli,['live',...flags,'--expected-estimate',expectedEstimateFingerprint],
        {execArgv:[],silent:true,windowsHide:true,detached:true});
      const jobId = randomUUID();
      let runId: string | undefined, error = '', cancelled = false;
      const job: Job = {
        status:{state:'running',progressText:'Preparing evaluation'},
        async cancel() {
          if (job.status.state !== 'running') return;
          cancelled = true;
          if (child.connected) child.send('cancel', () => {});
          const timer = setTimeout(() => child.kill('SIGKILL'),5000);
          try {await closed;} finally {clearTimeout(timer);}
        },
      };
      jobs.set(jobId,job);
      const progress = (text: string) => {
        job.status = {state:'running',progressText:text};
        changed?.(jobId);
      };
      child.on('message', message => {
        if (!message || typeof message !== 'object') return;
        if ('runId' in message && typeof message.runId === 'string') runId = message.runId;
        else if ('type' in message && message.type === 'progress' && 'text' in message && typeof message.text === 'string') progress(message.text);
      });
      if (child.connected) child.stdout!.resume();
      else createInterface({input:child.stdout!}).on('line',progress);
      child.stderr!.setEncoding('utf8').on('data',(chunk: string) => {error = (error + chunk).slice(-2048);});
      child.on('error', e => {error = e.message;});
      const closed = new Promise<void>(done => {
        child.once('close',async code => {
          try {
            if (cancelled) job.status = {state:'cancelled'};
            else if (code !== 0 || !runId) job.status = {state:'failed',error:error.trim() || 'Evaluation failed.'};
            else job.status = {state:'completed',report:await readEvalReportSummary(runId,root)};
          } catch (e) {job.status = {state:'failed',error:failure(e)};}
          finally {done(); changed?.(jobId);}
        });
      });
      return {jobId};
    },
    async status(jobId) {return jobFor(jobId).status;},
    async cancel(jobId) {await jobFor(jobId).cancel();},
    async replay(runId) {
      const dir = await resolveTrustedRunDir(runId,root);
      try {
        const {stdout} = await run(process.execPath,[cli,'replay',dir],{windowsHide:true});
        return {ok:true,details:stdout.trim().split(/\r?\n/)};
      } catch (error) {return {ok:false,details:[failure(error)]};}
    },
  };
}
