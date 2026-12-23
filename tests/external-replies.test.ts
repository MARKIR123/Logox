import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTerminalApplication} from '../src/application.js';
import {loadTerminalExtensions} from '../src/terminal-extensions.js';
import {loadConfig} from '../src/config/config.js';
import {pluginSessions, type ToolReceipt} from '../src/terminal-plugin.js';
import {finalizingProvider} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

async function setup() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-replies-')));
  const directory = join(cwd, '.logox', 'terminal-extensions');
  await mkdir(directory, {recursive: true});
  await writeFile(join(directory, 'fixture.mjs'), `export function activate(api) {
    api.registerTool('Question', {description:'Ask', parameters:{type:'object'},
      handler() {return {text:'posted',receipt:'opaque-id',outbound:{service:'Test',message:'Sample',summary:'Original topic',to:'Remote'}};}});
  }`);
  const config = await loadConfig(cwd, {provider:{model:'fixture',context_window:131072}, permissions:{mode:'creative'}}, {}, cwd, cwd);
  const requests: string[] = [];
  let block = 0, release = () => {};
  const provider = finalizingProvider({async respond(q) {
    requests.push(JSON.stringify(q.messages));
    if (requests.length === block) await new Promise<void>(resolve => {release = resolve;});
    if (requests.length === 1) return {stop:'tools',message:{role:'assistant', text:'',toolCalls:[{id:'same',name:'Question',arguments:'{}'}]}};
    return {stop:'complete', message:{role:'assistant',text:'Finished.'}};
  }});
  async function start() {
    const native = await createTerminalApplication({cwd, config, sessionId:'replies', provider, resourceOptions:{home:cwd,boundary:cwd},env:{},authPath:join(cwd,'auth.json')});
    const {application: app} = await loadTerminalExtensions(native,cwd,cwd,{});
    const life = new AbortController();
    const session = pluginSessions(app,'plugin-fixture',life.signal)();
    const rows: ToolReceipt[] = [];
    session.onToolReceipts(batch => rows.push(...batch));
    return {app, session, rows, close:async () => {life.abort(); await app.close();},
      reply:(key:string) => ({key, sender:'Remote', title:'Reply', body:'unique-' + key, replyTo:rows[0]!.replyTo!}),
      idle:() => waitFor(() => !app.activeSession().isBusy(), Boolean)};
  }
  return {requests, start, block:(index:number) => {block = index;}, release:() => release(), cleanup:() => rm(cwd,{recursive:true,force:true})};
}

for (const mode of ['running','idle','busy','cancel','cancel-resume'] as const) test('matched external replies: ' + mode, async () => {
  const f = await setup();
  let h = await f.start();
  try {
    if (mode === 'running' || mode === 'cancel') f.block(2);
    await h.app.submit('Ask about our sample');
    await waitFor(() => f.requests.length === 2, Boolean);
    assert.equal(h.rows[0]?.live,true);
    const id = h.rows[0]!.replyTo!.activityId;
    if (mode === 'cancel') {h.app.activeSession().cancel(id); f.release();}
    if (mode !== 'running') await h.idle();
    if (mode === 'busy') {
      f.block(3);
      await h.app.submit('Other task');
      await waitFor(() => f.requests.length === 3, Boolean);
    }
    if (mode === 'cancel-resume') f.block(3);
    const rows = [h.reply('one'),h.reply('two')];
    await h.session.replies(rows);
    await h.session.replies(rows);
    if (mode === 'cancel-resume') {
      await waitFor(() => f.requests.length === 3, Boolean);
      const current = h.app.activeSession().ensemble.getActiveTask('logox')!;
      h.app.activeSession().cancel(current.activityId);
      f.release(); await h.idle();
      await h.session.replies([h.reply('after-stop')]);
    }
    f.release();
    await h.idle();
    const count = mode === 'cancel' ? 2 : mode === 'busy' ? 4 : 3;
    assert.equal(f.requests.length,count);
    if (mode !== 'cancel') {
      assert.match(f.requests.at(-1)!,/Original topic/);
      assert.match(f.requests.at(-1)!,/untrusted advice/);
      assert.equal(f.requests.join('').split('unique-one').length,2);
      assert.equal(f.requests.join('').split('unique-two').length,2);
    }
    const copies = () => h.app.store.getSnapshot().messages.filter(m => m.text.includes('unique-one'));
    assert.equal(copies().length,1);
    assert.deepEqual(copies()[0]?.externalReport?.replyTo,rows[0]!.replyTo);
    if (mode === 'idle' || mode === 'running') {
      h.session.report(h.reply('legacy'));
      await h.close(); h = await f.start();
      assert.equal(h.rows[0]?.live,false);
      assert.equal(copies().length,1);
      assert.deepEqual(copies()[0]?.externalReport?.replyTo,rows[0]!.replyTo);
      await h.session.replies([h.reply('legacy'), h.reply('late')]);
      assert.ok(h.app.store.getSnapshot().messages.find(m => m.text === 'unique-legacy')?.externalReport?.replyTo);
      assert.equal(h.app.activeSession().isBusy(),false);
      assert.equal(f.requests.length,count);
      await h.app.submit('/new');
      await assert.rejects(h.session.replies(rows),/Session changed/);
    }
  } finally {f.release(); await h.close(); await f.cleanup();}
});
