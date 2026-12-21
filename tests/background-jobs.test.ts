import assert from 'node:assert/strict';
import test from 'node:test';
import {BackgroundBoard, type BackgroundSink} from '../src/runtime/background-jobs.js';

const scope = {sessionId: 'session', ownerId: 'actor', activityId: 'task'};
function deliveryGate() {
  let resolve!: (ok: boolean) => void, reject!: (error: Error) => void;
  const promise = new Promise<boolean>((accept, refuse) => {resolve = accept; reject = refuse;});
  return {promise, resolve, reject};
}
function fixture(deliver: BackgroundSink['deliver']) {
  const board = new BackgroundBoard();
  const delivered: string[] = [];
  const group = board.start(scope, new AbortController(), ['L1', 'L2'].map(id => ({id, title: id, state: 'running'})), {
    deliver, delivered: ids => delivered.push(...ids),
  });
  const end = (id: string) => board.ended(group, [{id, block: `result ${id}`, status: 'blocked'}]);
  const wait = async (ids: string[], signal = new AbortController().signal) =>
    [...await board.wait(board.find(scope, ids).found, signal)].map(job => job.id);
  return {board, delivered, end, wait};
}

for (const outcome of ['sent', 'refused', 'error']) {
  test(`wait during automatic delivery: ${outcome}; only the missing results are returned`, async () => {
    const gate = deliveryGate();
    const attempts: string[] = [];
    const {board, delivered, end, wait} = fixture(text => {attempts.push(text); return gate.promise;});
    end('L1');
    const both = wait(['L1', 'L2']);
    end('L2');
    await Promise.resolve();
    assert.deepEqual(delivered, []);
    if (outcome === 'error') gate.reject(new Error('offline'));
    else gate.resolve(outcome === 'sent');
    assert.deepEqual(await both, outcome === 'sent' ? ['L2'] : ['L1', 'L2']);
    assert.deepEqual(await wait(['L1', 'L2']), []);
    assert.deepEqual(delivered, ['L1', 'L2']);
    assert.deepEqual(attempts, ['result L1']);
    assert.equal(board.open(scope.sessionId), false);
  });
}

test('overlapping waits: cancellation releases only unclaimed results; two survivors take one copy', async () => {
  const messages: string[] = [];
  const {wait, end, delivered} = fixture(text => {messages.push(text); return true;});
  const stop = new AbortController();
  const cancelled = wait(['L1', 'L2'], stop.signal);
  const one = wait(['L2']), two = wait(['L2']);
  end('L1');
  stop.abort();
  await assert.rejects(cancelled, {name: 'AbortError'});
  end('L2');
  assert.deepEqual((await Promise.all([one, two])).flat(), ['L2']);
  assert.deepEqual(messages, ['result L1']);
  assert.deepEqual(delivered, ['L1', 'L2']);
});

test('aborting an in-flight wait does not duplicate or swallow the failed message', async () => {
  const gate = deliveryGate();
  const attempts: string[] = [];
  const {board, wait, end, delivered} = fixture(text => {attempts.push(text); return gate.promise;});
  end('L1');
  const stop = new AbortController();
  const cancelled = wait(['L1'], stop.signal);
  stop.abort();
  await assert.rejects(cancelled, {name: 'AbortError'});
  const changed = board.nextChange(1000);
  gate.resolve(false);
  await changed;
  assert.deepEqual(delivered, []);
  assert.deepEqual(await wait(['L1']), ['L1']);
  end('L2');
  assert.deepEqual(attempts, ['result L1', 'result L2']);
  board.cancelActivity(scope.activityId);
});
