import test from 'node:test';
import assert from 'node:assert/strict';
import {attemptTag, cardGroups, continuedBelow, type CardActivity} from '../src/runtime/card-groups.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {actionAt} from '../src/tui/timeline/scene.js';

let clock = 0;
const act = (activityId: string, extra: Partial<CardActivity> = {}): CardActivity =>
  ({activityId, ownerId: 'techne', kind: 'actor', rootActivityId: 'root', createdAt: ++clock, ...extra});

test('attempts of one node of one plan form a group: a resume chain, a restart resume and a rework on the same node, the live card is the newest', () => {
  const groups = cardGroups([
    act('a1', {planNode: '1'}),
    act('a2', {planNode: '1', resumeTaskId: 'a1'}), // error resume (inherits the node)
    act('a3', {planNode: '1', resumeTaskId: 'a2'}), // restart resume
    act('a4', {planNode: '1'}), // rework: the Director names the node again
  ]);
  assert.deepEqual([...groups.keys()], ['a1', 'a2', 'a3', 'a4']);
  assert.deepEqual([...groups.values()].map(group => [group.attempt, group.kind, group.latest]), [[1, 'first', false], [2, 'resumed', false], [3, 'resumed', false], [4, 'rework', true]]);
  assert.deepEqual(groups.get('a1')!.attempts, ['a1', 'a2', 'a3', 'a4']);
  assert.equal(new Set([...groups.values()].map(group => group.key)).size, 1);
});

test('different nodes, owners and plans stay apart; activities without a node, lone attempts and non-actors are untouched', () => {
  const groups = cardGroups([
    act('n1', {planNode: '1'}), act('n2', {planNode: '2'}),                                      // different nodes
    act('k1', {planNode: '3'}), act('k2', {planNode: '3', ownerId: 'kalon'}),                     // same node, another actor
    act('p1', {planNode: '4', rootActivityId: 'plan-a'}), act('p2', {planNode: '4', rootActivityId: 'plan-b'}), // same node id in another plan
    act('aside1'), act('aside2'),                                                                  // companion asides without a node
    act('d1', {planNode: '5', kind: 'director'}), act('d2', {planNode: '5', kind: 'director'}),
  ]);
  assert.equal(groups.size, 0);
});

test('a continuation joins the group of its source even when the stored node is missing; a chain with no node at all groups by its first activity', () => {
  const withNode = cardGroups([act('s1', {planNode: '1'}), act('s2', {resumeTaskId: 's1'}), act('s3', {resumeTaskId: 's2'})]);
  assert.deepEqual([...withNode.values()].map(group => group.attempt), [1, 2, 3]);
  assert.deepEqual([...withNode.values()].map(group => group.kind), ['first', 'resumed', 'resumed']);
  const bare = cardGroups([act('b1'), act('b2', {resumeTaskId: 'b1'}), act('other')]);
  assert.deepEqual([...bare.keys()], ['b1', 'b2']);
  assert.equal(bare.get('b2')!.kind, 'resumed');
});

test('attempts are ordered by creation time, not by position', () => {
  const groups = cardGroups([act('late', {planNode: '1', createdAt: 500}), act('early', {planNode: '1', createdAt: 100})]);
  assert.equal(groups.get('early')!.attempt, 1);
  assert.equal(groups.get('late')!.latest, true);
});

test('the texts: attempt tag and the pointer line', () => {
  assert.equal(attemptTag(2, 'resumed'), 'attempt 2 · resumed');
  assert.equal(attemptTag(3, 'rework'), 'attempt 3 · rework');
  assert.equal(continuedBelow(2), '↻ continued below · attempt 2');
});

function fixture() {
  const store = new RuntimeStore();
  const task = (activityId: string, status: 'failed' | 'running' | 'completed', extra: Record<string, unknown> = {}) => {
    store.activities.create({sessionId: 's', activityId, ownerId: 'techne', kind: 'actor', title: 'Fix parser', taskTitle: 'Fix parser', status, stage: '', detail: status === 'failed' ? 'Failure reason: provider error' : '',
      inputKind: 'director', rootActivityId: 'root', planNode: '1', createdAt: Date.now(), ...extra});
    store.message('s', 'techne', 'user', 'Brief ' + activityId, {activityId, inputKind: 'director'});
  };
  return {store, task, rows: (folds: Record<string, boolean> = {}) => buildStageRows(store.getSnapshot(), 's', 'logox', 120, folds, null)};
}

test('the earlier card of a node collapses to a pointer line, the live card carries the attempt tag and lists the earlier attempt when open', () => {
  const f = fixture();
  f.task('a1', 'failed', {batchId: 'b1'});
  assert.ok(!f.rows().some(row => /continued below/.test(row.text)), 'a lone attempt is an ordinary card');
  assert.match(f.rows().find(row => row.action?.kind === 'actor_summary')!.text, /Fix parser.*Failed/);
  f.task('a2', 'running', {batchId: 'b2', resumeTaskId: 'a1'});
  const rows = f.rows();
  const pointer = rows.find(row => /continued below/.test(row.text))!;
  assert.equal(pointer.text, '↻ continued below · attempt 2');
  assert.deepEqual(actionAt(pointer, pointer.gutterCols), {kind: 'jump_message', value: 'a2'});
  const headers = rows.filter(row => row.action?.kind === 'actor_summary');
  assert.equal(headers.length, 1, 'one live card for the node');
  assert.equal(headers[0]!.action!.foldId, 'a2');
  assert.match(headers[0]!.text, /Fix parser.*attempt 2 · resumed.*Running/);
  assert.ok(rows.indexOf(pointer) < rows.indexOf(headers[0]!), 'the pointer sits at the earlier position');
  assert.ok(!rows.some(row => row.messageId === 'a1-task-detail'), 'the earlier attempt is listed only inside the open card');
  const open = f.rows({a2: true});
  assert.match(open.find(row => row.messageId === 'a1-task-detail')!.text, /attempt 1 · Fix parser.*Failed/);
  assert.ok(f.rows({a2: true, 'a1-task-detail': true}).some(row => /provider error/.test(row.text)), 'its failure report is inside the expanded attempt');
});

test('a rework after completion reads `rework`; another node never collapses', () => {
  const f = fixture();
  f.task('a1', 'completed', {batchId: 'b1'});
  f.task('x1', 'running', {batchId: 'b3', planNode: '2', taskTitle: 'Other node', title: 'Other node'});
  f.task('a2', 'running', {batchId: 'b2'});
  const headers = f.rows().filter(row => row.action?.kind === 'actor_summary');
  assert.deepEqual(headers.map(row => row.action!.foldId), ['x1', 'a2']);
  assert.match(headers[1]!.text, /attempt 2 · rework/);
  assert.doesNotMatch(headers[0]!.text, /attempt/);
  assert.equal(f.rows().filter(row => /continued below/.test(row.text)).length, 1);
});

test('a continuation that arrives after the earlier card was cached turns that card into a pointer line', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'user', 'fix the parser', {inputKind: 'human'});
  f.task('a1', 'failed', {batchId: 'b1'});
  f.store.message('s', 'logox', 'assistant', 'It failed.');
  f.store.message('s', 'logox', 'user', 'try again', {inputKind: 'human'});
  assert.ok(!f.rows().some(row => /continued below/.test(row.text)));
  f.rows(); // a second build may reuse a prefix checkpoint
  f.task('a2', 'running', {batchId: 'b2', resumeTaskId: 'a1'});
  const rows = f.rows();
  assert.equal(rows.filter(row => /continued below/.test(row.text)).length, 1);
  assert.equal(rows.filter(row => row.action?.kind === 'actor_summary').length, 1);
});
