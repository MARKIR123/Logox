import {cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname, resolve} from 'node:path';
import {runCommand} from '../lib/exec.mjs';
import {projectDataDir} from '../../scripts/project-data.mjs';
import {hash} from './suite.mjs';

// Freeze only explicitly selected assets once, before the first trial. Never copy config, auth, journals or hooks.
export async function snapshot(options) {
  const files = new Map();
  async function collect(root, path) {
    const stat = await lstat(root);
    if (stat.isSymbolicLink()) throw Error('Linked snapshot entry: ' + path);
    if (stat.isDirectory()) {
      for (const name of (await readdir(root)).sort()) {
        if (!name.startsWith('.')) await collect(join(root,name), join(path,name));
      }
    } else if (stat.isFile()) files.set(path, await readFile(root));
  }
  for (const [scope, source] of [['home',options.user], ['work',options.project]]) {
    if (!source) continue;
    const dir = resolve(source);
    const entries = await readdir(dir);
    for (const name of ['memory','skills']) {
      if (entries.includes(name)) await collect(join(dir,name), join(scope,'.logox',name));
    }
  }
  if ((options.user || options.project) && !files.size) throw Error('No skills or memory found in the selected .logox folders');
  return {files, digest: hash(JSON.stringify([...files].map(([name,data]) => [name,hash(data)])))};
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
      if (info.isFile() && info.size <= 128 * 1024 && !(await lstat(dirname(file))).isSymbolicLink()) {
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
  const env = {...process.env};
  for (const key of Object.keys(env)) {
    if (/^(LOGOX_|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_)/i.test(key)) delete env[key];
  }
  Object.assign(env,{HOME:home, USERPROFILE:home, APPDATA:join(home,'roaming'), LOCALAPPDATA:join(home,'local'),
    LOGOX__TOOLS__SCRIPT:'true', TMP:home, TEMP:home, TMPDIR:home});
  const args = [options.cli, '-p', prompt, '--output','json','--permission-mode','auto',
    '--provider',options.provider, '--model',options.model];
  if (options.endpoint) args.push('--base-url', options.endpoint);
  const result = await runCommand(process.execPath, args, {cwd, env, onStderr:chunk => process.stderr.write(chunk)});
  if (result.code !== 0) throw Error('Headless run exited with code ' + result.code + '. No valid score.');
  const data = JSON.parse(result.stdout.trim());
  if (data.status !== 'completed' || !data.usage || !data.sessionId) throw Error('Incomplete headless report');
  return {sessionId:data.sessionId, durationMs:data.durationMs, usage:data.usage,
    tools:await toolsFor(home,cwd,data.sessionId)};
}

function sumUsage(sessions) {
  const usage = {durationMs:sessions.reduce((sum,s) => sum + s.durationMs, 0)};
  for (const key of ['requests','inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','costUsd']) {
    const values = sessions.map(s => s.usage[key]);
    usage[key] = values.every(Number.isFinite) ? Number(values.reduce((a,b) => a+b,0).toFixed(6)) : null;
  }
  return usage;
}

export async function runTask(task, assets, options, run = invoke) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(),'logox-growth-')));
  const home = join(root,'home'), cwd = join(root,'work');
  const sessions = [], answers = [];
  try {
    await mkdir(home);
    await mkdir(cwd);
    await cp(new URL('../../dist/src/actors/profiles/',import.meta.url), join(home,'.logox','actors'), {recursive:true});
    for (const [name, data] of assets.files) await put(join(root,name),data);
    for (const [i, stage] of task.stages.entries()) {
      console.log(task.id + ' · session ' + (i+1) + '/' + task.stages.length);
      for (const [path,data] of Object.entries(stage.files)) await put(join(cwd,path),data);
      const session = await run({cwd, home, prompt:stage.prompt, options});
      if (sessions.some(s => s.sessionId === session.sessionId)) throw Error('Session reused across stages');
      sessions.push(session);
      answers.push(await capture(cwd,stage.outputs));
    }
    return {answers, sessions, usage:sumUsage(sessions)};
  } finally {
    await rm(root, {recursive:true,force:true,maxRetries:3});
  }
}
