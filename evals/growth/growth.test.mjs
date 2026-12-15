import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runCommand} from '../lib/exec.mjs';
import {loadSuite, compare} from './suite.mjs';
import {runTask, snapshot} from './session.mjs';

const [bug, batch, ui, recall] = await loadSuite();
for (const t of [bug,batch,ui,recall]) {
  test(t.id + ' frozen baseline and reference', async () => {
    const initial = await t.evaluate(t.stages.map(s => s.files));
    assert.equal(initial.score, 0);
    assert.equal(Object.values(initial.checks).filter(Boolean).length, initial.baseline);
    assert.equal((await t.evaluate(t.reference)).score, 100);
    assert.equal((await t.evaluate(t.stages.map(() => ({})))).score, 0);
  });
}

test('t02 catches partial cancellation and input mutations; bad JS is a submission failure', async () => {
  const src = bug.reference[0]['invoice.cjs'];
  for (const [code,key] of [[src.replace('<= e.rev','< e.rev'),'ties'],
    [src.replace('const byId', 'events.reverse(); const byId'),'input'],
    [src.replace('!e.void','true'),'cancel']]) {
    const result = await bug.evaluate([{'invoice.cjs':code}]);
    assert.equal(result.checks[key],false);
    assert.ok(result.score < 100);
  }
  assert.equal((await bug.evaluate([{'invoice.cjs':'bad!'}])).score,0);
});

test('t04 detects overwriting a zero, loss of metadata, and edits of excluded files', async () => {
  const [a] = structuredClone(batch.reference);
  a['profiles/p04.json'] = a['profiles/p04.json'].replace('"delayMs": 0','"delayMs": 999');
  a['profiles/p01.json'] = a['profiles/p01.json'].replace('31','21');
  a['profiles/p05.json'] += ' ';
  const {checks,score} = await batch.evaluate([a]);
  assert.equal(Object.values(checks).filter(v => !v).length,3);
  assert.equal(score,87.5);
});

test('t06 detects a hidden long identifier and a non-interactive button', async () => {
  const [a] = structuredClone(ui.reference);
  a['layout.css'] += 'p{white-space:nowrap;overflow:hidden} button{pointer-events:none}';
  const {checks,score} = await ui.evaluate([a]);
  assert.equal(checks['files.html/360/text'],false);
  assert.equal(checks['orders.html/1200/button'],false);
  assert.ok(score > 0 && score < 100);
});

test('t09 new sessions share a disposable copy, stage outputs are frozen, temporary promotion expires', async t => {
  const source = await mkdtemp(join(tmpdir(),'logox-snapshot-'));
  t.after(() => rm(source,{recursive:true,force:true}));
  await mkdir(join(source,'memory'));
  const note = join(source,'memory','note.md');
  await writeFile(note,'original');
  await writeFile(join(source,'auth.json'),'excluded');
  const assets = await snapshot({project:source});
  assert.equal(assets.files.size,1);
  let i = 0, root;
  const {answers,usage} = await runTask(recall,assets,{},async ({cwd}) => {
    if (i === 0) root = cwd;
    assert.equal(cwd,root);
    const copy = join(cwd,'.logox','memory','note.md');
    assert.equal(await readFile(copy,'utf8'), i ? 'changed' : 'original');
    await writeFile(copy,'changed');
    const quote = recall.reference[i]['quote.json'].replace('1550','1100');
    await writeFile(join(cwd,'quote.json'),quote);
    return {sessionId:String(++i), durationMs:20, usage:{requests:2,costUsd:i===3 ? null : 1}};
  });
  assert.equal(i,3);
  assert.equal(usage.requests,6);
  assert.equal(usage.costUsd,null);
  assert.equal((await recall.evaluate(answers)).score,93.75);
  assert.equal(await readFile(note,'utf8'),'original');
  await assert.rejects(readFile(join(root,'quote.json')), {code:'ENOENT'});
});

test('comparison uses only matching per-task revisions, even after a suite expands', async () => {
  const row = (id,key,score) => ({id,key,score,usage:{}});
  const a = {format:1,rows:[row('t02','a',10),row('t04','a',0)]};
  const b = {format:1,rows:[row('t02','a',30),row('t04','b',100),row('t06','a',100)]};
  assert.match(compare(a,b),/1\/3 .*10\.00 → 30\.00/);
  assert.throws(() => compare(a,{...b,rows:b.rows.slice(1)}),/No completed/);
  await assert.rejects(loadSuite('t02,t02'));
});

test('headless CLI with loopback model, paired snapshots, report and offline replay', async t => {
  const root = await mkdtemp(join(tmpdir(),'logox-growth-smoke-'));
  let count = 0;
  const server = createServer((request,response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data',chunk => {body += chunk;});
    request.on('end',() => {
      response.writeHead(200,{'content-type':'text/event-stream'});
      const read = ++count <= 4 && !JSON.parse(body).messages.some(message => message.role === 'tool');
      const delta = read ? {tool_calls:[{index:0,id:'inspect',type:'function',function:{name:'Script',
        arguments:JSON.stringify({description:'Read the invoice',code:'return await tools.Read({file_path:"invoice.cjs"})'})}}]}
        : {content:'Done.\n<synopsis>Finished.</synopsis>'};
      response.end('data: ' + JSON.stringify({choices:[{index:0,delta,finish_reason:read ? 'tool_calls' : 'stop'}]}) +
        '\n\ndata: ' + JSON.stringify({choices:[],usage:{prompt_tokens:15,completion_tokens:4}}) + '\n\ndata: [DONE]\n\n');
    });
  });
  t.after(async () => {server.closeAllConnections(); server.close(); await rm(root,{recursive:true,force:true});});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const cli = fileURLToPath(new URL('./run.mjs',import.meta.url));
  await mkdir(join(root,'memory'));
  await writeFile(join(root,'memory','MEMORY.md'),'Mock project');
  const result = await runCommand(process.execPath,[cli,'live','--provider','deepseek','--model','deepseek-chat',
    '--endpoint','http://127.0.0.1:' + server.address().port + '/v1','--tasks','t02','--out',root,'--project',root],
    {env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,USERPROFILE:root,HOME:root,DEEPSEEK_API_KEY:'fixture'}});
  assert.equal(result.code,0,result.stderr + result.stdout);
  const folder = result.stdout.match(/Results: (.+)/)[1].trim();
  for (const mode of ['fresh','personal']) {
    const dir = join(folder,mode);
    const report = JSON.parse(await readFile(join(dir,'summary.json'),'utf8'));
    assert.equal(report.rows[0].score,0);
    assert.ok(report.rows[0].usage.requests > 0);
    assert.deepEqual(report.rows[0].sessions[0].tools,{outer:1,nested:1,browser:0});
    const replay = await runCommand(process.execPath,[cli,'replay',dir]);
    assert.equal(replay.code,0,replay.stderr);
  }
});
