import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import type {ModelTurn} from '../src/runtime/messages.js';
import {waitFor} from './wait-for.js';

test('only the last successful exchange with this recipient in this activity follows a question', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-followup-')));
  const inputs: string[] = [];
  const questions = [
    ['kalon', 'candidate-101'], ['techne', 'elsewhere-202'], ['kalon', 'compare-303'],
    ['kalon', 'failure-404'], ['kalon', 'refine-505'], ['kalon', 'new-task-606'],
  ] as const;
  let next = 0, limit = 5;
  try {
    const config = await loadConfig(cwd, {permissions:{mode:'creative'}, provider:{model:'fixture',context_window:131072},
      kernel:{request_fingerprints:true,max_retries:0}}, {},cwd,cwd);
    const app = await createApplication({cwd, config, sessionId:'follow', env:{}, authPath:join(cwd,'auth.json'), resourceOptions:{home:cwd,boundary:cwd},
      fetcher:()=>assert.fail('offline'), provider:{async respond(req): Promise<ModelTurn> {
        if (req.fingerprint?.ownerId==='logox') {
          if (next===limit) return {stop:'complete',message:{role:'assistant',text:'Done.\n\n'+synopsisBlock({title:'Done',summary:'Comparison.'})}};
          const [to,message] = questions[next++]!;
          return {stop:'tools',message:{role:'assistant',text:'',toolCalls:[{id:'q'+next,name:'SendMessage',arguments:JSON.stringify({to,type:'ask',message})}]}};
        }
        inputs.push(req.messages.map(m=>m.text).join('\n'));
        if (next===4) throw new Error('no answer');
        return {stop:'complete',message:{role:'assistant',text:'option-'+next}};
      }}});
    try {
      for (limit of [5,6]) {
        await app.submit('Review palette. Private instruction: private-777.');
        await waitFor(()=>!app.ensemble.isBusy(),Boolean);
      }
      assert.equal(inputs.length, 6);
      assert.match(inputs[2]!, /reference only[^]*candidate-101[^]*option-1[^]*compare-303/);
      assert.doesNotMatch(inputs[1]!, /candidate-101|option-1/);
      assert.doesNotMatch(inputs[2]!, /elsewhere-202|option-2/);
      assert.match(inputs[4]!, /compare-303[^]*option-3[^]*refine-505/);
      assert.doesNotMatch(inputs[4]!, /candidate-101|failure-404|option-1/);
      assert.doesNotMatch(inputs[5]!, /reference only|option-|refine-505/);
      assert.doesNotMatch(inputs.join('\n'), /private-777/);
    } finally {await app.close();}
  } finally {await rm(cwd,{recursive:true,force:true,maxRetries:5});}
});
