import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTestApplication} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {deliverySchema, type Delivery, type DeliveryInput} from '../src/runtime/delivery.js';
import {mailboxItems, reportBlocks} from '../src/runtime/mailbox.js';
import {formatReportEnvelope} from '../src/runtime/envelope.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import type {ModelRequest, Provider} from '../src/runtime/messages.js';

const LIST = (id: string) => ['- item one of ' + id, '- item two', '- item three', '- item four', '- item five', '- item six'].join('\n');
const reportInput = (id: string, over: Partial<DeliveryInput> = {}): DeliveryInput => ({id, ownerId: 'logox', source: 'techne', rootActivityId: 'root', kind: 'report', inputKind: 'actor',
  hold: 'root', title: 'Fix the parser', planNode: 'n1', text: `Actor techne activity a-${id} (completed)\nTitle: Fix the parser\nReport:\n${LIST(id)}\n\n[Runtime record of this activity: recorded by the runtime, not written by techne]\nChanged: none`, ...over});
const note = (id: string, ownerId: string, from = 'kalon', summary = 'FYI'): DeliveryInput => ({id, ownerId, source: from, rootActivityId: 'root', kind: 'collaboration', inputKind: 'collaboration',
  passive: true, text: `[Message from ${from} · ${summary}]\nthe note ${id}`});
const stored = (id: string, input: DeliveryInput, time: number): Delivery => deliverySchema.parse({...input, id, sessionId: 's', time, status: 'pending'});

test('the mailbox shows held reports and passive informs of one owner, oldest first, one row per report even on the same plan node', () => {
  const items = mailboxItems([
    stored('r1', reportInput('r1'), 10), stored('n1', note('n1', 'logox'), 20), stored('r2', reportInput('r2'), 30),
    stored('other', reportInput('other', {planNode: 'n2', title: 'Other task'}), 40), stored('c1', note('c1', 'techne'), 50),
    {...stored('done', reportInput('done'), 5), status: 'delivered' as const},
  ], 'logox');
  assert.deepEqual(items.map(item => [item.kind, item.from, item.title, item.entries.length]), [
    ['report', 'techne', 'Fix the parser', 1], ['message', 'kalon', 'FYI', 1], ['report', 'techne', 'Fix the parser', 1], ['report', 'techne', 'Other task', 1]]);
  assert.deepEqual(items.filter(item => item.kind === 'report').map(item => item.id), ['r1', 'r2', 'other'], 'each report stands alone, in time order');
  assert.ok(!items[0]!.entries[0]!.body.includes('Runtime record'), 'the runtime record is not part of the body');
  assert.deepEqual(mailboxItems([stored('c1', note('c1', 'techne'), 50)], 'techne').map(item => item.entries[0]!.body), ['the note c1']);
  assert.equal(mailboxItems([stored('r1', reportInput('r1'), 1)], 'techne').length, 0, 'only the owner sees it');
});

test('report blocks: one per report, titled by its own task, never merged or counted', () => {
  const blocks = reportBlocks([stored('r3', reportInput('r3', {title: 'Rework the parser'}), 25), stored('r2', reportInput('r2'), 20)]);
  assert.deepEqual(blocks.map(block => [block.id, block.title]), [['r2', 'Fix the parser'], ['r3', 'Rework the parser']], 'same node, two blocks, time order');
  assert.ok(blocks.every(block => !block.body.includes('---') && !block.body.includes('Runtime record')), 'one body each, no runtime record');
  assert.match(formatReportEnvelope({from: 'techne', title: 'Fix', body: 'b'}), /^\[Report from techne · Fix\]\nb$/);
});

const respond = (requests: ModelRequest[]): Provider['respond'] => async request => {requests.push(request); return {stop: 'complete' as const, message: {role: 'assistant' as const, text: 'Completed the requested work.'}};};
async function fixture(requests: ModelRequest[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-test-mailbox-'));
  const open = async () => {
    const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, kernel: {max_retries: 0}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
    return createTestApplication({cwd, config, sessionId: 's', provider: {respond: respond(requests)}, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  };
  return {cwd, open, async close(...apps: Awaited<ReturnType<typeof open>>[]) {for (const app of apps) await app.close(); await rm(cwd, {recursive: true, force: true});}};
}
type App = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['open']>>;
async function idle(app: App) {
  const end = Date.now() + 8000;
  while (app.ensemble.isBusy()) {if (Date.now() > end) throw new Error('did not settle'); await new Promise(resolve => setTimeout(resolve, 5));}
}
const blocks = (app: App) => app.store.getSnapshot().messages.filter(message => message.text.startsWith('[Report from ')).map(message => message.text);
const directorText = (app: App, open = false) => {
  const folds: Record<string, boolean> = {};
  if (open) for (const message of app.store.getSnapshot().messages) folds[message.id + '-more'] = true;
  return buildStageRows(app.store.getSnapshot(), 's', 'logox', 100, folds, null).map(row => row.text).join('\n');
};

test('Send now on an idle Director wakes it with the released report; the report is a folded block in the timeline and after a restore', {timeout: 20000}, async () => {
  const requests: ModelRequest[] = [], f = await fixture(requests), app = await f.open();
  try {
    await app.ensemble.deliveries.enqueue(reportInput('r1')); await app.ensemble.deliveries.enqueue(reportInput('r2'));
    await app.ensemble.deliveries.enqueue(note('n1', 'logox'));
    const items = app.mailbox.items('logox');
    assert.deepEqual(items.map(item => item.kind + ':' + item.entries.length), ['report:1', 'report:1', 'message:1'], 'one row per report');
    await app.mailbox.send('logox', items.filter(item => item.kind === 'report').map(item => item.id));
    await idle(app);
    assert.ok(requests.some(request => request.messages.some(message => message.text.includes('item one of r1') && message.text.includes('item one of r2'))), 'the Director read both reports');
    assert.equal(app.mailbox.items('logox').length, 0, 'the wake-up also reads the inform waiting in the same inbox');
    const live = blocks(app);
    assert.equal(live.length, 2, 'one block per report, never merged');
    assert.ok(live.every(block => /^\[Report from techne · Fix the parser\]/.test(block) && !block.includes('---')), 'each titled by its own task, no count');
    const text = directorText(app);
    assert.match(text, /Techne · report · Fix the parser/); assert.doesNotMatch(text, /· \+\d/);
    assert.match(text, /^- item one of r1 …$/m, 'folded: one faint lead-in row');
    assert.doesNotMatch(text, /item three/, 'and no more of the body');
    assert.doesNotMatch(text, /more lines/);
    assert.match(directorText(app, true), /item three/, 'the body shows once the block is open');
    await app.close();
    const again = await f.open();
    try {
      assert.deepEqual(blocks(again), live, 'the restored session draws the same block');
      assert.match(directorText(again), /Techne · report · Fix the parser/);
      assert.equal(again.mailbox.items('logox').length, 0);
    } finally {await again.close();}
  } finally {await rm(f.cwd, {recursive: true, force: true});}
});

test('a rework report released after the original is its own block titled by its own task', {timeout: 20000}, async () => {
  const requests: ModelRequest[] = [], f = await fixture(requests), app = await f.open();
  try {
    await app.ensemble.deliveries.enqueue(reportInput('r1'));
    await app.mailbox.send('logox'); await idle(app);
    await app.ensemble.deliveries.enqueue(reportInput('r2', {title: 'Rework the parser'}));
    await app.mailbox.send('logox'); await idle(app);
    const texts = blocks(app);
    assert.equal(texts.length, 2);
    assert.match(texts[0]!, /^\[Report from techne · Fix the parser\]/);
    assert.match(texts[1]!, /^\[Report from techne · Rework the parser\]/);
  } finally {await f.close(app);}
});

test('Send now on an idle companion starts it with the released inform', {timeout: 20000}, async () => {
  const requests: ModelRequest[] = [], f = await fixture(requests), app = await f.open();
  try {
    await app.ensemble.deliveries.enqueue(note('n1', 'techne', 'logox', 'heads up'));
    assert.deepEqual(app.mailbox.items('techne').map(item => item.title), ['heads up']);
    await app.mailbox.send('techne'); await idle(app);
    assert.ok(requests.some(request => request.messages.some(message => message.text.includes('the note n1'))), 'techne read the inform');
    assert.equal(app.mailbox.items('techne').length, 0);
    assert.ok(app.store.activities.list().some(item => item.ownerId === 'techne'));
  } finally {await f.close(app);}
});

test('a human message to an idle owner carries its whole mailbox', {timeout: 20000}, async () => {
  const requests: ModelRequest[] = [], f = await fixture(requests), app = await f.open();
  try {
    await app.ensemble.deliveries.enqueue(reportInput('r1')); await app.ensemble.deliveries.enqueue(note('n1', 'logox')); await app.ensemble.deliveries.enqueue(note('t1', 'techne', 'logox'));
    await app.submit('what is the state?'); await idle(app);
    const seen = requests.flatMap(request => request.messages.map(message => message.text)).join('\n');
    assert.match(seen, /item one of r1/); assert.match(seen, /the note n1/);
    assert.equal(app.mailbox.items('logox').length, 0);
    assert.deepEqual(app.mailbox.items('techne').map(item => item.id), ['t1'], 'another actor\'s inbox is untouched');
    await app.submit('@techne hello techne'); await idle(app);
    assert.ok(requests.flatMap(request => request.messages.map(message => message.text)).join('\n').includes('the note t1'));
    assert.equal(app.mailbox.items('techne').length, 0);
  } finally {await f.close(app);}
});

for (const manual of [false, true]) test(`${manual ? 'Send now' : 'Automatic delivery'}: a running Director sees the report in its next scheduled request`, {timeout: 20000}, async () => {
  const requests: ModelRequest[] = [];
  let entered!: () => void; const firstRequest = new Promise<void>(resolve => {entered = resolve;});
  let release!: () => void; const gate = new Promise<void>(resolve => {release = resolve;});
  const cwd = await mkdtemp(join(tmpdir(), 'logox-test-mailbox-running-'));
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, kernel: {max_retries: 0}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
  const provider: Provider = {async respond(request) {
    requests.push(request);
    if (requests.length === 1) {entered(); await gate; return {stop: 'tools' as const, message: {role: 'assistant' as const, text: '', toolCalls: [{id: 'label', name: 'Glob', arguments: '{"pattern":"*.logox-none"}'}]}};}
    return {stop: 'complete' as const, message: {role: 'assistant' as const, text: 'Completed the requested work.'}};
  }};
  const app = await createTestApplication({cwd, config, sessionId: 's', provider, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  try {
    await app.submit('original goal'); await firstRequest;
    await app.ensemble.deliveries.enqueue(reportInput('r1'));
    assert.equal(app.ensemble.deliveries.held('logox').length, 1);
    if (manual) {
      await app.mailbox.send('logox');
      assert.equal(app.ensemble.deliveries.held('logox').length, 0, 'the hold was cleared by the queue release');
    }
    assert.equal(app.store.activities.list().filter(item => item.ownerId === 'logox').length, 1, 'no second Director activity');
    release(); await idle(app);
    assert.equal(requests[1]?.messages.filter(message => message.text.includes('item one of r1')).length, 1);
    assert.equal(app.mailbox.items('logox').length, 0);
    assert.equal(app.store.activities.list().filter(item => item.ownerId === 'logox').length, 1);
    assert.equal(blocks(app).length, 1);
  } finally {release(); await app.close(); await rm(cwd, {recursive: true, force: true});}
});
