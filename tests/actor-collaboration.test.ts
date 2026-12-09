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
    const enqueued: {owner: string; prompt: string}[] = [];
    const injected: {owner: string; message: string; mode?: string}[] = [];
    let cancelled = 0;
    const pending = new Map<string, () => void>();
    const bridge = new Collaboration({
      sessionId: 's', journal: f.journal, projectDir: f.directory,
      member: owner => ['logox', 'techne', 'kalon', 'aletheia'].includes(owner),
      members: () => ['logox', 'techne', 'kalon', 'aletheia'],
      getActiveTask: owner => owner === 'kalon' ? {activityId: 'kalon-active'} : undefined,
      injectMessage: (owner, message, _source, _summary, mode) => {injected.push({owner, message, ...(mode ? {mode} : {})}); return true;},
      enqueue: (owner, prompt) => {
        const activityId = 'task-' + owner;
        const done = new Promise<void>(resolve => pending.set(activityId, resolve));
        enqueued.push({owner, prompt});
        return {activityId, done, cancel: () => {cancelled++; pending.get(activityId)?.();}};
      },
    });

    // Active recipient: injected, no queued card.
    const active = await bridge.execute(call('SendMessage', {to: 'kalon', message: 'Blocked on the palette token', summary: 'Blocker'}), context());
    assert.equal(active.isError, false);
    assert.deepEqual(injected, [{owner: 'kalon', message: 'Blocked on the palette token', mode: 'queue'}]);
    assert.equal(enqueued.length, 0);

    // Idle recipient: one queued task with source attribution.
    const idle = await bridge.execute(call('SendMessage', {to: 'aletheia', message: 'Please verify the call chain', summary: 'Verify chain'}), context());
    assert.equal(idle.isError, false);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0]!.owner, 'aletheia');
    assert.match(enqueued[0]!.prompt, /\[Message from techne · Verify chain\]/);

    // Broadcast: every other member, does NOT write bulletin.md automatically.
    const broadcast = await bridge.execute(call('SendMessage', {to: 'all', message: 'Interface frozen', summary: 'Freeze'}), context());
    assert.equal(broadcast.isError, false);
    assert.deepEqual(enqueued.slice(1).map(item => item.owner).sort(), ['aletheia', 'logox']);
    assert.equal(existsSync(join(f.directory, '.logox', 'bulletin.md')), false, 'SendMessage broadcast must not pollute bulletin.md');

    // Cancelling the sender activity releases pending queued deliveries.
    await bridge.settle('sender', 'cancelled');
    assert.ok(cancelled > 0);
  } finally {await rm(f.directory, {recursive: true, force: true});}
});

test('SendMessage routes off-stage peer messages to Director Logox coordination without arbitrary dispatch', async () => {
  const f = await fixture();
  try {
    const coordinated: {callId: string; message: string; summary?: string | undefined}[] = [];
    const enqueued: string[] = [];
    const bridge = new Collaboration({
      sessionId: 's', journal: f.journal, projectDir: f.directory,
      member: owner => ['logox', 'techne', 'kalon'].includes(owner),
      getActiveTask: () => undefined,
      hasOnStageActivity: () => false, // techne tries to message kalon, but kalon is off-stage!
      coordinate: async (callId, message, summary) => {coordinated.push({callId, message, summary});},
      enqueue: (owner) => {enqueued.push(owner); return {activityId: 'x', done: Promise.resolve(), cancel: () => {}};},
    });

    const result = await bridge.execute(call('SendMessage', {to: 'kalon', message: 'Hey Kalon, start working on art', summary: 'Start art'}), context({ownerId: 'techne'}));
    assert.equal(result.isError, false);
    assert.equal(enqueued.length, 0, 'Off-stage peer must NOT be enqueued by a peer');
    assert.equal(coordinated.length, 1, 'Message must be routed to Director Logox for coordination');
    assert.match(result.text, /routed to Director Logox/);
  } finally {await rm(f.directory, {recursive: true, force: true});}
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
      sessionId: 's', journal: f.journal,
      member: owner => ['techne', 'kalon'].includes(owner),
      enqueue: () => ({activityId: 'x', done: Promise.resolve(), cancel: () => {}}),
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

test('an inform to an idle teammate waits in its inbox; wake, ask and off-stage routing follow the message type', async () => {
  const f = await fixture();
  try {
    const enqueued: string[] = [], posted: {to: string; text: string}[] = [], coordinated: string[] = [];
    let onStage = true;
    const bridge = new Collaboration({
      sessionId: 's', journal: f.journal,
      member: owner => ['logox', 'techne', 'kalon'].includes(owner),
      members: () => ['logox', 'techne', 'kalon'],
      hasOnStageActivity: () => onStage,
      post: async (to, text) => {posted.push({to, text});},
      coordinate: async (_id, message) => {coordinated.push(message);},
      enqueue: owner => {enqueued.push(owner); return {activityId: 'woken', done: Promise.resolve(), cancel: () => {}};},
    });
    const send = (args: object, owner = 'techne') => bridge.execute(call('SendMessage', args), context({ownerId: owner}));

    const idle = await send({to: 'kalon', message: 'browser free', summary: 'Browser'});
    assert.equal(idle.isError, false); assert.match(idle.text, /kalon is idle.*wake: true/);
    assert.deepEqual(posted.map(item => item.to), ['kalon']); assert.match(posted[0]!.text, /^\[Message from techne · Browser\]\nbrowser free$/);
    assert.equal(enqueued.length, 0, 'an inform never wakes an idle teammate');

    assert.equal((await send({to: 'kalon', message: 'act now', wake: true})).isError, false);
    assert.deepEqual(enqueued, ['kalon'], 'wake: true starts a turn');

    // The Director's informs are instructions and still start work.
    assert.equal((await send({to: 'kalon', message: 'do it'}, 'logox')).isError, false);
    assert.deepEqual(enqueued, ['kalon', 'kalon']);

    // Director-bound: inform waits, ask, reply and wake reach it through coordination.
    const fyi = await send({to: 'logox', message: 'fyi'});
    assert.match(fyi.text, /Director's inbox without waking it/); assert.equal(posted.at(-1)!.to, 'logox');
    for (const args of [{type: 'ask'}, {type: 'reply'}, {wake: true}]) await send({to: 'logox', message: 'decide', ...args});
    assert.equal(coordinated.length, 3);

    // A teammate with no task in this work: an inform waits in its inbox; one that needs action goes to the Director.
    onStage = false;
    const offStage = await send({to: 'kalon', message: 'later'});
    assert.match(offStage.text, /no task in this work.*ask the Director/); assert.equal(posted.at(-1)!.to, 'kalon');
    await send({to: 'kalon', message: 'now', wake: true});
    assert.equal(coordinated.length, 4); assert.equal(enqueued.length, 2, 'peers never dispatch an off-stage teammate');

    // Broadcast: idle members are stored, never woken.
    onStage = true; posted.length = 0;
    const broadcast = await send({to: 'all', message: 'interface frozen'});
    assert.deepEqual(posted.map(item => item.to).sort(), ['kalon', 'logox']); assert.match(broadcast.text, /Stored for idle/);
    assert.equal(enqueued.length, 2);
  } finally {await rm(f.directory, {recursive: true, force: true});}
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
