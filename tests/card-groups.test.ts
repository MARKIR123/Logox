import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';

test('a titleless rework shows its own brief instead of repeating the actor and persona', () => {
  const store = new RuntimeStore();
  for (const activityId of ['first', 'second']) {
    store.activities.create({sessionId: 's', activityId, ownerId: 'kalon', kind: 'actor', title: 'Kalon · Aesthete',
      status: activityId === 'first' ? 'completed' : 'running', stage: '', detail: '', inputKind: 'director', rootActivityId: 'root', planNode: '1'});
    store.message('s', 'kalon', 'user', activityId === 'first' ? 'Draw icons.' : 'Polish icons.\nMatch the grid.',
      {activityId, inputKind: 'director', source: 'logox'});
  }
  store.message('s', 'kalon', 'assistant', '⏵ Checking spacing\nWorking.', {activityId: 'second'});
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {}, null);
  const title = rows.find(row => row.messageId === 'second')!.text;
  assert.match(title, /Kalon · Polish icons\. · Checking spacing · rework/);
  assert.doesNotMatch(title, /Kalon · Kalon|Aesthete|Match the grid|attempt/);
});

function fixture() {
  const store = new RuntimeStore();
  const task = (activityId: string, status: 'failed' | 'running' | 'completed', extra: Record<string, unknown> & {ownerId?: string} = {}) => {
    store.activities.create({sessionId: 's', activityId, ownerId: 'techne', kind: 'actor', title: 'Fix parser', taskTitle: 'Fix parser', status, stage: '', detail: status === 'failed' ? 'Failure reason: provider error' : '',
      inputKind: 'director', rootActivityId: 'root', planNode: '1', createdAt: Date.now(), ...extra});
    return store.message('s', extra.ownerId ?? 'techne', 'user', 'Brief ' + activityId, {activityId, inputKind: 'director'});
  };
  return {store, task, rows: (folds: Record<string, boolean> = {}) => buildStageRows(store.getSnapshot(), 's', 'logox', 120, folds, null)};
}

test('an error resume keeps both cards in place with separate briefs and reports', () => {
  const f = fixture();
  const first = f.task('a1', 'failed', {batchId: 'b1'});
  f.store.message('s', 'techne', 'assistant', 'First report.', {activityId: 'a1'});
  f.store.message('s', 'logox', 'assistant', 'It failed.');
  const second = f.task('a2', 'running', {batchId: 'b2', resumeTaskId: 'a1'});
  const rows = f.rows({a2: true, [second + '-more']: true});
  const headers = rows.filter(row => row.action?.kind === 'actor_summary');
  assert.deepEqual(headers.map(row => row.action!.foldId), ['a1', 'a2']);
  const between = rows.findIndex(row => row.text.includes('It failed.'));
  assert.ok(rows.indexOf(headers[0]!) < between && between < rows.indexOf(headers[1]!));
  assert.doesNotMatch(headers[0]!.text, /rework|resumed|attempt/);
  assert.match(headers[1]!.text, /Fix parser · resumed after error/);
  assert.equal(rows.filter(row => row.text.includes('resumed')).length, 1);
  assert.ok(rows.some(row => row.text.includes('Brief a2')));
  assert.ok(!rows.some(row => /First report|Brief a1/.test(row.text)));
  const original = f.rows({a1: true, [first + '-more']: true}).map(row => row.text).join('\n');
  assert.match(original, /Brief a1/);
  assert.match(original, /First report/);
  assert.match(original, /Failed · provider error/);
  assert.doesNotMatch(original, /Brief a2/);
});

test('only reworks of the same plan, node and actor advance the rework number', () => {
  const f = fixture();
  f.task('first', 'completed', {createdAt: 1});
  f.task('other-plan', 'completed', {rootActivityId: 'other', createdAt: 2});
  f.task('other-node', 'completed', {planNode: '2', createdAt: 3});
  f.task('other-owner', 'completed', {ownerId: 'kalon', createdAt: 4});
  f.task('second', 'completed', {createdAt: 7});
  const brief = f.task('rework', 'completed', {createdAt: 5});
  f.task('resume', 'completed', {createdAt: 6, resumeTaskId: 'rework'});
  f.task('third', 'running', {createdAt: 8});
  const rows = f.rows({rework: true});
  const titles = new Map(rows.filter(row => row.action?.kind === 'actor_summary').map(row => [row.action!.foldId, row.text]));
  for (const id of ['first', 'other-plan', 'other-node', 'other-owner']) assert.doesNotMatch(titles.get(id)!, /rework|resumed|attempt/);
  assert.match(titles.get('rework')!, / · rework(?! \d)/);
  assert.match(titles.get('resume')!, / · resumed(?! after error)/);
  assert.match(titles.get('second')!, / · rework 2/);
  assert.match(titles.get('third')!, / · rework 3/);
  assert.ok(rows.some(row => row.messageId === brief && row.text.includes('Assignment · from Logox')));
  assert.ok(!rows.some(row => row.text.includes('Brief rework')));
  assert.ok(!f.rows({[brief + '-more']: true}).some(row => row.messageId === brief));
  assert.ok(f.rows({rework: true, [brief + '-more']: true}).some(row => row.text.includes('Brief rework')));
});

test('leading inputs precede thinking and only the actor window needs an opening name', () => {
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
    for (const [index, view] of views().entries()) {
      const incoming = view.findIndex(row => row.messageId === peer);
      const thought = view.findIndex(row => row.messageId === first);
      assert.ok(incoming >= 0 && thought > incoming, view.map(row => row.displayText ?? row.text).join('\n'));
      if (!index) assert.equal(view[thought - 1]?.text.trim(), 'Techne');
      assert.equal(view[thought - (index ? 1 : 2)]?.tone, 'spacer');
      assert.match(view[thought]!.text, label);
      assert.equal(view.slice(incoming).filter(row => row.text.trim() === 'Techne').length, index ? 0 : 1);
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

test('a continuation that arrives after the earlier card was cached leaves that card unchanged', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'user', 'fix the parser', {inputKind: 'human'});
  f.task('a1', 'failed', {batchId: 'b1'});
  f.store.message('s', 'logox', 'assistant', 'It failed.');
  f.store.message('s', 'logox', 'user', 'try again', {inputKind: 'human'});
  const original = f.rows().find(row => row.action?.kind === 'actor_summary')!;
  f.rows(); // a second build may reuse a prefix checkpoint
  f.task('a2', 'running', {batchId: 'b2', resumeTaskId: 'a1'});
  const rows = f.rows();
  const headers = rows.filter(row => row.action?.kind === 'actor_summary');
  assert.deepEqual(headers.map(row => row.action!.foldId), ['a1', 'a2']);
  assert.equal(headers[0]!.text, original.text);
});
