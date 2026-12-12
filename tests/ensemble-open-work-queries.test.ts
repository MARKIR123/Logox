import test from 'node:test';
import assert from 'node:assert/strict';
import {cacheWait, settledForHarvest, hasDispatchedWork, holdsUnfinished, runsTaskModel, waitsOnPeers} from '../src/actors/facts.js';
import {AskBoard} from '../src/runtime/asks.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {deliverySchema, type Delivery} from '../src/runtime/delivery.js';
import type {Activity} from '../src/runtime/contracts.js';

function snapshotOf(entries: {id: string; owner: string; status: Activity['status']; root?: string; kind?: Activity['kind']}[]) {
  const store = new RuntimeStore();
  for (const entry of entries) store.activities.create({sessionId: 's', activityId: entry.id, ownerId: entry.owner, kind: entry.kind ?? (entry.owner === 'logox' ? 'director' : 'actor'),
    title: entry.id, status: entry.status, stage: '', detail: '', ...(entry.owner !== 'logox' ? {inputKind: 'director' as const} : {}), ...(entry.root ? {rootActivityId: entry.root} : {})});
  return store.getSnapshot();
}
const pending = (id: string, over: Partial<Delivery> = {}): Delivery => deliverySchema.parse({id, sessionId: 's', ownerId: 'logox', source: 'techne', rootActivityId: 'r',
  kind: 'report', inputKind: 'actor', text: 'x', time: 1, status: 'pending', ...over});

test('hasDispatchedWork counts unfinished dispatched companions, paused included', () => {
  assert.equal(hasDispatchedWork(snapshotOf([{id: 'a', owner: 'techne', status: 'completed'}])), false);
  assert.equal(hasDispatchedWork(snapshotOf([{id: 'a', owner: 'techne', status: 'paused'}])), true);
  assert.equal(hasDispatchedWork(snapshotOf([{id: 'r', owner: 'logox', status: 'running'}])), false);
});

test('a finished Director warms only for certain peer work and harvests only once settled', () => {
  const who = {sessionId: 's', ownerId: 'logox', activityId: 'r'}, asks = {isParked: () => false, awaited: () => []};
  const done = {id: 'r', owner: 'logox', status: 'completed' as const};
  const idle = snapshotOf([done]);
  assert.equal(cacheWait(idle, [], who, asks), false);
  assert.equal(settledForHarvest(idle, [], who, asks), true);
  assert.equal(settledForHarvest(idle, [pending('d')], who, asks), false);
  assert.equal(settledForHarvest(idle, [pending('d', {passive: true})], who, asks), true);
  for (const status of ['queued', 'running', 'waiting_input'] as const) {
    const working = snapshotOf([done, {id: 'a', owner: 'techne', status, root: 'r'}]);
    assert.equal(cacheWait(working, [], who, asks), status === 'waiting_input' ? false : 'peer');
    assert.equal(cacheWait(working, [pending('d', {deferredUntilHuman: true})], who, asks), false);
    assert.equal(settledForHarvest(working, [], who, asks), false);
  }
});

test('only a parked companion waiting on a runnable recipient has a peer wait', () => {
  const who = {sessionId: 's', ownerId: 'techne', activityId: 't'};
  for (const to of ['kalon', 'logox']) {
    const asks = new AskBoard();
    asks.open({sessionId: 's', from: who.ownerId, fromActivityId: who.activityId, to, label: 'Check'});
    const waiting = {id: 't', owner: 'techne', status: 'waiting_input' as const};
    const active = snapshotOf([waiting, {id: 'reply', owner: to, status: 'queued'}]);
    assert.equal(cacheWait(active, [], who, asks), false);
    asks.park('s', who.ownerId, who.activityId);
    assert.equal(cacheWait(active, [], who, asks), 'peer');
    assert.equal(cacheWait(snapshotOf([waiting, {id: 'reply', owner: to, status: 'waiting_input'}]), [], who, asks), false);
    assert.equal(cacheWait(snapshotOf([waiting]), [], who, asks), false);
    asks.endRecipient('s', to, Date.now());
    assert.equal(cacheWait(active, [], who, asks), false);
  }
});

test('holdsUnfinished ignores finished work and Anamnesis cards', () => {
  const snapshot = snapshotOf([{id: 'a', owner: 'techne', status: 'completed'}, {id: 'b', owner: 'kalon', status: 'paused'}, {id: 'c', owner: 'aletheia', status: 'running', kind: 'anamnesis'}]);
  assert.equal(holdsUnfinished(snapshot, 's', 'techne'), false);
  assert.equal(holdsUnfinished(snapshot, 's', 'kalon'), true);
  assert.equal(holdsUnfinished(snapshot, 's', 'aletheia'), false);
  assert.equal(runsTaskModel(snapshot, 's', 'kalon'), false);
});

test('waitsOnPeers: the Director waits on open companions or pending deliveries, a companion only on asks', () => {
  const asks = {isParked: () => false, awaited: () => []};
  const open = snapshotOf([{id: 'a', owner: 'techne', status: 'queued'}]);
  const id = {sessionId: 's', ownerId: 'logox'};
  assert.equal(waitsOnPeers(open, [], id, asks), true);
  assert.equal(waitsOnPeers(snapshotOf([{id: 'a', owner: 'techne', status: 'paused'}]), [], id, asks), false);
  assert.equal(waitsOnPeers(snapshotOf([]), [pending('d')], id, asks), true);
  assert.equal(waitsOnPeers(open, [pending('d')], {sessionId: 's', ownerId: 'kalon'}, asks), false);
  assert.equal(waitsOnPeers(open, [], {sessionId: 's', ownerId: 'kalon'}, {...asks, isParked: () => true}), true);
});
