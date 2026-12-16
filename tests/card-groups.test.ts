import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {teamEvents} from '../src/runtime/team-events.js';
import {reportSummary} from '../src/tui/input/pending-list.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';

test('a titleless rework shows its own brief instead of repeating the actor and persona', () => {
  const store = new RuntimeStore();
  for (const activityId of ['first', 'second']) {
    store.activities.create({sessionId: 's', activityId, ownerId: 'kalon', kind: 'actor', title: 'Kalon · Aesthete',
      status: activityId === 'first' ? 'completed' : 'running', stage: '', detail: '', inputKind: 'director', rootActivityId: 'root', planNode: '1'});
    store.message('s', 'kalon', 'user', activityId === 'first' ? 'Draw icons.' : 'Polish icons.\nMatch the grid.',
      {activityId, inputKind: 'director', source: 'logox'});
  }
  store.message('s', 'kalon', 'assistant', '**Checking spacing**', {activityId: 'second', kind: 'thinking', reasoningSource: 'summary',
    step: {title: 'Thinking', state: 'completed', elapsedMs: 10, groupId: 'g'}});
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

test('a resume chain keeps one assignment and anchor, with the latest controls and the whole transcript', () => {
  const f = fixture();
  const first = f.task('a1', 'failed', {batchId: 'b1'});
  f.store.message('s', 'techne', 'assistant', 'First report.', {activityId: 'a1'});
  f.store.message('s', 'logox', 'assistant', 'It failed.');
  f.task('a2', 'failed', {batchId: 'b2', resumeTaskId: 'a1', taskTitle: undefined});
  f.store.message('s', 'techne', 'assistant', 'Second attempt.', {activityId: 'a2'});
  f.task('a3', 'running', {batchId: 'b3', resumeTaskId: 'a2', taskTitle: undefined, title: 'Techne · Builder'});
  f.store.message('s', 'techne', 'assistant', 'Last attempt.', {activityId: 'a3'});
  const rows = f.rows({a1: true, [first + '-more']: true});
  const headers = rows.filter(row => row.action?.kind === 'actor_summary');
  assert.deepEqual(headers.map(row => row.action!.foldId), ['a1']);
  assert.equal(headers[0]!.action?.value, 'a3');
  assert.match(headers[0]!.text, /Fix parser.*Running.*Stop/);
  assert.ok(headers[0]!.controls?.some(hit => hit.action.kind === 'stop_actor' && hit.action.foldId === 'a3'));
  const text = rows.map(row => row.text).join('\n');
  assert.match(text, /Brief a1[\s\S]*First report[\s\S]*Second attempt[\s\S]*Last attempt[\s\S]*It failed/);
  assert.doesNotMatch(text, /Brief a[23]|provider error|resumed|rework/);
  const own = buildStageRows(f.store.getSnapshot(), 's', 'techne', 120, {}, null);
  assert.doesNotMatch(own.map(row => row.text).join('\n'), /Brief a[23]|provider error/);
  f.store.activities.update('s', 'a3', {status: 'completed'});
  const receipt = f.store.message('s', 'logox', 'user', '[Report from techne · Fix parser]\nFixed.',
    {inputKind: 'collaboration', source: 'techne', reportOf: 'a3'});
  const done = f.rows({[receipt + '-more']: true});
  assert.ok(done.some(row => row.hits?.some(hit => hit.action.kind === 'jump_message' && hit.action.value === 'a1')));
});

test('a resumed report counts both work periods in the inbox and keeps the original task title in the team feed', () => {
  const f = fixture();
  f.task('a1', 'failed', {startedAt: 1000, finishedAt: 4000, batchId: 'first'});
  f.task('a2', 'completed', {startedAt: 6000, finishedAt: 11000, batchId: 'retry', resumeTaskId: 'a1', taskTitle: undefined, title: '[Resuming interrupted Actor task]'});
  const snapshot = f.store.getSnapshot();
  const events = teamEvents({snapshot, sessionId: 's'});
  assert.equal(events.find(event => event.id === 'assign:a2')?.text, 'Fix parser');
  assert.equal(reportSummary({kind: 'report', id: 'r', title: 'Result', ownerId: 'logox', from: 'techne', time: 12000,
    entries: [{id: 'r', time: 12000, activityId: 'a2', body: 'Fixed.'}]}, snapshot), '8s');
  assert.ok(f.rows().some(row => row.text.includes('Done · 8s')));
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

test('a resume refreshes the original card in a cached prefix', () => {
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
  assert.deepEqual(headers.map(row => row.action!.foldId), ['a1']);
  assert.notEqual(headers[0]!.text, original.text);
  assert.match(headers[0]!.text, /Running.*Stop/);
});
