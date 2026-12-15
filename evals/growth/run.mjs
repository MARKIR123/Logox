#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {loadSuite, hash, markdown, compare} from './suite.mjs';
import {snapshot, runTask} from './session.mjs';

const read = async (dir, name) => JSON.parse(await readFile(join(dir,name),'utf8'));
const save = (dir, name, value) => writeFile(join(dir,name),JSON.stringify(value,null,2) + '\n');
const require = createRequire(import.meta.url);
const string = {type:'string'};
const {values, positionals} = parseArgs({allowPositionals:true,options:{
  tasks:string, provider:string, model:string, endpoint:string, project:string, user:string, out:string,
}});
const [action = 'check', a, b] = positionals;

async function verify(task) {
  const base = await task.evaluate(task.stages.map(stage => stage.files));
  const solved = await task.evaluate(task.reference);
  const count = Object.values(base.checks).filter(Boolean).length;
  if (count !== base.baseline || base.score !== 0 || solved.score !== 100) {
    throw Error(task.id + ' fixture drift: baseline=' + count + ', reference=' + solved.score);
  }
  console.log(task.id + ' OK · initial 0 → reference 100 (' + base.total + ' checks)');
}

async function replay(dir) {
  const report = await read(dir,'summary.json');
  if (report.format !== 1 || !report.rows.length) throw Error('No scores to verify');
  for (const row of report.rows) {
    const [task] = await loadSuite(row.id);
    if (row.key !== task.key) throw Error('Use the original revision for ' + row.id);
    const answers = await read(dir,task.id + '.answers.json');
    if (hash(JSON.stringify(answers)) !== row.answerHash) throw Error('Answer changed: ' + row.id);
    const result = await task.evaluate(answers);
    if (result.score !== row.score || !isDeepStrictEqual(row.checks,result.checks)) throw Error('Score mismatch: ' + row.id);
    console.log(task.id + ' verified · ' + result.score);
  }
}

async function live() {
  if (!values.provider || !values.model) throw Error('Specify --provider and --model for a live run.');
  const tasks = await loadSuite(values.tasks);
  // Detect a broken grader or missing browser before the first paid request.
  for (const task of tasks) await verify(task);
  const cli = fileURLToPath(new URL('../../dist/bundle/cli.js',import.meta.url));
  const root = resolve(values.out ?? join(homedir(),'.logox-evals','growth'));
  const common = {
    format:1, protocol:'growth-1', selected:tasks.map(t => t.id), provider:values.provider, model:values.model,
    endpoint:values.endpoint ? hash(values.endpoint) : 'default', cli:hash(await readFile(cli)),
    environment:[process.platform,process.arch,process.version,require('playwright/package.json').version,
      require('quickjs-emscripten/package.json').version].join('/'),
  };
  const personal = await snapshot(values);
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(root,new Date().toISOString().replace(/[:.]/g,'-') + '-'));
  console.log('Results: ' + dir);
  const reports = [];
  for (const mode of personal.files.size ? ['fresh','personal'] : ['fresh']) {
    const assets = mode === 'personal' ? personal : await snapshot({});
    const dest = join(dir,mode);
    await mkdir(dest);
    const report = {...common, mode, assets:assets.digest, started:new Date().toISOString(),rows:[]};
    reports.push(report);
    for (const task of tasks) {
      console.log(mode + ' · ' + task.id);
      try {
        const {answers, sessions, usage} = await runTask(task,assets,{...values,cli});
        await save(dest,task.id + '.answers.json', answers);
        const result = await task.evaluate(answers);
        report.rows.push({...result,status:'completed',sessions,usage,answerHash:hash(JSON.stringify(answers))});
        console.log(task.id + ' · ' + result.score + '/100 · ' + usage.requests + ' requests');
      } catch (error) {
        report.interruptedAt = task.id;
        throw error;
      } finally {
        await save(dest,'summary.json',report);
        await writeFile(join(dest,'report.md'),markdown(report));
      }
    }
  }
  if (reports.length === 2) {
    const delta = compare(...reports);
    await writeFile(join(dir,'comparison.md'),delta + '\n');
    console.log(delta);
  }
}

try {
  if (action === 'check' && !a) for (const task of await loadSuite(values.tasks)) await verify(task);
  else if (action === 'live' && !a) await live();
  else if (action === 'compare' && positionals.length === 3) console.log(compare(await read(a,'summary.json'),await read(b,'summary.json')));
  else if (action === 'replay' && positionals.length === 2) await replay(a);
  else throw Error('Expected check, live, compare <before> <after>, or replay <dir>.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
