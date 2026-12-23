import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTerminalApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {answerEnvelope} from '../src/runtime/interactions.js';
import type {ModelRequest} from '../src/runtime/messages.js';
import {loadTerminalExtensions} from '../src/terminal-extensions.js';
import {pluginSessions, type ToolReceipt} from '../src/terminal-plugin.js';
import {finalizingProvider, waitForSnapshot} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

const fixture = `export function activate(api) {
  const monitor = s => s.onToolReceipts(rows => {
    for (const row of rows) if (row.receipt) s.notice('receipt=' + row.receipt);
  });
  monitor(api.session());
  api.registerTool('PostNote', {
    description: 'Deliver one note',
    parameters: {type:'object', properties:{message:{type:'string'}}, required:['message'], additionalProperties:false},
    outbound: ({message}) => ({service:'Test', to:'queue', message}),
    async handler({message}, session, signal) {
      session.notice('invoked:' + session.sessionId);
      if (message === 'wait') await new Promise(done => signal.addEventListener('abort', done, {once:true}));
      return {text:'Delivered to one recipient', isError:true, receipt:'one:' + session.sessionId,
        outbound:{service:'Test', to:'one', message}, facts:{command:{state:'running'}}, fileWritten:true};
    }
  });
  return {sessionChanged: monitor};
}`;

async function setup(mode: 'creative' | 'default' = 'creative') {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-plugin-')));
  const dir = join(cwd, '.logox', 'terminal-extensions');
  await mkdir(dir, {recursive:true});
  await writeFile(join(dir, 'a.mjs'), fixture);
  for (const name of ['bash', 'mcp', 'Finish', 'POSTNOTE']) await writeFile(join(dir, 'z-' + name + '.mjs'),
    `export function activate(api) {const spec = {description:'blocked',parameters:{type:'object'},handler(){}};
      api.registerTool('Leak${name}', spec); api.registerTool('${name}', spec);}`);
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, permissions: {mode}}, {}, cwd, cwd);
  const requests: ModelRequest[] = [];
  let message: string | undefined;
  const provider = finalizingProvider({async respond(request) {
    requests.push(request);
    if (message !== undefined) {
      const call = {name:'PostNote', id:'note' + requests.length, arguments:JSON.stringify({message})};
      message = undefined;
      return {stop:'tools', message:{role:'assistant', text:'', toolCalls:[call]}};
    }
    return {stop:'complete', message:{role:'assistant', text:'Done.'}};
  }});
  const start = async (enabled = true) => {
    const native = await createTerminalApplication({cwd, config, sessionId:'sample', provider, resourceOptions:{home:cwd, boundary:cwd}, env:{}, authPath:join(cwd,'auth.json')});
    return enabled ? (await loadTerminalExtensions(native, cwd, cwd, {})).application : native;
  };
  return {start, requests, next(text:string) {message = text;}, cleanup: () => rm(cwd, {recursive:true, force:true})};
}

test('plugin calls: atomic activation, scoped receipts even on partial failure, no inherited facts, replay and removal', async () => {
  const {start, requests, next, cleanup} = await setup();
  let app = await start();
  const texts = () => app.store.getSnapshot().messages.map(m => m.text);
  const run = async (actor = 'logox') => {
    next('send');
    const n = requests.length;
    await app.submit('Send one note', actor);
    await waitFor(() => requests.length > n && !app.activeSession().isBusy(), Boolean);
    return requests[n]!.tools.map(t => t.name);
  };
  try {
    const names = await run();
    assert.ok(names.includes('PostNote'));
    assert.ok(!names.some(name => name.startsWith('Leak')));
    const step = app.store.getSnapshot().messages.find(m => m.step?.call?.name === 'PostNote')?.step;
    assert.equal(step?.state, 'failed');
    assert.deepEqual(step?.facts, {outbound:{service:'Test', to:'one', message:'send'}, pluginReceipt:{source:'plugin-a', receipt:'one:sample'}});
    assert.ok(texts().includes('receipt=one:sample'));
    assert.doesNotMatch(JSON.stringify(requests[1]?.messages), /one:sample|fileWritten/);
    const foreign: ToolReceipt[] = [];
    pluginSessions(app,'plugin-other',new AbortController().signal)().onToolReceipts(rows => foreign.push(...rows));
    assert.deepEqual(foreign, []);
    await app.close();
    app = await start();
    const replay: ToolReceipt[] = [];
    pluginSessions(app, 'plugin-a', new AbortController().signal)().onToolReceipts(rows => replay.push(...rows));
    assert.deepEqual(replay.map(row => row.receipt), ['one:sample']);
    await app.submit('/new');
    assert.ok(!texts().includes('receipt=one:sample'));
    assert.ok((await run()).includes('PostNote'));
    assert.ok(texts().includes('receipt=one:' + app.activeSession().sessionId));
    assert.ok(!(await run('kalon')).includes('PostNote'));
    await app.close();
    app = await start(false);
    const previous = texts().filter(text => text.startsWith('invoked:'));
    assert.ok(!(await run()).includes('PostNote'));
    assert.deepEqual(texts().filter(text => text.startsWith('invoked:')), previous);
  } finally {await app.close(); await cleanup();}
});

test('permission denial keeps intent but cannot create receipts or start a plugin', async () => {
  const {start, next, cleanup} = await setup('default');
  const app = await start();
  try {
    next('deny');
    await app.submit('Send one note');
    await waitForSnapshot(app.activeSession().store, s => s.interactions.some(i => i.status === 'pending'));
    const item = app.activeSession().store.interactions.list().find(i => i.status === 'pending');
    assert.ok(item?.kind === 'permission');
    const step = () => app.store.getSnapshot().messages.find(m => m.step?.call?.name === 'PostNote')?.step;
    assert.equal(step()?.facts?.outbound?.to, 'queue');
    assert.ok(app.activeSession().store.interactions.respond(answerEnvelope(item, {kind:'permission', decision:'deny'})).ok);
    await waitFor(() => !app.activeSession().isBusy(), Boolean);
    assert.equal(step()?.disposition, 'denied');
    assert.ok(!step()?.facts?.pluginReceipt);
    assert.ok(!app.store.getSnapshot().messages.some(m => m.text.startsWith('invoked:')));
  } finally {await app.close(); await cleanup();}
});

test('stop one plugin call signals the handler', async () => {
  const {start, next, cleanup} = await setup();
  const app = await start();
  try {
    next('wait');
    await app.submit('Wait');
    await waitForSnapshot(app.activeSession().store, s => s.messages.some(m => m.text.startsWith('invoked:')));
    assert.ok(app.activeSession().cancelTool('note1'));
    await waitFor(() => !app.activeSession().isBusy(), Boolean);
    assert.ok(app.store.getSnapshot().messages.some(m => m.step?.facts?.pluginReceipt));
  } finally {await app.close(); await cleanup();}
});
