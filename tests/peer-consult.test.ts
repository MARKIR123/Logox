import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/application.js';
import {builtinActors} from '../src/actors/builtins.js';
import {serializeActor} from '../src/actors/definitions.js';
import {loadConfig} from '../src/config/config.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {asksFor} from '../src/runtime/asks.js';
import type {ModelRequest, ModelTurn} from '../src/runtime/messages.js';
import {waitFor} from './wait-for.js';

const answer = 'ochre-341', question = 'Which shade is in palette.txt?';
const complete = (text: string): ModelTurn => ({stop:'complete', message:{role:'assistant', text}});
const done = complete('Ready.\n\n'+synopsisBlock({title:'Ready', summary:'Answered.'}));
const call = (id: string, name: string, args: unknown): ModelTurn => ({stop:'tools', message:{role:'assistant', text:'',
  toolCalls:[{id, name, arguments:JSON.stringify(args)}]}});
const send = (id: string, to: string, type: string, message: string) => call(id, 'SendMessage', {to,type,message});

for (const mode of ['read', 'Write', 'SendMessage', 'empty', 'staged', 'prior', 'busy'] as const) test(`peer ask via application: ${mode}`, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-consult-'))), sessionId = 'peer';
  const file = join(cwd,'palette.txt'), marker = join(cwd,'marker.txt'), staged = mode==='staged' || mode==='busy';
  const discuss = mode==='read' || staged || mode==='prior';
  const assign = (ownerId:string, prompt:string) => call('start-'+ownerId,'Actor',{tasks:[{ownerId,title:'Review the palette',prompt}]});
  const follow = 'What number follows the dash?';
  const consults: ModelRequest[] = [], techne: ModelRequest[] = [];
  let director = 0, kalon = 0, inFlight = false, received = false, noticeReceived = false;
  try {
    await writeFile(file, answer);
    await mkdir(join(cwd,'.logox','actors'), {recursive:true});
    await writeFile(join(cwd,'.logox','actors','kalon.md'), serializeActor({...builtinActors.find(a=>a.id==='kalon')!, prompt:'Palette keeper 783.'}));
    for (const id of ['kalon','techne']) {
      const dir = join(cwd,'.logox','skills',id);
      await mkdir(dir, {recursive:true});
      await writeFile(join(dir,'shade.md'), `---\nname: shade-${id}\ndescription: Palette lookup\nactors: [${id}]\n---\nCheck palette.txt.`);
    }
    const config = await loadConfig(cwd, {permissions:{mode:'creative'}, provider:{model:'fixture',context_window:131072},
      kernel:{request_fingerprints:true,max_retries:0}}, {},cwd,cwd);
    const base = {cwd,config,sessionId,env:{},authPath:join(cwd,'auth.json'),resourceOptions:{home:cwd,boundary:cwd}};
    const app = await createApplication({...base,
      fetcher:()=>assert.fail('offline'), provider:{async respond(req): Promise<ModelTurn> {
        // The last consult request is deliberately text-only (no tools).
        if (req.system.includes('Palette keeper 783.') && !req.tools.some(tool=>tool.name==='SendMessage')) {
          consults.push(req);
          if (consults.length===1) {
            if (discuss) return call('shade','Read',{file_path:file});
            if (mode==='Write') return call('mark','Write',{file_path:marker,content:'wrong'});
            if (mode==='SendMessage') return send('nested','aletheia','ask','Check palette.');
          }
          return complete(!discuss ? '' : consults.length===2 ? answer : 'Number 341.');
        }
        switch (req.fingerprint?.ownerId) {
          case 'logox':
            if (++director===1 && staged) return assign('kalon','Stand by.');
            if (director===1+Number(staged)) {
              if (mode==='busy') await waitFor(()=>inFlight,Boolean);
              else if (staged) await waitFor(()=>app.store.getSnapshot().activities.find(a=>a.ownerId==='kalon')?.status,s=>s==='completed');
              return assign('techne','Ask Kalon. Private context: fir-991.');
            }
            if (req.messages.some(m=>m.role==='tool' && m.callId==='notice' && !m.isError)) noticeReceived = true;
            if (director===2+Number(staged)) return send('notice','aletheia','inform','FYI only.');
            break;
          case 'techne':
            techne.push(req);
            if (techne.length===1) return send('first','kalon','ask',question);
            if (techne.length===2 && discuss) {received = true; return send('again','kalon','ask',follow);}
            if (techne.length===3 && discuss) return send('note','kalon','inform','FYI only.');
            break;
          case 'kalon':
            kalon++;
            if (mode==='busy') {
              inFlight = true;
              await waitFor(()=>received,Boolean);
            }
        }
        return done;
      }}});
    try {
      const opened = t.mock.method(asksFor(app.store),'open');
      if (mode==='prior') {
        await app.submit('Unrelated status check.', 'kalon');
        await waitFor(()=>kalon>0 && !app.ensemble.isBusy(),Boolean);
      }
      await app.submit('Check one color.');
      await waitFor(()=>director>0 && !app.ensemble.isBusy(),Boolean,{timeoutMs:15000});
      const result = techne[1]?.messages.find(m=>m.role==='tool' && m.callId==='first');
      assert.ok(result?.role==='tool');
      const activities = app.store.getSnapshot().activities;
      assert.equal(activities.filter(a=>a.ownerId==='kalon').length,staged||mode==='prior'?1:0);
      assert.ok(noticeReceived, 'Director inform was actually delivered to the inbox');
      assert.ok(!activities.some(a=>a.ownerId==='aletheia'));
      if (staged || mode==='prior') {
        const peer = activities.find(a=>a.ownerId==='kalon')!, asker = activities.find(a=>a.ownerId==='techne')!;
        assert.equal((peer.rootActivityId??peer.activityId)===(asker.rootActivityId??asker.activityId),staged);
      }
      assert.equal(app.plans.peek()?.nodes.length??0,1+Number(staged));
      assert.equal(opened.mock.callCount(),0);
      assert.equal(existsSync(marker),false);
      assert.ok(consults.length, result.text);
      if (!staged && mode!=='prior') assert.equal((await app.journal.load(sessionId,'kalon')).length,0);
      if (!discuss) {
        assert.ok(!consults.some(req=>req.messages.some(m=>m.role==='user' && m.text.includes('Check palette.'))), 'no nested consult');
        assert.ok(result.isError);
        assert.match(result.text,/No reply from kalon/);
        return;
      }
      assert.ok(techne[3]?.messages.some(m=>m.role==='tool' && m.callId==='note' && !m.isError));
      assert.equal(consults.length,3);
      const context = JSON.stringify([consults[2]!.system,consults[2]!.messages]);
      assert.ok(context.includes(question) && context.includes(answer) && context.includes(follow));
      assert.deepEqual(consults[0]!.tools.map(t=>t.name).sort(),['Glob','Grep','Read']);
      assert.match(consults[0]!.system,/Palette keeper 783/);
      assert.match(consults[0]!.system,/shade-kalon/);
      assert.ok(!JSON.stringify(consults).includes('shade-techne'));
      assert.ok(!JSON.stringify(consults).includes('fir-991'));
      assert.ok(consults[0]!.messages.some(m=>m.text.includes(question)));
      assert.ok(consults[1]!.messages.some(m=>m.role==='tool' && m.callId==='shade' && m.text.includes(answer)));
      assert.ok(!result.isError);
      assert.match(result.text,/^\[Reply from kalon\]\s*ochre-341/);
      assert.ok(techne[2]?.messages.some(m=>m.role==='tool' && m.callId==='again' && m.text.includes('Number 341.')));
    } finally {await app.close();}
    // Only a successful discussion reaches this point. Reopen without regenerating it.
    const reopened = await createApplication({...base,fetcher:()=>assert.fail('offline'), provider:{async respond(){return done;}}});
    try {
      const history = await reopened.journal.load(sessionId,'techne');
      const fact = history.map(entry=>entry.step?.facts).find(f=>f && 'consultation' in f);
      assert.partialDeepStrictEqual(fact,{consultation:{answer}});
    } finally {await reopened.close();}
  } finally {await rm(cwd,{recursive:true,force:true,maxRetries:5});}
});

test('only the relevant exchange follows an immediate consultation into a formal task', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-consult-start-')));
  const formal: ModelRequest[] = [];
  let director = 0, consulted = 0;
  try {
    const config = await loadConfig(cwd, {permissions:{mode:'creative'}, provider:{model:'fixture',context_window:131072},
      kernel:{request_fingerprints:true,max_retries:0}}, {},cwd,cwd);
    const app = await createApplication({cwd,config,sessionId:'upgrade',env:{},authPath:join(cwd,'auth.json'),resourceOptions:{home:cwd,boundary:cwd},
      fetcher:()=>assert.fail('offline'),provider:{async respond(req) {
        if (req.fingerprint?.ownerId==='logox') {
          if (++director===1) return send('initial','kalon','ask',question);
          if (director===2) return send('other','techne','ask','Unrelated-337');
          if (director===3) return call('dispatch','Actor',{tasks:[{ownerId:'kalon',title:'Apply choice',prompt:'Use the color you suggested.'}]});
        } else if (req.fingerprint?.ownerId==='kalon') formal.push(req);
        else if (!req.fingerprint) return complete(++consulted===1 ? answer : 'Unrelated-337');
        return done;
      }}});
    try {
      await app.submit('Ask for a color and put the choice to work.');
      await waitFor(()=>director>0 && !app.ensemble.isBusy(),Boolean,{timeoutMs:15000});
      assert.equal(consulted,2);
      assert.ok(formal.length);
      const history = formal[0]!.messages.map(m=>m.text).join('\n');
      assert.ok(history.includes(question) && history.includes(answer), 'formal task received the earlier question and judgment');
      assert.ok(!history.includes('Unrelated-337'));
    } finally {await app.close();}
  } finally {await rm(cwd,{recursive:true,force:true,maxRetries:5});}
});
