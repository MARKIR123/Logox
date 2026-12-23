#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {basename, join, resolve} from 'node:path';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {loadSuite, hash, markdown, compare} from './suite.mjs';

const string = {type:'string'}, flag = {type:'boolean'};
const {values, positionals} = parseArgs({allowPositionals:true,options:{
  tasks:string, tier:string, provider:string, model:string, endpoint:string, project:string, user:string, out:string,
  'context-window':string, 'include-programs':flag, 'reuse-fresh':flag, 'reasoning-effort':string, seed:string, budget:string,
  'expected-estimate':string, paired:flag, workspace:string, edition:string,
}});
const [action = 'check', a, b] = positionals;
const options = {...values, includePrograms:values['include-programs'], reasoningEffort:values['reasoning-effort'],
  contextWindow:values['context-window'] === undefined ? undefined : Number(values['context-window']),
  reuseFresh:values['reuse-fresh']};
const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT',cancel);
process.once('SIGTERM',cancel);
if (process.send) {
  process.on('message', message => {if (message === 'cancel') cancel();});
  process.on('disconnect',cancel);
}

function progress(text) {
  if (process.connected) process.send({type:'progress',text});
  else console.log(text);
}

async function verify(task) {
  const base = await task.evaluate(task.stages.map(stage => stage.files));
  const solved = await task.evaluate(task.reference);
  const count = Object.values(base.checks).filter(Boolean).length;
  if (count !== base.baseline || base.score !== 0 || solved.score !== 100) {
    throw Error(task.id + ' fixture drift: baseline=' + count + ', reference=' + solved.score);
  }
  console.log(task.id + ' OK · initial 0 → reference 100 (' + base.total + ' checks)');
}

async function live(plan, {save,projectReport}) {
  const {snapshot,runTask} = await import('./session.mjs');
  const {root,tier,fingerprint,tasks,personal,paired,baseline,estimate} = plan;
  if (values['expected-estimate'] !== undefined && values['expected-estimate'] !== estimate.estimateFingerprint) {
    throw Error('Evaluation estimate changed. Review and confirm a new estimate.');
  }
  for (const task of tasks) await verify(task);
  controller.signal.throwIfAborted();
  const startedAt = new Date().toISOString();
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(root,startedAt.replace(/[:.]/g,'-') + '-'));
  const runId = basename(dir);
  console.log('Results: ' + dir);
  const reports = [];
  for (const mode of paired ? ['fresh','personal'] : ['fresh']) {
    const dest = join(dir,mode);
    await mkdir(dest);
    if (mode === 'fresh' && baseline) {
      progress('Reusing verified fresh baseline ' + baseline.runId);
      const report = {...baseline.report,reusedFromRunId:baseline.runId};
      for (const [name,data] of baseline.answers) await save(dest,name,data);
      await save(dest,'summary.json',report);
      await writeFile(join(dest,'report.md'),markdown(report));
      reports.push(report);
      continue;
    }
    const assets = mode === 'personal' ? personal : await snapshot({});
    const report = {format:1,mode,selected:estimate.tasks,provider:options.provider,model:options.model,
      fingerprint,assets:assets.digest,importedAssets:assets.importedAssets,started:new Date().toISOString(),rows:[]};
    reports.push(report);
    for (const task of tasks) {
      progress(mode + ' · ' + task.id);
      try {
        controller.signal.throwIfAborted();
        const {answers,sessions,usage} = await runTask(task,assets,{...options,signal:controller.signal,progress});
        await save(dest,task.id + '.answers.json',answers);
        const result = await task.evaluate(answers);
        report.rows.push({...result,status:'completed',sessions,usage,answerHash:hash(JSON.stringify(answers))});
        progress(task.id + ' · ' + result.score + '/100 · ' + usage.requests + ' requests');
      } catch (error) {
        report.interruptedAt = task.id;
        throw error;
      } finally {
        await save(dest,'summary.json',report);
        await writeFile(join(dest,'report.md'),markdown(report));
      }
    }
  }
  controller.signal.throwIfAborted();
  if (paired) {
    const delta = compare(...reports);
    await writeFile(join(dir,'comparison.md'),delta + '\n');
    console.log(delta);
  }
  await save(dir,'eval-summary.v1.json',projectReport({runId,startedAt,tier,fingerprint},...reports));
  if (process.connected) process.send({runId});
}

try {
  if (action === 'check' && !a) {
    for (const task of await loadSuite(values.tasks,values.tier)) await verify(task);
  } else {
    const evidence = await import('./evidence.mjs');
    if ((action === 'live' || action === 'estimate') && !a) {
      const {plan} = await import('./plan.mjs');
      const prepared = await plan(options);
      if (action === 'estimate') console.log(JSON.stringify(prepared.estimate));
      else await live(prepared,evidence);
    } else if (action === 'compare' && positionals.length === 3) {
      console.log(compare(await evidence.read(a,'summary.json'),await evidence.read(b,'summary.json')));
    } else if (action === 'replay' && positionals.length === 2) {
      console.log((await evidence.replay(resolve(a))).join('\n'));
    } else throw Error('Expected check, estimate, live, compare <before> <after>, or replay <dir>.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
