// Offline publication costs. Build first, then run npm run perf:store.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {RuntimeStore} from '../../dist/src/runtime/store.js';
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
