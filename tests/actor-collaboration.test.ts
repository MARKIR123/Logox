import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Ensemble, type ActorContext} from '../src/actors/ensemble.js';
import {Collaboration} from '../src/actors/collaboration.js';
import {Journal} from '../src/store/journal.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {appendProjectBulletin} from '../src/actors/bulletin.js';

async function fixture() {const directory = await mkdtemp(join(tmpdir(), 'logox-collaboration-')); return {directory, journal: new Journal(directory)};}
const call = (name: string, args: unknown) => ({id: 'tool-' + name, name, arguments: JSON.stringify(args)});
const context = (overrides: Partial<ActorContext> = {}): ActorContext => ({
  sessionId: 's', activityId: 'sender', ownerId: 'techne', history: [], signal: new AbortController().signal,
  report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'test'};},
  async permission() {return true;}, ...overrides,
});

test('SendMessage delivers active and idle messages and acknowledges broadcasts without polluting bulletin', async () => {
  const f = await fixture();
  try {
    const posted: {owner: string; prompt: string}[] = [];
    const injected: {owner: string; message: string; mode?: string}[] = [];
    const members = () => ['logox', 'techne', 'kalon', 'aletheia'];
    const bridge = new Collaboration({
      sessionId: 's', members, member: owner => members().includes(owner),
      getActiveTask: owner => owner === 'kalon' ? {activityId: 'kalon-active'} : undefined,
      injectMessage: (owner, message, _source, _summary, mode) => {injected.push({owner, message, ...(mode ? {mode} : {})}); return true;},
      post: async (owner, prompt) => {posted.push({owner, prompt});},
    });

    // Active recipient: injected, no queued card.
    const active = await bridge.execute(call('SendMessage', {to: 'kalon', message: 'Blocked on the palette token', summary: 'Blocker'}), context());
    assert.equal(active.isError, false);
    assert.deepEqual(injected, [{owner: 'kalon', message: 'Blocked on the palette token', mode: 'queue'}]);
    assert.equal(posted.length, 0);

    const idle = await bridge.execute(call('SendMessage', {to: 'aletheia', message: 'Please verify the call chain', summary: 'Verify chain'}), context());
    assert.equal(idle.isError, false);
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.owner, 'aletheia');
    assert.match(posted[0]!.prompt, /\[Message from techne · Verify chain\]/);

    // Broadcast: every other member, does NOT write bulletin.md automatically.
    const broadcast = await bridge.execute(call('SendMessage', {to: 'all', message: 'Interface frozen', summary: 'Freeze'}), context());
    assert.equal(broadcast.isError, false);
    assert.deepEqual(posted.slice(1).map(item => item.owner).sort(), ['aletheia', 'logox']);
    assert.equal(existsSync(join(f.directory, '.logox', 'bulletin.md')), false, 'SendMessage broadcast must not pollute bulletin.md');
    assert.equal(injected.at(-1)?.message, 'Interface frozen');
  } finally {await rm(f.directory, {recursive: true, force: true});}
});

test('an unavailable read-only consultation cannot fall back to an active task or the Director', async () => {
  const bridge = new Collaboration({sessionId: 's', member: () => true, members: () => ['kalon'],
    getActiveTask: () => ({activityId: 'busy'}), injectMessage() {assert.fail();},
    async coordinate() {assert.fail();}, async post() {assert.fail();}});
  const result = await bridge.execute(call('SendMessage', {to: 'kalon', type: 'ask', message: 'How about copper?'}), context());
  assert.equal(result.isError, true);
  assert.match(result.text, /consultation unavailable/);
});

for (const initialized of [false, true]) test(`concurrent bulletin appends preserve every entry on ${initialized ? 'an existing' : 'a new'} board`, async () => {
  const f = await fixture();
  try {
    if (initialized) await appendProjectBulletin(f.directory, 'logox', 'Existing finding', 'Existing content must survive.');
    const markers = Array.from({length: 16}, (_, index) => `unique-finding-${index}-end`);
    await Promise.all(markers.map((marker, index) => appendProjectBulletin(f.directory, 'actor-' + index, 'Finding', marker)));
    const text = await readFile(join(f.directory, '.logox', 'bulletin.md'), 'utf8');
    for (const marker of markers) assert.equal(text.split(marker).length - 1, 1, 'Each completed append must persist exactly once: ' + marker);
    if (initialized) assert.match(text, /Existing content must survive\./);
  } finally {await rm(f.directory, {recursive: true, force: true});}
});

test('SendMessage 拒绝跨会话身份、未知目标、非成员与超长消息', async () => {
  const f = await fixture();
  try {
    const bridge = new Collaboration({
      sessionId: 's', members: () => ['techne', 'kalon'],
      member: owner => ['techne', 'kalon'].includes(owner), async post() {assert.fail();},
    });
    assert.equal((await bridge.execute(call('SendMessage', {to: 'kalon', message: 'hi'}), context({sessionId: 'other'}))).isError, true);
    assert.equal((await bridge.execute(call('SendMessage', {to: 'unknown', message: 'hi'}), context())).isError, true);
    assert.equal((await bridge.execute(call('SendMessage', {to: 'kalon', message: 'hi'}), context({ownerId: 'outsider'}))).isError, true);
    assert.equal((await bridge.execute(call('SendMessage', {to: 'kalon', message: 'x'.repeat(4001)}), context())).isError, true);
  } finally {await rm(f.directory, {recursive: true, force: true});}
});

test('收尾复用保存摘要，开轮折叠失败不影响任务完成，直接对话仅回传锚点', async () => {
  const f = await fixture();
  try {
    const store = new RuntimeStore(); let summary: unknown, handed = 0, anchored = 0;
    const ensemble = new Ensemble('s', store, f.journal, async (_prompt, context) => context.say('【轮次摘要】\n标题：修改完成\n报告：测试通过'), {
      roundStart: async () => {throw new Error('折叠失败');},
      handoff: async result => {handed++; summary = result.summary;},
      directAnchor: async result => {anchored++; assert.equal('summary' in result, false);},
    });
    const task = ensemble.dispatch('techne', '修改'); await task.done;
    const activity = store.activities.get('s', task.activityId)!;
    assert.equal(activity.status, 'completed'); assert.deepEqual(activity.summary, summary);
    const entries = await f.journal.load('s', 'techne');
    assert.deepEqual((await f.journal.rounds('s', 'techne', entries))[0]!.summary, summary);
    await ensemble.dispatch('techne', '私聊', 'direct').done;
    assert.equal(handed, 1); assert.equal(anchored, 1);
    await ensemble.close();
  } finally {await rm(f.directory, {recursive: true, force: true});}
});

test('notices are passive regardless of rank; only genuine coordination and expected replies wake Logox', async () => {
  const posted: string[] = [], coordinated: string[] = [];
  let expected = false;
  const bridge = new Collaboration({sessionId: 's', member: () => true, members: () => ['logox', 'techne', 'kalon'],
    post: async (_to, text) => {posted.push(text);},
    expectsReply: (from, to) => expected && from === 'techne' && to === 'logox',
    coordinate: async (_id, message) => {coordinated.push(message);},
    consult: async () => ({answer: 'read-only', model: 'test'}),
  });
  const send = (args: object, ownerId = 'techne') => bridge.execute(call('SendMessage', {message: 'note', ...args}), context({ownerId}));
  for (const owner of ['techne', 'logox']) {
    const result = await send({to: 'kalon'}, owner);
    assert.match(result.text, /idle.*no work started/);
    assert.equal(posted.at(-1), '[Message from ' + owner + ']\nnote');
    assert.ok((await send({to: 'kalon', wake: true}, owner)).isError);
  }
  assert.equal((await send({to: 'logox', type: 'ask'})).facts?.consultation?.answer, 'read-only');
  await send({to: 'logox'});
  await send({to: 'logox', type: 'reply'});
  assert.equal(posted.at(-1), '[Reply from techne]\nnote');
  assert.equal(coordinated.length, 0);
  await send({to: 'logox', type: 'ask', about: 'work'});
  expected = true;
  await send({to: 'logox', type: 'reply'});
  assert.match(coordinated[0]!, /Question for you/);
  assert.equal(coordinated[1], '[Reply from techne]\nnote');
});

test('只有 Director 派发与人类任务开始才触发 roundStart，协作与唤醒活动不触发', async () => {
  const f = await fixture();
  try {
    const store = new RuntimeStore(), ends: Array<string | undefined> = [];
    const ensemble = new Ensemble('s', store, f.journal, async (_prompt, context) => context.say('【轮次摘要】\n标题：完成\n报告：好'), {
      roundStart: async context => {ends.push(context.inputKind);},
    });
    await ensemble.dispatch('techne', '问题', 'kalon', {inputKind: 'collaboration'}).done;
    await ensemble.dispatch('techne', '唤醒', 'kalon', {inputKind: 'actor'}).done;
    assert.deepEqual(ends, []);
    await ensemble.dispatch('techne', '任务', 'logox', {inputKind: 'director'}).done;
    await ensemble.dispatch('techne', '私聊', 'direct').done;
    assert.deepEqual(ends, ['director', 'human']);
    await ensemble.close();
  } finally {await rm(f.directory, {recursive: true, force: true});}
});
