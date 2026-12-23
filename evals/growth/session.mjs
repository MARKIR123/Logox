import {cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {runExam} from './transport.mjs';
import {ledgerSchema, usageFileName} from '../../dist/src/context/usage.js';
import {usageShard, aggregateTelemetry} from '../../dist/src/runtime/telemetry.js';
import {programName} from '../../dist/src/store/program-usage.js';
import {isSkillEntry, readSkillPackage} from '../../dist/src/resources/skill-package.js';
import {describeSkill} from '../../dist/src/resources/skill-archive.js';
import {programAssetId, skillAssetId} from '../../dist/src/runtime/workbench-contracts.js';
import {projectDataDir} from '../../scripts/project-data.mjs';
import {hash} from './suite.mjs';
import {sumUsage} from './evidence.mjs';

// Freeze only explicitly selected assets once, before the first trial. Never copy config, auth, journals or hooks.
export async function snapshot(options) {
  const files = new Map(), importedAssets = [];
  const budget = {remaining:64 * 1024 * 1024};
  const user = options.userDir ?? options.user, project = options.projectDir ?? options.project;
  for (const [scope, source] of [['user',user], ['project',project]]) {
    if (!source) continue;
    if (!(await lstat(resolve(source))).isDirectory()) throw Error('Linked or invalid snapshot root');
    const dir = await realpath(source);
    const entries = await readdir(dir);
    for (const folder of options.includePrograms ? ['memory','skills','programs'] : ['memory','skills']) {
      if (!entries.includes(folder)) continue;
      const base = join(dir,folder), program = folder === 'programs';
      const kind = program ? 'program' : folder === 'skills' ? 'skill' : 'memory';
      // Script use() resolves both origins under the project. Refuse ambiguous pins.
      const target = join(program || scope === 'project' ? 'work' : 'home','.logox',folder);
      async function collect(parts) {
        const path = join(base,...parts), relative = parts.join('/');
        const stat = await lstat(path);
        if (stat.isSymbolicLink() || await realpath(path) !== path) throw Error('Linked snapshot entry: ' + path);
        if (stat.isDirectory()) {
          if (program && relative && !programName.test(relative)) throw Error('Invalid program folder: ' + relative);
          const children = (await readdir(path)).sort();
          const entry = kind === 'skill' && children.find(isSkillEntry);
          if (entry) {
            if (!parts.length) throw Error('Expected SKILL.md inside a skill directory');
            const file = join(path,entry);
            const pkg = await readSkillPackage(file,base,budget);
            const text = new TextDecoder('utf-8',{fatal:true}).decode(pkg.entry).trim();
            const {name} = describeSkill(base,file,{text,path:file});
            for (const item of pkg.files) {
              if (item.path.includes(':')) throw Error('Invalid snapshot entry: ' + item.path);
              files.set(join(target,...parts,item.path),item.bytes);
            }
            importedAssets.push({kind,assetId:skillAssetId(scope,name),name,digest:pkg.revision,
              originRef:scope + ':' + folder + '/' + relative + '/' + entry});
            return;
          }
          for (const entry of children) {
            if (entry.startsWith('.') && !program) continue;
            if (entry.startsWith('.') || /[\\/:\x00-\x1f\x7f]/.test(entry)) throw Error('Invalid snapshot entry: ' + entry);
            await collect([...parts,entry]);
          }
          return;
        }
        if (!stat.isFile() || stat.nlink !== 1 || !parts.length) throw Error('Invalid snapshot file: ' + path);
        if (!program && !relative.endsWith('.md')) return;
        let name = relative.slice(0,-3);
        if (program && (!relative.endsWith('.js') || name.length > 160 || !programName.test(name))) {
          throw Error('Invalid program: ' + relative);
        }
        const file = await open(path,'r');
        let data;
        try {
          const opened = await file.stat();
          if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) throw Error('Snapshot changed: ' + path);
          data = await file.readFile();
        } finally {await file.close();}
        if (kind === 'skill' && !/(^|\/)agent\.md$/i.test(relative)) {
          name = describeSkill(base,path,{text:data.toString('utf8'),path}).name;
        }
        const assetId = program ? programAssetId(name) : kind === 'skill' ? skillAssetId(scope,name) : 'memory:' + scope + ':' + name;
        const dest = join(target,...parts);
        if (files.has(dest)) throw Error('Duplicate program: ' + name);
        files.set(dest,data);
        importedAssets.push({kind,assetId,name,digest:hash(data),originRef:scope + ':' + folder + '/' + relative});
      }
      await collect([]);
    }
  }
  if ((user || project) && !files.size) throw Error('No eligible assets in the selected .logox folders');
  return {files, importedAssets, digest:hash(JSON.stringify(importedAssets))};
}

async function put(path, content) {
  await mkdir(dirname(path), {recursive:true});
  await writeFile(path, content);
}

async function capture(cwd, outputs) {
  const answer = {};
  for (const name of outputs) {
    const file = join(cwd, name);
    try {
      const info = await lstat(file);
      if (info.isFile() && info.nlink === 1 && info.size <= 128 * 1024 && await realpath(file) === file) {
        answer[name] = await readFile(file,'utf8');
      }
    } catch (e) {
      if (!['ENOENT','ENOTDIR'].includes(e.code)) throw e;
    }
  }
  return answer;
}

async function toolsFor(home, cwd, sessionId) {
  const dir = join(projectDataDir(cwd, home), 'state','sessions',sessionId);
  const totals = {outer:0, nested:0, browser:0};
  function count(call, type) {
    if (!call || call.name.startsWith('_')) return;
    totals[type]++;
    if (call.name.startsWith('mcp__playwright__browser_')) totals.browser++;
    if (call.name !== 'mcp') return;
    let args;
    try { args = JSON.parse(call.arguments); } catch { return; }
    if (args.server === 'playwright' && args.tool?.startsWith('browser_')) totals.browser++;
  }
  const sub = join(dir,'subagents');
  const names = await readdir(sub).catch(() => []);
  for (const path of [join(dir,'director.jsonl'), ...names.filter(n => n.endsWith('.jsonl')).map(n => join(sub,n))]) {
    const data = await readFile(path,'utf8').catch(() => null);
    if (data === null) return null;
    for (const line of data.split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      const message = entry.message ?? entry;
      if (message.role === 'assistant') for (const call of message.toolCalls ?? []) count(call,'outer');
      if (message.role === 'tool') for (const child of entry.step?.script ?? []) count(child.call,'nested');
    }
  }
  return totals;
}

export async function invoke({home, cwd, prompt, options}) {
  options.signal?.throwIfAborted();
  const data = await runExam({home,cwd,prompt,options});
  if (data.status !== 'completed' || !data.usage || !data.sessionId) throw Error('Incomplete headless report');
  const records = [];
  for (const owner of Object.keys(data.usage.byActor)) {
    const file = join(projectDataDir(cwd,home),'state','usage',usageFileName(data.sessionId,owner));
    if (data.usage.byActor[owner].requests) records.push(...ledgerSchema.parse(JSON.parse(await readFile(file,'utf8'))));
  }
  const sessionId = data.sessionId;
  const source = usageShard('team', records, {models:{}});
  const summary = aggregateTelemetry([{sessionId,sources:[source]}],{sessionId,now:Date.now()}).team.usage;
  if (summary.inputTokens !== data.usage.inputTokens || summary.outputTokens !== data.usage.outputTokens) throw Error('Incomplete usage ledger');
  return {sessionId, durationMs:data.durationMs, usage:{...data.usage, ...summary},
    tools:await toolsFor(home,cwd,data.sessionId)};
}

function sessionTotals(sessions) {
  const usage = {durationMs:sessions.reduce((sum,s) => sum + s.durationMs, 0)};
  for (const key of ['requests','costUsd']) {
    const values = sessions.map(s => s.usage[key]);
    usage[key] = values.every(Number.isFinite) ? Number(values.reduce((a,b) => a+b,0).toFixed(6)) : null;
  }
  return {...usage,...sumUsage(sessions.map(s => s.usage))};
}

export async function runTask(task, assets, options, run = invoke) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(),'logox-growth-')));
  const home = join(root,'home'), cwd = join(root,'work');
  const sessions = [], answers = [];
  try {
    await mkdir(home);
    await mkdir(cwd);
    await cp(new URL('../../dist/src/actors/profiles/',import.meta.url), join(home,'.logox','actors'), {recursive:true});
    const rules = ['shell','web_fetch','web_search','mcp'].map(tool => ({
      id:randomUUID(),scope:'user',decision:'deny',tool,pattern:'*',
    }));
    await put(join(home,'.logox','user-permissions.json'),JSON.stringify({version:1,rules}));
    for (const [name, data] of assets.files) {
      if (!/^(home|work)[\\/]\.logox[\\/](memory|skills|programs)[\\/]/.test(name) ||
          name.split(/[\\/]/).includes('..')) throw Error('Invalid snapshot path');
      await put(join(root,name),data);
    }
    for (const [i, stage] of task.stages.entries()) {
      (options.progress ?? console.log)(task.id + ' · session ' + (i+1) + '/' + task.stages.length);
      for (const [path,data] of Object.entries(stage.files)) await put(join(cwd,path),data);
      const session = await run({cwd, home, prompt:stage.prompt, options});
      if (sessions.some(s => s.sessionId === session.sessionId)) throw Error('Session reused across stages');
      sessions.push(session);
      answers.push(await capture(cwd,stage.outputs));
    }
    return {answers, sessions, usage:sessionTotals(sessions)};
  } finally {
    await rm(root, {recursive:true,force:true,maxRetries:3});
  }
}
