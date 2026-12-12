import test from 'node:test';
import assert from 'node:assert/strict';
import {attemptTag, cardGroups, type CardActivity} from '../src/runtime/card-groups.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';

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

test('the attempt tag text', () => {
  assert.equal(attemptTag(2, 'resumed'), 'attempt 2 · resumed');
  assert.equal(attemptTag(3, 'rework'), 'attempt 3 · rework');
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

const noPointer = (rows: readonly {text: string}[]) => assert.ok(!rows.some(row => /continued below|↻/.test(row.text)), 'no pointer line anywhere');

test('an error resume keeps one card at the newest position: the old position draws nothing, the card holds both attempts with a divider', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'user', 'fix the parser', {inputKind: 'human'});
  f.task('a1', 'failed', {batchId: 'b1'});
  assert.equal(f.rows().filter(row => row.action?.kind === 'actor_summary').length, 1, 'a lone attempt is an ordinary card');
  f.store.message('s', 'logox', 'assistant', 'It failed.');
  f.task('a2', 'running', {batchId: 'b2', resumeTaskId: 'a1'});
  const rows = f.rows();
  noPointer(rows);
  const headers = rows.filter(row => row.action?.kind === 'actor_summary');
  assert.equal(headers.length, 1);
  assert.equal(headers[0]!.action!.foldId, 'a2');
  assert.match(headers[0]!.text, /Fix parser.*attempt 2 · resumed.*Running/);
  assert.ok(rows.indexOf(headers[0]!) > rows.findIndex(row => /It failed\./.test(row.text)), 'the card sits at the newest attempt, after the text that followed attempt 1');
  const texts = f.rows({a2: true}).map(row => row.text);
  const failedAt = texts.findIndex(text => /⎿ Failed · provider error/.test(text));
  const dividerAt = texts.findIndex(text => /resumed after error/.test(text));
  assert.ok(failedAt >= 0 && dividerAt > failedAt, 'attempt 1 content, then the divider');
  assert.ok(!texts.some(text => /Brief a2/.test(text)), 'a resume shows no prompt');
});

test('a plain resume reads `resumed`', () => {
  const f = fixture();
  f.task('a1', 'completed', {batchId: 'b1'});
  f.task('a2', 'running', {batchId: 'b2', resumeTaskId: 'a1'});
  const texts = f.rows({a2: true}).map(row => row.text);
  assert.ok(texts.some(text => /\bresumed\s*$/.test(text) && !/error/.test(text)));
  assert.ok(!texts.some(text => /resumed after error/.test(text)));
});

test('a rework shows the Director dispatch as chat inside the single card and nothing at the old position', () => {
  const f = fixture();
  f.task('x1', 'running', {batchId: 'b3', planNode: '2', taskTitle: 'Other node', title: 'Other node'});
  f.task('a1', 'completed', {batchId: 'b1'});
  f.task('a2', 'running', {batchId: 'b2'});
  const rows = f.rows();
  noPointer(rows);
  const headers = rows.filter(row => row.action?.kind === 'actor_summary');
  assert.deepEqual(headers.map(row => row.action!.foldId), ['x1', 'a2']);
  assert.match(headers[1]!.text, /attempt 2 · rework/);
  assert.doesNotMatch(headers[0]!.text, /attempt/);
  const open = f.rows({a2: true});
  const texts = open.map(row => row.text);
  assert.ok(open.some(row => row.messageId === 'a2-rework'), 'the dispatch message is a chat header row in the card');
  assert.ok(texts.some(text => /Brief a2/.test(text)), 'its body is shown unfolded');
  assert.ok(!texts.some(text => /Brief a1/.test(text)), 'attempt 1 brief stays folded');
});

test('a live rework keeps the actor header and thinking together after incoming messages in both views', () => {
  const {store, task, rows} = fixture();
  task('a1', 'completed', {batchId: 'b1'});
  task('a2', 'running', {batchId: 'b2'});
  const steps = new Steps(store, {sessionId: 's', ownerId: 'techne', activityId: 'a2'});
  const first = steps.thinking();
  store.appendMessage(first, 'Checking inputs.');
  const views = () => [buildStageRows(store.getSnapshot(), 's', 'techne', 120, {}, null), rows({a2: true})];
  for (const view of views()) assert.ok(view.some(row => row.messageId === first));
  const peer = store.message('s', 'techne', 'user',
    '[Event one; collaboration; source kalon; activity unspecified; root unspecified]\n[Message from kalon · Art ready]\nUse the new art.',
    {activityId: 'a2', inputKind: 'collaboration', source: 'kalon'});
  const check = (label: RegExp) => {
    for (const view of views()) {
      const incoming = view.findIndex(row => row.messageId === peer);
      const thought = view.findIndex(row => row.messageId === first);
      assert.ok(incoming >= 0 && thought > incoming, view.map(row => row.displayText ?? row.text).join('\n'));
      assert.equal(view[thought - 1]?.text.trim(), 'Techne');
      assert.equal(view[thought - 2]?.tone, 'spacer');
      assert.match(view[thought]!.text, label);
      assert.equal(view.slice(incoming).filter(row => row.text.trim() === 'Techne').length, 1);
    }
  };
  check(/Thinking/);
  steps.finish(first, 'completed');
  const second = steps.thinking();
  store.appendMessage(second, 'Checking output.');
  steps.finish(second, 'completed');
  store.message('s', 'techne', 'assistant', 'Ready.', {activityId: 'a2'});
  check(/Thought 2 times/);
});

test('a continuation that arrives after the earlier card was cached removes that card', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'user', 'fix the parser', {inputKind: 'human'});
  f.task('a1', 'failed', {batchId: 'b1'});
  f.store.message('s', 'logox', 'assistant', 'It failed.');
  f.store.message('s', 'logox', 'user', 'try again', {inputKind: 'human'});
  assert.equal(f.rows().filter(row => row.action?.kind === 'actor_summary').length, 1);
  f.rows(); // a second build may reuse a prefix checkpoint
  f.task('a2', 'running', {batchId: 'b2', resumeTaskId: 'a1'});
  const rows = f.rows();
  noPointer(rows);
  const headers = rows.filter(row => row.action?.kind === 'actor_summary');
  assert.equal(headers.length, 1);
  assert.equal(headers[0]!.action!.foldId, 'a2');
});
