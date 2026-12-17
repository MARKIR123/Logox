import assert from 'node:assert/strict';
import test from 'node:test';
import type {ActorContext} from '../src/actors/ensemble.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {delegationFixture} from './delegation-fixture.js';
import {createTestApplication} from './runtime-fixture.js';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../src/config/config.js';
import {waitFor} from './wait-for.js';

test('an application without a terminal does not offer Reload to the Director', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-no-reload-')));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  let names: string[] = [];
  const app = await createTestApplication({cwd, config, sessionId: 'test', resourceOptions: {home: cwd, boundary: cwd},
    env: {}, authPath: join(cwd, 'auth.json'), provider: {async respond(req) {
      names = req.tools.map(tool => tool.name);
      return {stop: 'complete', message: {role: 'assistant', text: 'Done'}};
    }}});
  try {
    await app.submit('Check my tools');
    await waitFor(app.activeSession().isBusy, busy => !busy);
    assert.ok(names.includes('Plan') && !names.includes('Reload'));
  } finally {await app.close();}
});

const call = {id: 'request', name: 'Reload', arguments: '{}'};
const context: ActorContext = {sessionId: 's', ownerId: 'logox', activityId: 'root', history: [], signal: new AbortController().signal,
  say() {}, report() {}, record: async () => {}, permission: async () => false, ask: async () => ({status: 'cancelled', reason: 'test'})};

test('Reload accepts only a direct authorized Director request, with no arguments', async () => {
  const toolRegistry = new ToolRegistry(process.cwd());
  const requests: string[] = [], checks: string[] = [];
  let allow = false;
  const f = await delegationFixture(async () => {}, {toolRegistry,
    authorize: async tool => {checks.push(tool.name); return allow;},
    requestReload(id: string) {requests.push(id); return 'Scheduled, not restarted.';}});
  try {
    const {services} = f;
    assert.ok(services.tools('logox').some(tool => tool.name === 'Reload'));
    assert.equal(toolRegistry.getMetadata('Reload')?.loading, 'eager');
    assert.equal(toolRegistry.getTerminalVisibility('Reload'), 'silent');
    assert.ok(!services.tools('techne').some(tool => tool.name === 'Reload'));
    toolRegistry.register({name: 'Reload', category: 'coordination', roles: 'all', terminalVisibility: 'card'});
    assert.ok(!toolRegistry.getToolsForActor('techne').some(tool => tool.name === 'Reload'));
    const via = {label: 'worker', workerId: 'T1', grant: {writes: [], exclusive: []}};
    for (const source of [{ownerId: 'techne'}, {inScript: true}, {via}, {via: {...via, fork: true}}]) {
      assert.ok((await services.execute(call, {...context, ...source})).isError);
    }
    assert.ok((await services.execute({...call, arguments: '{"force":true}'}, context)).isError);
    assert.deepEqual(checks, []);
    assert.equal((await services.execute({...call, name: 'reload'}, context)).disposition, 'denied');
    assert.deepEqual(checks, ['Reload']);
    assert.deepEqual(requests, []);
    allow = true;
    assert.deepEqual(await services.execute(call, context), {text: 'Scheduled, not restarted.', isError: false});
    assert.deepEqual(requests, ['root']);
  } finally {await f.close();}
});

test('Reload reports an inactive host as a failed tool call', async () => {
  const f = await delegationFixture(async () => {}, {requestReload() {throw new Error('Inactive session.');}});
  try {
    const result = await f.services.execute(call, context);
    assert.ok(result.isError);
    assert.match(result.text, /Inactive session/);
  } finally {await f.close();}
});

test('Reload refuses a host without an interactive reload callback before asking for permission', async () => {
  const f = await delegationFixture(async () => {}, {authorize: async () => assert.fail('unexpected approval')});
  try {
    const result = await f.services.execute(call, context);
    assert.ok(result.isError);
    assert.match(result.text, /interactive terminal/);
  } finally {await f.close();}
});
