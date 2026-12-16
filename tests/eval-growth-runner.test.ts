import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Anamnesis} from '../src/anamnesis/service.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {createEvalRunnerControl} from '../src/runtime/eval-runner.js';
import {listEvalReportSummaries, resolveTrustedRunDir} from '../src/store/eval-reports.js';
import {waitFor} from './wait-for.js';

test('exam flag and persistent session marker independently block manual dreams, recaps and automatic harvest', () => {
  const original = process.env.LOGOX_EVAL;
  try {
    for (const session of ['growth-eval-resumed','ordinary-id']) {
      if (session === 'ordinary-id') process.env.LOGOX_EVAL = '1';
      else delete process.env.LOGOX_EVAL;
      const service = new Anamnesis(session,new RuntimeStore(),{async run() {throw Error('Unexpected invocation');}},() => false);
      delete process.env.LOGOX_EVAL;
      assert.throws(() => service.runNow('dream'),/disabled/);
      assert.throws(() => service.runNow('recap'),/disabled/);
      assert.equal(service.startHarvest({parts:{recap:true,memory:true,skills:true}} as Parameters<Anamnesis['startHarvest']>[0]),undefined);
      assert.equal(service.running(),undefined);
    }
  } finally {
    if (original === undefined) delete process.env.LOGOX_EVAL;
    else process.env.LOGOX_EVAL = original;
  }
});

test('trusted run IDs cannot escape via traversal, drive letters, UNC, device names or directory links',async t => {
  const root = await mkdtemp(join(tmpdir(),'logox-eval-root-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  assert.deepEqual(await listEvalReportSummaries(join(root,'absent')),[]);
  const runner = createEvalRunnerControl(root);
  for (const id of ['','..','../outside','a/b','C:\\tmp','..\\x','\\\\server','x:y','CON']) {
    await assert.rejects(runner.replay(id),/Invalid evaluation run ID/);
  }
  await mkdir(join(root,'incomplete'));
  await mkdir(join(root,'corrupt'));
  await writeFile(join(root,'corrupt','eval-summary.v1.json'),'{');
  await writeFile(join(root,'incomplete','eval-summary.v1.json'),'{"schemaVersion":1}');
  await symlink(join(root,'incomplete'),join(root,'linked'),'junction');
  await assert.rejects(resolveTrustedRunDir('linked',root),/Invalid evaluation directory/);
  assert.deepEqual(await listEvalReportSummaries(root),[]);
  await assert.rejects(runner.status('missing'),/Unknown/);
});

test('Quick jobs pair once, reuse only verified fresh, reject stale estimates and cancel active work',async t => {
  const root = await mkdtemp(join(tmpdir(),'logox-eval-job-'));
  const projectDir = join(root,'project','.logox');
  await mkdir(join(projectDir,'memory'),{recursive:true});
  const note = join(projectDir,'memory','note.md');
  await writeFile(note,'First snapshot');
  let calls = 0, hold = false, fail = false;
  const previous = process.env.LOGOX_EVAL_API_KEY;
  process.env.LOGOX_EVAL_API_KEY = 'test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.LOGOX_EVAL_API_KEY;
    else process.env.LOGOX_EVAL_API_KEY = previous;
  });
  const server = createServer((request,response) => {
    request.resume();
    calls++;
    if (hold) return;
    if (fail) {
      response.writeHead(401,{'content-type':'application/json'});
      response.end('{"error":{"message":"Invalid key"}}');
      return;
    }
    response.writeHead(200,{'content-type':'text/event-stream'});
    const answer = {choices:[{index:0,delta:{content:'Done.\n<synopsis>Done.</synopsis>'},finish_reason:'stop'}]};
    response.end('data: ' + JSON.stringify(answer) + '\n\ndata: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":4}}\n\ndata: [DONE]\n\n');
  });
  const progress: string[] = [];
  const runner = createEvalRunnerControl(root,id => {
    void runner.status(id).then(s => {if (s.progressText) progress.push(s.progressText);});
  });
  const jobs: string[] = [];
  t.after(async () => {
    await Promise.all(jobs.map(id => runner.cancel(id)));
    server.closeAllConnections();
    server.close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const options = {tier:'quick',provider:'deepseek',model:'deepseek-chat',includePrograms:false,
    endpoint:'http://127.0.0.1:' + address.port + '/v1',contextWindow:65536,projectDir} as const;
  const start = async (fingerprint:string) => {
    const {jobId} = await runner.start(options,fingerprint);
    jobs.push(jobId);
    assert.equal((await runner.status(jobId)).state,'running');
    return jobId;
  };
  const complete = async (jobId:string) => {
    const status = await waitFor(() => runner.status(jobId),s => s.state !== 'running',{timeoutMs:90000});
    assert.equal(status.state,'completed',status.error);
    assert.ok(status.report);
    return status.report;
  };
  const first = await runner.estimate(options);
  assert.deepEqual(first.tasks,['t04','t09']);
  assert.equal(first.freshMode,'paired');
  await assert.rejects(runner.start(options,'invalid'),/estimate changed/);
  assert.equal(calls,0);
  const original = await complete(await start(first.estimateFingerprint));
  assert.ok(progress.includes('fresh · t04'));
  assert.ok(progress.includes('personal · t09'));
  assert.ok(progress.includes('t09 · session 3/3'));
  assert.ok(progress.includes('t09 · 0/100 · 3 requests'));
  assert.ok(!progress.some(text => text.startsWith('Results:')));
  assert.equal(original.freshBaseline.source,'paired');
  assert.equal(calls,8);
  assert.equal(original.actualRunUsage.inputTokens,120);
  assert.equal(original.personal.requests,4);
  assert.equal(original.tasks[1]?.fresh?.requests,3);
  assert.equal(original.tasks[1]?.fresh?.totalChecks,16);
  assert.equal((await runner.replay(original.runId)).ok,true);
  await writeFile(note,'Second snapshot');
  const reused = await runner.estimate(options);
  assert.equal(reused.reusedFreshRunId,original.runId);
  assert.equal(reused.freshMode,'reused');
  const second = await complete(await start(reused.estimateFingerprint));
  assert.ok(progress.includes('Reusing verified fresh baseline ' + original.runId));
  assert.equal(calls,12);
  assert.equal(second.freshBaseline.reusedFromRunId,original.runId);
  assert.deepEqual(second.actualRunUsage,second.personal.usage);
  assert.deepEqual(second.freshBaseline.usage,original.freshBaseline.usage);
  assert.equal(second.personal.usage.inputTokens,60);
  assert.notEqual(second.personal.snapshotDigest,original.personal.snapshotDigest);
  assert.equal((await runner.estimate({...options,tier:'full'})).freshMode,'paired');
  const path = join(root,original.runId,'fresh','t04.answers.json');
  const saved = await readFile(path,'utf8');
  await writeFile(path,'[{}]');
  await assert.rejects(runner.start(options,reused.estimateFingerprint),/estimate changed/);
  assert.equal(calls,12);
  const mismatch = await runner.replay(original.runId);
  assert.equal(mismatch.ok,false);
  assert.match(mismatch.details.join(' '),/Answer changed/);
  assert.equal((await runner.replay(second.runId)).ok,true);
  assert.deepEqual((await listEvalReportSummaries(root)).map(r => [r.runId,r.replayStatus]),
    [[second.runId,'verified'],[original.runId,'mismatch']]);
  await writeFile(path,saved);
  assert.equal((await runner.replay(original.runId)).ok,true);
  hold = true;
  const pending = await start(reused.estimateFingerprint);
  await waitFor(() => calls,n => n > 12,{timeoutMs:30000});
  await runner.cancel(pending);
  assert.equal((await runner.status(pending)).state,'cancelled');
  assert.equal(calls,13);
  hold = false;
  fail = true;
  const failed = await start(reused.estimateFingerprint);
  const status = await waitFor(() => runner.status(failed),s => s.state !== 'running',{timeoutMs:30000});
  assert.equal(status.state,'failed');
  assert.ok(status.error);
  assert.doesNotMatch(status.error,/test-only/);
  assert.equal((await listEvalReportSummaries(root)).length,2);
  assert.equal(await readFile(note,'utf8'),'Second snapshot');
});
