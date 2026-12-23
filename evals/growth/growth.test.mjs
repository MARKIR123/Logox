import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {cp, link, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runCommand} from '../lib/exec.mjs';
import {findBaseline, projectReport, save, sumUsage} from './evidence.mjs';
import {examEnvironment} from './transport.mjs';
import {conditions} from './plan.mjs';
import {loadSuite, compare, hash} from './suite.mjs';
import {runTask, snapshot} from './session.mjs';
import {readSkillPackage} from '../../dist/src/resources/skill-package.js';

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

test('comparison names regressions even when the total rises or stays flat', async () => {
  const solved = await recall.evaluate(recall.reference);
  function report(...misses) {
    const checks = {...solved.checks};
    for (const id of misses) checks['session-3/' + id] = false;
    return {format:1,rows:[{...solved,checks,status:'completed',usage:{},score:100*(1-misses.length/solved.total)}]};
  }
  const a = report('J','K','O','P'), b = report('J','L','O'), c = report('I','J','P');
  assert.ok(compare(a,b).includes('改善 2 `session-3/K` `session-3/P`；退步 1 `session-3/L`；仍失败 2 `session-3/J` `session-3/O`；持续通过 11'));
  assert.ok(compare(b,c).includes('改善 2 `session-3/L` `session-3/O`；退步 2 `session-3/I` `session-3/P`；仍失败 1 `session-3/J`；持续通过 11'));
});

test('comparison excludes unfinished rows and never treats a missing check as failure', () => {
  const row = {id:'t02',key:'v',score:0,status:'completed',checks:{one:true,two:false},total:2,usage:{}};
  const a = {format:1,rows:[row,{...row,id:'t04'}],fingerprint:{model:'a'}};
  const b = {...a,fingerprint:{model:'b'},rows:[row,{...row,id:'t04',checks:{one:false,two:true}}]};
  for (const partial of [{...b,interruptedAt:'t04'}, {...b,rows:[row,{...b.rows[1],status:'failed'}]}]) {
    const result = compare(a,partial);
    assert.match(result,/运行条件有变化（model）/);
    assert.match(result,/1\/2 道/);
    assert.doesNotMatch(result,/- t04：/);
  }
  for (const checks of [undefined,{one:false},{one:false,two:null},{one:false,other:true}]) {
    const result = compare(a,{...b,rows:[row,{...b.rows[1],checks}]});
    assert.match(result,/- t04：检查点不全或不一致/);
    assert.doesNotMatch(result,/退步 1/);
  }
});

test('Quick and Full support explicit task selections', async () => {
  const ids = async (...args) => (await loadSuite(...args)).map(task => task.id);
  assert.deepEqual(await ids(undefined,'quick'),['t04','t09']);
  assert.deepEqual(await ids(undefined,'full'),['t02','t04','t06','t09']);
  assert.deepEqual(await ids('t02','quick'),['t02']);
  await assert.rejects(ids(undefined,'missing'),/tier/);
});

async function treeDigest(root) {
  const files = await readdir(root,{recursive:true,withFileTypes:true});
  return hash(JSON.stringify(await Promise.all(files.filter(f => f.isFile()).map(async f => {
    const path = join(f.parentPath,f.name);
    return [path,hash(await readFile(path))];
  }))));
}

test('user and project assets are opt-in, identified by content and isolated from exam writes', async t => {
  const root = await mkdtemp(join(tmpdir(),'logox-growth-imports-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const user = join(root,'user','.logox'), project = join(root,'project','.logox');
  for (const dir of [user,project]) {
    await mkdir(join(dir,'programs','general'),{recursive:true});
    await writeFile(join(dir,'auth.json'),'sentinel');
    await writeFile(join(dir,'config.toml'),'sentinel');
  }
  await mkdir(join(user,'skills','shared'),{recursive:true});
  await writeFile(join(user,'skills','shared','common.md'),'---\nname: common\n---\nGuidance');
  await mkdir(join(project,'memory'));
  await writeFile(join(project,'memory','note.md'),'note');
  await writeFile(join(user,'programs','general','a.js'),'return 1');
  await writeFile(join(project,'programs','b.js'),'return 2');
  const before = await treeDigest(root);
  assert.equal((await snapshot({user,project})).files.size,2);
  const assets = await snapshot({user,project,includePrograms:true});
  assert.deepEqual(assets.importedAssets.map(a => a.assetId),[
    'skill:user:common','program:general/a','memory:project:note','program:b',
  ]);
  assert.deepEqual(assets.importedAssets[1],{kind:'program',assetId:'program:general/a',name:'general/a',
    digest:hash('return 1'),originRef:'user:programs/general/a.js'});
  await runTask(batch,assets,{},async ({home,cwd}) => {
    const env = examEnvironment(home,{});
    assert.equal(env.LOGOX_EVAL,'1');
    assert.equal(env.LOGOX__MCP__PLAYWRIGHT,'false');
    assert.equal(env.LOGOX__HOOKS__ENABLED,'false');
    assert.equal(env.TMPDIR,home);
    assert.equal(env.DEEPSEEK_API_KEY,undefined);
    for (const dir of [home,cwd]) {
      await assert.rejects(readFile(join(dir,'.logox','auth.json')),{code:'ENOENT'});
      await assert.rejects(readFile(join(dir,'.logox','config.toml')),{code:'ENOENT'});
    }
    for (const file of [join(home,'.logox','skills','shared','common.md'),join(cwd,'.logox','memory','note.md'),
      join(cwd,'.logox','programs','general','a.js'),join(cwd,'.logox','programs','b.js')]) {
      await readFile(file);
      await writeFile(file,'exam changes');
    }
    return {sessionId:'test',durationMs:1,usage:{requests:0}};
  });
  assert.equal(await treeDigest(root),before);
  await writeFile(join(user,'programs','b.js'),'conflict');
  await assert.rejects(snapshot({user,project,includePrograms:true}),/Duplicate/);
});

test('one portable skill reaches the exam with its original bytes, paths and frozen production revision', async t => {
  const project = await mkdtemp(join(tmpdir(),'logox-growth-package-'));
  t.after(() => rm(project,{recursive:true,force:true}));
  const relative = 'skills/public/ops/network-diagnosis', dir = join(project,relative);
  await cp(new URL('../../src/resources/builtin-skills/public/ops/network-diagnosis/',import.meta.url),dir,{recursive:true});
  const source = await readSkillPackage(join(dir,'SKILL.md'),join(project,'skills'));
  const frozen = await snapshot({project});
  assert.equal(frozen.files.size,4);
  assert.deepEqual(frozen.importedAssets,[{kind:'skill',assetId:'skill:project:network-diagnosis',name:'network-diagnosis',
    digest:source.revision,originRef:'project:' + relative + '/SKILL.md'}]);
  const script = join(dir,'scripts','classify.py');
  await writeFile(script,Buffer.from([0,255,13,10]));
  const changed = await snapshot({project});
  assert.notEqual(changed.digest,frozen.digest);
  assert.deepEqual(changed.files.get(join('work','.logox',relative,'scripts','classify.py')),await readFile(script));
  await runTask(batch,frozen,{},async ({cwd,home}) => {
    const target = join(cwd,'.logox',relative);
    assert.deepEqual(await readSkillPackage(join(target,'SKILL.md'),join(cwd,'.logox','skills')),source);
    await assert.rejects(readdir(join(home,'.logox','skills')),{code:'ENOENT'});
    await assert.rejects(readdir(join(cwd,'.logox','programs')),{code:'ENOENT'});
    return {sessionId:'test',durationMs:1,usage:{requests:0}};
  });
});

test('a malformed or linked skill package fails as a whole instead of leaking individual attachments', async t => {
  const user = await mkdtemp(join(tmpdir(),'logox-growth-invalid-'));
  t.after(() => rm(user,{recursive:true,force:true}));
  const dir = join(user,'skills','sample'), entry = join(dir,'SKILL.md');
  await mkdir(dir,{recursive:true});
  await writeFile(entry,'---\nname: wrong\ndescription: Test\n---\nBody');
  await assert.rejects(snapshot({user}),/mismatched directory/);
  await writeFile(entry,'---\nname: sample\ndescription: Test\n---\nBody');
  await writeFile(join(dir,'.hidden'),'private');
  await assert.rejects(snapshot({user}),/Hidden/);
  await rm(join(dir,'.hidden'));
  await writeFile(join(user,'auth.json'),'private');
  await link(join(user,'auth.json'),join(dir,'data.bin'));
  await assert.rejects(snapshot({user}),/link/);
  await rm(join(dir,'data.bin'));
  await symlink(user,join(dir,'outside'),'junction');
  await assert.rejects(snapshot({user}),/link/);
});

test('program whitelist fails closed on links, path escapes, hidden files and unknown formats', async t => {
  const root = await mkdtemp(join(tmpdir(),'logox-growth-links-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const project = join(root,'project'), dir = join(project,'programs');
  await mkdir(dir,{recursive:true});
  const take = () => snapshot({project,includePrograms:true});
  for (const name of ['.hidden.js','run.cjs','two.parts.js','run.js.txt','wrong name.js']) {
    const file = join(dir,name);
    await writeFile(file,'bad');
    await assert.rejects(take(),/Invalid/);
    await rm(file);
  }
  const outside = join(root,'outside');
  await mkdir(outside);
  await writeFile(join(outside,'hidden.js'),'return 1');
  await symlink(outside,join(dir,'escape'),'junction');
  await assert.rejects(take(),/Linked/);
  await symlink(project,join(root,'alias'),'junction');
  await assert.rejects(snapshot({project:join(root,'alias'),includePrograms:true}),/Linked/);
  const files = new Map([['work/.logox/programs/../escape.js','return 1']]);
  await assert.rejects(runTask(batch,{files},{},async () => assert.fail('Unexpected run')),/snapshot path/);
});

test('baseline requires every condition, clean completion and freshly verified answer bytes and checks', async t => {
  const root = await mkdtemp(join(tmpdir(),'logox-growth-prior-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const tasks = [batch,recall], runId = 'prior', dir = join(root,runId,'fresh');
  await mkdir(dir,{recursive:true});
  const fingerprint = await conditions({provider:'deepseek',model:'deepseek-chat',reasoningEffort:'low',seed:'1',budget:'normal'},tasks);
  const report = {mode:'fresh',format:1,selected:tasks.map(t => t.id),fingerprint,rows:[],assets:hash('[]'),importedAssets:[]};
  for (const task of tasks) {
    const answers = task.reference;
    report.rows.push({...await task.evaluate(answers),status:'completed',usage:{...sumUsage([]),durationMs:1,requests:1},
      answerHash:hash(JSON.stringify(answers))});
    await save(dir,task.id + '.answers.json',answers);
  }
  const summary = projectReport({runId,startedAt:new Date().toISOString(),tier:'quick',fingerprint},report);
  await save(join(root,runId),'eval-summary.v1.json',summary);
  await save(dir,'summary.json',report);
  const select = (fp = fingerprint) => findBaseline(root,fp,tasks);
  assert.equal((await select()).runId,runId);
  for (const field of ['provider','model','endpointHash','reasoningEffort','promptConfigHash','cliHash','runnerHash',
    'graderHash','taskKeys','seed','budget','environment','protocol']) {
    assert.ok(Object.hasOwn(fingerprint,field));
    assert.equal(await select({...fingerprint,[field]:field === 'taskKeys' ? {t04:batch.key} : 'changed'}),undefined,field);
  }
  for (const patch of [{interruptedAt:'t09'},{rows:report.rows.slice(0,1)},
    {rows:[{...report.rows[0],status:'failed'},report.rows[1]]},
    {rows:[{...report.rows[0],checks:{}},report.rows[1]]}]) {
    await save(dir,'summary.json',{...report,...patch});
    assert.equal(await select(),undefined);
  }
  await save(dir,'summary.json',report);
  await save(dir,'t04.answers.json',[{}]);
  assert.equal(await select(),undefined);
});

test('usage totals retain currencies and partial counts and weight cache hits by token', () => {
  const a = {inputTokens:10,outputTokens:1,cacheReadTokens:9,cacheWriteTokens:0,unpricedCalls:1,
    costs:[{currency:'USD',estimated:1,partialCount:1,zeroCostCount:0}]};
  const b = {...a,inputTokens:90,cacheReadTokens:1,costs:[{...a.costs[0],currency:'CNY'}]};
  const total = sumUsage([a,b]);
  assert.equal(total.cacheHitRate,0.1);
  assert.equal(total.unpricedCalls,2);
  assert.deepEqual(total.costs,[...a.costs,...b.costs]);
  assert.equal(total.reasoningTokens,undefined);
});

test('headless CLI with loopback model, paired snapshots, report and offline replay', async t => {
  const root = await mkdtemp(join(tmpdir(),'logox-growth-smoke-'));
  let count = 0;
  const requests = [];
  const server = createServer((request,response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data',chunk => {body += chunk;});
    request.on('end',() => {
      response.writeHead(200,{'content-type':'text/event-stream'});
      requests.push({body,auth:request.headers.authorization});
      const read = ++count <= 4 && !JSON.parse(body).messages.some(message => message.role === 'tool');
      const delta = read ? {tool_calls:[{index:0,id:'inspect',type:'function',function:{name:'Script',
        arguments:JSON.stringify({description:'Read the invoice',code:count === 1 ?
          'return await tools.Read({file_path:"invoice.cjs"})' : 'return await use("sentinel")'})}}]}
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
  await cp(new URL('../../src/resources/builtin-skills/public/ops/network-diagnosis/',import.meta.url),
    join(root,'skills','public','ops','network-diagnosis'),{recursive:true});
  await mkdir(join(root,'programs'));
  await writeFile(join(root,'programs','sentinel.js'),[
    'const statuses = [typeof process, typeof fetch];',
    'for (const call of [() => tools.Shell({command:"echo blocked"}),',
    '  () => tools.WebFetch({url:"http://127.0.0.1:' + server.address().port + '/forbidden"})]) {',
    '  try { await call(); statuses.push("unexpected"); } catch (e) { statuses.push(e.disposition); }',
    '}',
    'const script = await tools.Read({file_path:".logox/skills/public/ops/network-diagnosis/scripts/classify.py",limit:1});',
    'return statuses.join("-") + script.text;',
  ].join('\n'));
  const result = await runCommand(process.execPath,[cli,'live','--include-programs','--provider','deepseek','--model','deepseek-chat',
    '--context-window','65536','--endpoint','http://127.0.0.1:' + server.address().port + '/v1','--tasks','t02','--out',root,'--project',root],
    {env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,USERPROFILE:root,HOME:root,LOGOX_EVAL_API_KEY:'fixture-credential'}});
  assert.equal(result.code,0,result.stderr + result.stdout);
  assert.equal(count,4);
  assert.ok(requests.every(r => r.auth === 'Bearer fixture-credential' && !r.body.includes('fixture-credential')));
  const receipt = JSON.parse(requests[3].body).messages.find(m => m.role === 'tool');
  assert.match(JSON.stringify(receipt),/undefined-undefined-denied-denied/);
  assert.match(JSON.stringify(receipt),/Classify one sanitized, offline connection trace/);
  const folder = result.stdout.match(/Results: (.+)/)[1].trim();
  const summary = JSON.parse(await readFile(join(folder,'eval-summary.v1.json'),'utf8'));
  const delta = await readFile(join(folder,'comparison.md'),'utf8');
  assert.match(delta,/改善 0；退步 0；仍失败 \d+ .*持续通过 \d+/);
  const offline = await runCommand(process.execPath,[cli,'compare',join(folder,'fresh'),join(folder,'personal')]);
  assert.equal(offline.code,0,offline.stderr);
  assert.equal(offline.stdout.trim(),delta.trim());
  assert.equal(summary.personal.importedAssets.find(a => a.kind === 'program').assetId,'program:sentinel');
  assert.equal(summary.actualRunUsage.inputTokens,60);
  assert.equal(summary.actualRunUsage.outputTokens,16);
  for (const mode of ['fresh','personal']) {
    const dir = join(folder,mode);
    const report = JSON.parse(await readFile(join(dir,'summary.json'),'utf8'));
    assert.equal(report.rows[0].score,0);
    assert.match(report.rows[0].sessions[0].sessionId,/^growth-eval-/);
    assert.ok(report.rows[0].usage.requests > 0);
    assert.deepEqual(report.rows[0].sessions[0].tools,{outer:1,nested:mode === 'personal' ? 4 : 1,browser:0});
    const replay = await runCommand(process.execPath,[cli,'replay',dir]);
    assert.equal(replay.code,0,replay.stderr);
  }
});
