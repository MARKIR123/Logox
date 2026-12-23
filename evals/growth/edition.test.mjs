import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AssetHistory} from '../../dist/src/store/asset-history.js';
import {workspaceDataDir} from '../../dist/src/config/project-data.js';
import {packageRevision} from '../../dist/src/resources/skill-package.js';
import {Resources} from '../../dist/src/resources/manager.js';
import {editionSnapshot} from './edition.mjs';
import {snapshot,runTask} from './session.mjs';
import {hash} from './suite.mjs';
import {runCommand} from '../lib/exec.mjs';

const workspace = 'test~abcd123456', id = 'skill:project:handoff';
const entry = Buffer.from('---\nname: handoff\ndescription: Transfer one record.\n---\nUse data.bin.');
const pair = bytes => [{path:'SKILL.md',bytes:entry},{path:'data.bin',bytes}];
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'logox-edition-test-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const store = new AssetHistory(workspaceDataDir(workspace,home));
  const put = async (files,revision = packageRevision(files))=>{
    await store.observe(id,revision,files,'Observed');
    return {workspace,edition:id+'@'+revision};
  };
  return {home,put};
}

test('pinned older edition is visible alone, fresh has no packaged defaults and estimates bind the selected bytes',async t=>{
  const {home,put} = await fixture(t);
  await mkdir(join(home,'.logox','memory'),{recursive:true});
  await writeFile(join(home,'.logox','memory','note.md'),'Not an exam asset');
  const old = await put(pair(Buffer.from([0,1,2]))), current = await put(pair(Buffer.from([0,3,4])));
  const before = await editionSnapshot(old,home), after = await editionSnapshot(current,home);
  assert.notEqual(before.digest,after.digest);
  const short = {...old,edition:old.edition.slice(0,-54)};
  assert.deepEqual(await editionSnapshot(short,home),before);
  await put(pair(Buffer.from('ambiguous')),before.importedAssets[0].digest.slice(0,10)+'0'.repeat(54));
  await assert.rejects(editionSnapshot(short,home),/ambiguous/);
  assert.deepEqual([...before.files.values()].find(b=>b.length===3), Buffer.from([0,1,2]));
  assert.equal(before.files.size,2);
  assert.equal(before.importedAssets[0].assetId,id);
  for (const input of [await snapshot({}),before,after]) {
    await runTask({id:'probe',stages:[{files:{},outputs:[]}]},input,{progress:()=>{}},async ({cwd,home})=>{
      const resources = new Resources(cwd,{boundary:cwd,home});
      await resources.reload();
      assert.deepEqual(resources.skillsFor({actorId:'logox'}).map(s=>s.revision),input.importedAssets.map(a=>a.digest));
      return {sessionId:'test',durationMs:1,usage:{requests:0}};
    });
  }
  const run = (action,pin,...args)=>runCommand(process.execPath,[fileURLToPath(new URL('./run.mjs',import.meta.url)),action,
    '--workspace',workspace,'--edition',pin.edition,'--provider','deepseek','--model','deepseek-chat','--tasks','t02',...args],
    {env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:home,USERPROFILE:home}});
  const estimate = await run('estimate',old);
  assert.equal(estimate.code,0,estimate.stderr);
  const parsed = JSON.parse(estimate.stdout);
  assert.deepEqual(parsed.edition,before.importedAssets[0]);
  const stale = await run('live',current,'--expected-estimate',parsed.estimateFingerprint);
  assert.notEqual(stale.code,0);
  assert.match(stale.stderr,/estimate changed/);
});

test('historical imports reject missing, mixed, damaged, inaccessible or unsafe material before dispatch',async t=>{
  const {home,put} = await fixture(t);
  const bytes = Buffer.from('one');
  const valid = await put(pair(bytes));
  const take = pin=>editionSnapshot(pin,home);
  for (const bad of [{project:home},{user:home},{includePrograms:true},{workspace:'../other'},
    {edition:id+'@'+hash('missing')},{edition:id+'@abc'},{edition:'tool:Read@'+hash('other')}]) await assert.rejects(take({...valid,...bad}));
  await assert.rejects(take(await put(pair(bytes),hash('tampered'))),/mismatch/);
  for (const path of ['../bad','C:/bad','x\\bad','data:fork','aux.txt','a//b','/outside']) {
    await assert.rejects(take(await put([{path:'SKILL.md',bytes:entry},{path,bytes}])),/history path/);
  }
  const hidden = Buffer.from('---\nname: handoff\nactors: [kalon]\n---\nOnly Kalon.');
  await assert.rejects(take(await put([{path:'handoff.md',bytes:hidden}])),/not available/);
  assert.equal((await take(await put([{path:'handoff.reference.md',bytes:entry}]))).files.size,1);
  await writeFile(join(workspaceDataDir(workspace,home),'asset-history','content',hash(bytes)+'.gz'),'broken');
  await assert.rejects(take(valid),/header|damaged|invalid/i);
});