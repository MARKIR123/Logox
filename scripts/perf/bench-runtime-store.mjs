// Offline publication costs. Build first, then run npm run perf:store.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {RuntimeStore} from '../../dist/src/runtime/store.js';
import {Steps} from '../../dist/src/runtime/steps.js';
import {summarize} from './utils.mjs';

function measure(store, count, change) {
  const samples = [];
  let publications = 0, messageCopies = 0, previous = store.getSnapshot();
  const stop = store.subscribe(() => {
    const current = store.getSnapshot();
    if (current.messages !== previous.messages) messageCopies++;
    previous = current;
    publications++;
  });
  try {
    global.gc?.();
    for (let i = 0; i < count; i++) {
      const start = performance.now();
      change(i);
      samples.push((performance.now() - start) * 1000);
    }
    assert.equal(publications, count);
    return {...summarize(samples, 'us'), messageCopies};
  } finally {stop();}
}

for (const history of [5000, 100000]) {
  const store = new RuntimeStore();
  store.batch(() => {
    for (let i = 0; i < history; i++) {
      store.message(i % 4 === 0 ? 'archive' : 's', 'logox', 'assistant', 'History ' + i);
    }
    store.activities.create({sessionId: 's', activityId: 'work', ownerId: 'logox', kind: 'director',
      title: 'Inspect', status: 'running', stage: 'Replying', detail: ''});
  });
  const streams = ['logox', 'techne', 'kalon', 'aletheia'].map(owner => store.message('s', owner, 'assistant', 'Live'));
  const initial = store.getSnapshot();
  const progress = measure(store, 300, i => store.activities.update('s', 'work', {detail: String(i)}));
  let pending;
  const queue = measure(store, 300, i => {
    if (i % 2 === 0) pending = store.addPending({sessionId: 's', ownerId: 'logox', windowId: 'logox', text: 'Follow up'});
    else store.takePending(pending);
  });
  const streaming = measure(store, 100, () => {
    for (const id of streams) store.appendMessage(id, '.');
    store.flush();
  });
  const start = performance.now();
  store.clearTimeline('archive');
  const clearMs = +(performance.now() - start).toFixed(2);
  assert.equal(initial.messages.length, history + 4);
  assert.equal(initial.messages.at(-1).text, 'Live');
  assert.equal(store.getSnapshot().messages.length, history * 0.75 + 4);
  for (const message of store.getSnapshot().messages.slice(-4)) assert.equal(message.text, 'Live' + '.'.repeat(100));
  console.log(JSON.stringify({history, progress, queue, streaming, clearMs}));
}

// Replay finished tool cards. Time a live tool lifecycle separately from a batch of
// cancellations, including the final snapshot publication in both measurements.
for (const history of [5000, 100000]) {
  const store = new RuntimeStore();
  const call = i => ({name: 'Read', id: 'read-' + i, arguments: '{"file_path":"example.ts"}'});
  const owners = Array.from({length: 64}, (_, i) => ({sessionId: 's', ownerId: 'techne', activityId: 'job-' + i}));
  store.batch(() => {
    for (let i = 0; i < history; i++) {
      store.message('s', 'techne', 'notice', 'Done', {activityId: 'archive', kind: 'tool',
        step: {title: 'Read', state: 'completed', elapsedMs: 2, call: call(i)}});
    }
    for (const owner of owners) {
      store.activities.create({...owner, kind: 'actor', title: 'Inspect', status: 'running', stage: 'Reading', detail: ''});
      const steps = new Steps(store, owner);
      steps.start(steps.tool(call(owner.activityId)));
    }
  });
  const live = new Steps(store, owners[0]);
  const lifecycle = measure(store, 60, i => store.batch(() => {
    const id = live.tool(call('live-' + i));
    live.start(id);
    live.finish(id, 'completed', 'Done');
  }));
  const before = store.getSnapshot();
  global.gc?.();
  const start = performance.now();
  store.batch(() => {
    for (const owner of owners) store.activities.update('s', owner.activityId, {status: 'cancelled'});
  });
  const cancelMs = +(performance.now() - start).toFixed(2);
  const after = store.getSnapshot();
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.messages[history - 1], before.messages[history - 1]);
  for (const entry of before.messages.slice(history, history + owners.length)) assert.equal(entry.step.state, 'running');
  for (const entry of after.messages.slice(history, history + owners.length)) assert.equal(entry.step.state, 'cancelled');
  for (const entry of after.messages.slice(history + owners.length)) assert.equal(entry.step.state, 'completed');
  console.log(JSON.stringify({history, lifecycle, cancelled: owners.length, cancelMs}));
}
