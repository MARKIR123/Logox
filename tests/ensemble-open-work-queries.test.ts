import test from 'node:test';
import assert from 'node:assert/strict';
import {directorAwait, hasDispatchedWork, holdsUnfinished, runsTaskModel, waitsOnPeers} from '../src/actors/facts.js';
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

test('directorAwait answers peer, human or neither', () => {
  const who = {activityId: 'r', rootActivityId: 'r'};
  assert.equal(directorAwait(snapshotOf([{id: 'r', owner: 'logox', status: 'completed'}, {id: 'a', owner: 'techne', status: 'running', root: 'r'}]), [], who), 'peer');
  assert.equal(directorAwait(snapshotOf([{id: 'r', owner: 'logox', status: 'completed'}, {id: 'a', owner: 'techne', status: 'waiting_input', root: 'r'}]), [], who), 'human');
  assert.equal(directorAwait(snapshotOf([{id: 'r', owner: 'logox', status: 'completed'}]), [], who), 'human');
  assert.equal(directorAwait(snapshotOf([{id: 'r', owner: 'logox', status: 'running'}]), [], who), false);
  assert.equal(directorAwait(snapshotOf([{id: 'r', owner: 'logox', status: 'completed'}]), [pending('d')], who), false);
  assert.equal(directorAwait(snapshotOf([{id: 'r', owner: 'logox', status: 'completed'}]), [pending('d', {passive: true})], who), 'human');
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
