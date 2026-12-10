import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer, type Server} from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApplication} from '../src/application.js';
import {loadConfig} from '../src/config/config.js';
import {createApprovalModel} from '../src/permissions/approval-model.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {PermissionGuard} from '../src/permissions/guard.js';
import {APPROVAL_MODEL_KEY, ToolModelStorage} from '../src/tools/tool-models.js';
import type {Provider} from '../src/runtime/messages.js';
import {waitForSnapshot} from './runtime-fixture.js';

const REVIEWER = 'You are an independent tool permission reviewer';
const verdict = JSON.stringify({decision: 'allow', reason: 'matches the request'});
const shell = {id: 'tool', name: 'shell', arguments: JSON.stringify({command: 'node -e "console.log(process.argv[1])" ready'})};
const session: Provider = {respond: async () => ({stop: 'complete', message: {role: 'assistant', text: ''}})};

test('the approval binding round-trips through tool-models.json and clears', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-approval-store-'));
  try {
    const path = join(dir, 'tool-models.json'), storage = new ToolModelStorage(path);
    assert.equal(storage.get(APPROVAL_MODEL_KEY), undefined);
    await storage.save(APPROVAL_MODEL_KEY, {provider: 'local', model: 'small'});
    assert.deepEqual(new ToolModelStorage(path).get('approval'), {provider: 'local', model: 'small'});
    await storage.save(APPROVAL_MODEL_KEY, undefined);
    assert.equal(new ToolModelStorage(path).get('approval'), undefined);
  } finally {await rm(dir, {recursive: true, force: true});}
});

function fixture(binding: {provider: string; model: string} | undefined, usable: boolean) {
  const notices: string[] = [], built: string[] = [];
  const approval = createApprovalModel({binding: () => binding, session: () => ({provider: session, model: 'session'}),
    providerKnown: () => usable, modelKnown: () => true, build: (provider, model) => {built.push(provider + '/' + model); return {respond: async () => ({stop: 'complete', message: {role: 'assistant', text: ''}})};},
    notify: text => notices.push(text)});
  return {approval, notices, built};
}

test('the reviewer uses the session model when unbound and the bound model when set', () => {
  const unbound = fixture(undefined, true);
  assert.equal(unbound.approval.review().provider, session); assert.equal(unbound.approval.label(), 'session model');
  const bound = fixture({provider: 'local', model: 'small'}, true), review = bound.approval.review();
  assert.notEqual(review.provider, session); assert.equal(review.model, JSON.stringify(['local', 'small']));
  assert.deepEqual(bound.built, ['local/small']); assert.equal(bound.approval.label(), 'local/small'); assert.deepEqual(bound.notices, []);
});

test('an unusable binding falls back to the session model with one notice per session', () => {
  const f = fixture({provider: 'gone', model: 'small'}, false);
  for (let index = 0; index < 3; index++) assert.equal(f.approval.review().provider, session);
  assert.deepEqual(f.notices, ['[Approval] gone/small unavailable; using the session model.']);
  assert.deepEqual(f.built, []); assert.equal(f.approval.label(), 'session model');
});

test('/permissions shows which model approves', () => {
  const engine = new PermissionEngine(tmpdir(), 'auto');
  const text = (label: (() => string) | undefined) => new PermissionGuard(engine, {...(label ? {approvalModel: label} : {})}).lines().join('\n');
  assert.match(text(undefined), /Approval model.*session model/);
  assert.match(text(() => 'local/small'), /Approval model.*local\/small/);
});

async function run(binding: {provider: string; model: string} | undefined, server: {port: number}) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-approval-app-'));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {name: 'local', model: 'session-model'},
    providers: {local: {base_url: 'http://127.0.0.1:1/v1'}, bound: {base_url: 'http://127.0.0.1:' + server.port + '/v1'}},
    models: {'local/session-model': {context_window: 131072}, 'bound/small': {context_window: 131072}}}, {}, cwd, cwd);
  config.permissions.mode = 'auto';
  let sessionReviews = 0, taskCalls = 0;
  const provider: Provider = {respond: async request => {
    if (request.system.startsWith(REVIEWER)) {sessionReviews++; return {stop: 'complete', message: {role: 'assistant', text: verdict}, usage: {input: 20, output: 5}};}
    if (request.tools.length && taskCalls++ === 0) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [shell]}};
    return {stop: 'complete', message: {role: 'assistant', text: 'done'}, usage: {input: 10, output: 2}};
  }};
  const app = await createApplication({cwd, sessionId: 'approval', config, provider, resourceOptions: {home: cwd, boundary: cwd}, statusbarPath: join(cwd, 'statusbar.json'), env: {}});
  if (binding) await app.tools.modelStorage.save(APPROVAL_MODEL_KEY, binding);
  return {app, cwd, reviews: () => sessionReviews,
    async work() {await app.submit('run the check'); await waitForSnapshot(app.store, snapshot => snapshot.activities.some(activity => activity.status === 'completed'), 12000);},
    records: () => app.contexts.meter({sessionId: 'approval', ownerId: 'logox'}).usageRecords().filter(record => record.category === 'approval'),
    notices: () => app.store.getSnapshot().messages.filter(message => message.text.startsWith('[Approval]')).map(message => message.text),
    async close() {await app.close(); await rm(cwd, {recursive: true, force: true});}};
}

async function mockModel() {
  let requests = 0;
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests++;
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.end('data: ' + JSON.stringify({choices: [{index: 0, delta: {content: verdict}, finish_reason: 'stop'}]}) + '\n\n' +
        'data: ' + JSON.stringify({choices: [], usage: {prompt_tokens: 30, completion_tokens: 4}}) + '\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {port: (server.address() as {port: number}).port, requests: () => requests, close: () => new Promise<void>(resolve => server.close(() => resolve()))};
}

test('application: a bound approval model reviews and is charged under approval; unbound uses the session model', async () => {
  const model = await mockModel();
  const bound = await run({provider: 'bound', model: 'small'}, model);
  try {
    await bound.work();
    assert.equal(bound.reviews(), 0); assert.equal(model.requests(), 1);
    const records = bound.records();
    assert.equal(records.length, 1); assert.ok(records[0]!.model.includes('small') && records[0]!.model.includes('bound'), records[0]!.model);
    assert.deepEqual(bound.notices(), []);
  } finally {await bound.close();}
  const plain = await run(undefined, model);
  try {
    await plain.work();
    assert.equal(plain.reviews(), 1); assert.equal(model.requests(), 1);
    assert.ok(plain.records()[0]!.model.includes('session-model'));
  } finally {await plain.close(); await model.close();}
});

test('application: an unusable binding falls back to the session model with one notice', async () => {
  const model = await mockModel();
  const f = await run({provider: 'ghost', model: 'small'}, model);
  try {
    await f.work();
    assert.equal(f.reviews(), 1); assert.equal(model.requests(), 0);
    assert.deepEqual(f.notices(), ['[Approval] ghost/small unavailable; using the session model.']);
    assert.ok(f.records()[0]!.model.includes('session-model'));
  } finally {await f.close(); await model.close();}
});
