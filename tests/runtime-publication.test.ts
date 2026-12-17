import assert from 'node:assert/strict';
import test from 'node:test';
import type {RuntimeSnapshot} from '../src/runtime/contracts.js';
import {Steps} from '../src/runtime/steps.js';
import {appendedMessageIndices, RuntimeStore, STREAM_COALESCE_MS} from '../src/runtime/store.js';

const work = {sessionId: 's', ownerId: 'logox', activityId: 'work'} as const;
const activity = {...work, kind: 'director', title: 'Inspect', status: 'running', detail: '', stage: 'Running'} as const;
const draft = {sessionId: 's', ownerId: 'logox', windowId: 'logox', text: 'Later'};

test('stream deltas apply only to the exact source list and never hide replacements or reordering', () => {
  const store = new RuntimeStore();
  const ids = ['a', 'b', 'c'].map(text => store.message('s', 'logox', 'assistant', text));
  const first = store.getSnapshot().messages;
  store.appendMessage(ids[2]!, '+');
  store.appendMessage(ids[0]!, '.');
  store.appendMessage(ids[2]!, '!');
  const second = store.getSnapshot().messages;
  const changed = appendedMessageIndices(first, second);
  assert.deepEqual(changed, [2, 0]);
  assert.ok(Object.isFrozen(changed));
  assert.equal(appendedMessageIndices([...first], second), undefined);
  store.appendMessage(ids[1]!, '*');
  const third = store.getSnapshot().messages;
  assert.deepEqual(appendedMessageIndices(second, third), [1]);
  assert.equal(appendedMessageIndices(first, third), undefined);
  store.appendMessage(ids[1]!, '-');
  store.updateMessage(ids[2]!, {text: 'Replacement'});
  const fourth = store.getSnapshot().messages;
  assert.equal(appendedMessageIndices(third, fourth), undefined);
  store.appendMessage(ids[0]!, 'a');
  store.system({...work, id: 'earlier', time: 0, text: 'Earlier', presentation: 'timeline'});
  assert.equal(appendedMessageIndices(fourth, store.getSnapshot().messages), undefined);
});

function observe(store: RuntimeStore) {
  const seen: RuntimeSnapshot[] = [];
  store.subscribe(() => seen.push(store.getSnapshot()));
  return seen;
}

test('step writers see pending changes inside a batch while readers see only the last publication', () => {
  const store = new RuntimeStore();
  store.activities.create(activity);
  let now = 10;
  const steps = new Steps(store, work, () => now);
  const id = steps.tool({id: 'read', name: 'Read', arguments: '{}'});
  const initial = store.getSnapshot(), seen = observe(store);
  store.batch(() => {
    steps.start(id);
    now = 20;
    const resume = steps.wait(id, 'Approval');
    assert.equal(steps.get(id).state, 'waiting');
    assert.equal(steps.get(id).elapsedMs, 10);
    now = 120;
    resume();
    assert.equal(steps.get(id).state, 'running');
    now = 125;
    steps.finish(id, 'completed');
    assert.equal(store.getSnapshot(), initial);
  });
  assert.equal(seen.length, 1);
  assert.equal(steps.get(id).elapsedMs, 15);
  assert.equal(initial.messages[0]!.step?.state, 'queued');
});

test('activity settlement follows live step IDs across replay, replacements, sorting, compaction and ID reuse', () => {
  const store = new RuntimeStore();
  const queued = {title: 'Read', state: 'queued', elapsedMs: 0} as const;
  const origin = {activityId: 'work', step: queued};
  store.activities.create(activity);
  store.activities.create({...activity, sessionId: 'other'});
  const dropped = store.message('old', 'logox', 'notice', 'Dropped', origin);
  const peer = store.message('other', 'logox', 'notice', 'Peer', origin);
  const a = store.message('s', 'logox', 'notice', 'A', origin);
  const b = store.message('s', 'logox', 'notice', 'B', {activityId: 'work'});
  const c = store.message('s', 'logox', 'notice', 'C', origin);
  store.updateMessage(a, {step: {...queued, state: 'completed'}});
  store.updateMessage(b, {step: {...queued, state: 'waiting', waiting: 'Approval'}});
  store.updateMessage(c, {step: {...queued, state: 'cancelled'}});
  store.updateMessage(c, {step: queued});
  store.system({...work, id: 'earlier', text: 'Earlier', time: 0, presentation: 'timeline'});
  store.clearTimeline('old');
  const before = store.getSnapshot(), seen = observe(store);
  store.appendMessage(b, '+');
  store.activities.update('s', 'work', {status: 'failed'});
  assert.equal(seen.length, 1);
  const byId = new Map(seen[0]!.messages.map(m => [m.id, m]));
  assert.ok(!byId.has(dropped));
  assert.equal(byId.get(a), before.messages.find(m => m.id === a));
  assert.equal(byId.get(peer)?.step?.state, 'queued');
  assert.equal(byId.get(b)?.text, 'B+');
  assert.equal(byId.get(b)?.step?.state, 'failed');
  assert.equal(byId.get(b)?.step?.waiting, undefined);
  assert.equal(byId.get(c)?.step?.state, 'failed');
  store.purgeActivity('other', 'work');
  store.activities.create({...activity, sessionId: 'other'});
  const next = store.message('other', 'logox', 'notice', 'New', origin);
  store.activities.update('other', 'work', {status: 'completed'});
  assert.equal(store.getSnapshot().messages.find(m => m.id === next)?.step?.state, 'completed');
});

test('closing a group publishes its outstanding tools and group state together', () => {
  const store = new RuntimeStore();
  const steps = new Steps(store, work);
  steps.thinking();
  for (const id of ['a', 'b']) steps.tool({id, name: 'Read', arguments: '{}'});
  const seen = observe(store);
  steps.close('cancelled');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.messages[0]!.step?.groupState, 'cancelled');
  assert.ok(seen[0]!.messages.every(m => m.step?.state === 'cancelled'));
});

test('unchanged collections stay frozen and shared across control events and step completion', () => {
  const store = new RuntimeStore();
  store.activities.create(activity);
  const steps = new Steps(store, work);
  steps.thinking();
  const before = store.getSnapshot();
  store.activities.update('s', 'work', {detail: 'Read'});
  const progress = store.getSnapshot();
  assert.equal(progress.messages, before.messages);
  assert.equal(progress.interactions, before.interactions);
  assert.equal(progress.pending, before.pending);
  assert.notEqual(progress.activities, before.activities);
  const id = store.addPending(draft);
  const queued = store.getSnapshot();
  assert.equal(queued.activities, progress.activities);
  assert.equal(queued.messages, before.messages);
  assert.equal(queued.interactions, before.interactions);
  assert.notEqual(queued.pending, before.pending);
  store.activities.update('s', 'work', {status: 'cancelled'});
  const stopped = store.getSnapshot();
  assert.notEqual(stopped.messages, before.messages);
  assert.equal(stopped.messages[0]!.step?.state, 'cancelled');
  assert.equal(before.messages[0]!.step?.state, 'running');
  for (const list of [stopped.activities, stopped.messages, stopped.pending, stopped.interactions]) {
    assert.ok(Object.isFrozen(list) && list.every(Object.isFrozen));
  }
  store.takePending(id);
  assert.equal(store.getSnapshot().messages, stopped.messages);
  assert.equal(queued.pending.length, 1);
});

test('four stream tails and a permission transition publish together, including a nested flush', () => {
  const store = new RuntimeStore();
  const ids = ['logox', 'techne', 'kalon', 'aletheia'].map(owner => store.message('s', owner, 'assistant', owner));
  const before = store.getSnapshot(), seen = observe(store);
  const ticket = store.batch(() => {
    for (const id of ids) store.appendMessage(id, '!');
    const opened = store.interactions.open({...work, kind: 'permission', title: 'Allow edit?', tool: 'edit',
      arguments: {}, reason: 'Changes files', mode: 'auto'});
    store.batch(() => {store.addPending(draft); store.flush();});
    assert.equal(store.getSnapshot(), before);
    return opened;
  });
  assert.equal(seen.length, 1);
  const opened = seen[0]!;
  assert.equal(opened.interactions[0]!.status, 'pending');
  assert.ok(opened.messages.every(m => m.text === m.ownerId + '!'));
  assert.equal(opened.pending.length, 1);
  assert.equal(opened.activities, before.activities);
  store.interactions.cancel(ticket.requestId);
  assert.equal(seen[1]!.interactions[0]!.status, 'cancelled');
  assert.equal(seen[1]!.messages, opened.messages);
  assert.equal(opened.interactions[0]!.status, 'pending');
});

test('no-op writes cannot swallow a pending stream or change structural revision', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', 'First');
  const revision = store.structureRevision, seen = observe(store);
  store.appendMessage(id, ' tail');
  store.takePending('unknown');
  store.system({...work, id, text: 'Duplicate', time: 0, presentation: 'timeline'});
  store.purgeActivity('s', 'unknown');
  assert.throws(() => store.updateMessage('unknown', {text: 'Missing'}));
  assert.equal(seen.length, 0);
  t.mock.timers.tick(STREAM_COALESCE_MS);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.messages[0]!.text, 'First tail');
  assert.equal(store.structureRevision, revision);
  store.appendMessage(id, ' discarded');
  store.updateMessage(id, {text: 'Replacement'});
  assert.equal(seen[1]!.messages[0]!.text, 'Replacement');
});

test('clear and recall publish once, retain other sessions and never revive discarded chunks', () => {
  const store = new RuntimeStore();
  store.activities.create(activity);
  const first = store.message('s', 'logox', 'assistant', 'Old', {activityId: 'work'});
  const a = store.message('other', 'logox', 'assistant', 'A', {activityId: 'work'});
  const second = store.message('s', 'logox', 'assistant', 'Other');
  const b = store.message('other', 'logox', 'assistant', 'B');
  store.addPending(draft);
  const before = store.getSnapshot(), seen = observe(store);
  assert.throws(() => store.clearTimeline('s'), /not finished/);
  assert.equal(store.getSnapshot(), before);
  store.appendMessage(first, ' gone');
  store.appendMessage(a, '+');
  store.purgeActivity('s', 'work');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.activities.length, 0);
  assert.deepEqual(seen[0]!.messages.map(m => m.text), ['A+', 'Other', 'B']);
  assert.equal(seen[0]!.pending.length, 1);
  store.appendMessage(second, ' gone');
  store.appendMessage(b, '+');
  store.clearTimeline('s');
  store.flush();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1]!.messages.map(m => m.text), ['A+', 'B+']);
  assert.equal(seen[1]!.pending.length, 0);
  assert.throws(() => store.appendMessage(second, ' stale'));
  store.updateMessage(b, {text: 'New'});
  assert.deepEqual(store.getSnapshot().messages.map(m => m.text), ['A+', 'New']);
  assert.deepEqual(before.messages.map(m => m.text), ['Old', 'A', 'Other', 'B']);
});

test('an exceptional batch and a reentrant subscriber keep independent dirty sets', () => {
  const store = new RuntimeStore();
  const seen = observe(store);
  store.subscribe(() => {if (store.getSnapshot().revision === 1) store.addPending(draft);});
  assert.throws(() => store.batch(() => {
    const id = store.message('s', 'logox', 'assistant', 'Text');
    store.appendMessage(id, '!');
    throw new Error('Interrupted');
  }), /Interrupted/);
  assert.deepEqual(seen.map(s => s.revision), [1, 2]);
  assert.equal(seen[0]!.messages[0]!.text, 'Text!');
  assert.equal(seen[0]!.messages, seen[1]!.messages);
  assert.equal(seen[1]!.pending.length, 1);
});

test('filtered subscribers observe one coherent update, including changes made by an earlier listener', () => {
  const store = new RuntimeStore();
  const message = store.message('s', 'logox', 'assistant', 'Reply');
  const events: RuntimeSnapshot[] = [];
  const pending: RuntimeSnapshot[] = [];
  store.subscribeTo(['activities'], snapshot => {
    if (snapshot.activities[0]?.version === 0) store.addPending(draft);
  });
  const stop = store.subscribeTo(['pending', 'activities'], snapshot => events.push(snapshot));
  store.subscribeTo(['pending'], snapshot => pending.push(snapshot));
  store.appendMessage(message, '!');
  store.flush();
  assert.equal(events.length, 0);
  store.activities.create(activity);
  assert.deepEqual(events, [store.getSnapshot()]);
  assert.deepEqual(pending, events);
  assert.equal(events[0]!.messages[0]!.text, 'Reply!');
  store.batch(() => {
    store.takePending(events[0]!.pending[0]!.id);
    store.activities.update('s', 'work', {detail: 'Almost done'});
  });
  assert.equal(events.length, 2);
  assert.equal(events[1]!.pending.length, 0);
  assert.equal(events[1]!.activities[0]!.detail, 'Almost done');
  stop();
  store.addPending(draft);
  assert.equal(events.length, 2);
  assert.equal(pending.length, 3);
});

test('background cadence delays only streamed text and completion commits the entire tail', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const store = new RuntimeStore();
  store.activities.create(activity);
  const id = store.message('s', 'logox', 'assistant', '', {activityId: 'work'});
  const seen = observe(store);
  store.appendMessage(id, 'one');
  store.setStreamCadence(250);
  t.mock.timers.tick(249);
  assert.equal(seen.length, 0);
  t.mock.timers.tick(1);
  assert.equal(seen[0]?.messages[0]?.text, 'one');
  store.appendMessage(id, ' two');
  store.setStreamCadence(STREAM_COALESCE_MS);
  assert.equal(seen[1]?.messages[0]?.text, 'one two');
  store.setStreamCadence(250);
  store.appendMessage(id, ' three');
  store.activities.update('s', 'work', {status: 'completed'});
  assert.equal(seen[2]?.messages[0]?.text, 'one two three');
  assert.equal(seen[2]?.activities[0]?.status, 'completed');
  t.mock.timers.tick(250);
  assert.equal(seen.length, 3);
});
