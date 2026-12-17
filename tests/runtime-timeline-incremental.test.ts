import assert from 'node:assert/strict';
import test from 'node:test';
import {RuntimeStore, STREAM_COALESCE_MS} from '../src/runtime/store.js';
import {changedIndices, messageFrame} from '../src/runtime/message-frame.js';
import {projectDelegations} from '../src/runtime/delegations.js';
import {DirectorCloseStream, directorCloses} from '../src/runtime/team-acts.js';
import {TeamStream, teamEvents} from '../src/runtime/team-events.js';
import {buildStageDocument, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import type {RowDocument} from '../src/tui/timeline/row-document.js';
import {viewport} from '../src/tui/timeline/viewport.js';
import {fileChanges, FileChangeStream} from '../src/tui/panels/changes-model.js';
import {recordEdit} from '../src/tools/WriteTool/record.js';

const sessionId = 'incremental', ownerId = 'logox';
const activity = {sessionId, ownerId, activityId: 'active', kind: 'director', status: 'running', title: 'Review', stage: '', detail: ''} as const;

test('20 Hz flushes publish exact immutable indexed reads without materializing 10k-message arrays', () => {
  const store = new RuntimeStore();
  const id = store.batch(() => {
    for (let i = 0; i < 9999; i++) store.message(sessionId, ownerId, i % 10 ? 'assistant' : 'user', 'History ' + i);
    return store.message(sessionId, ownerId, 'assistant', 'Live');
  });
  const before = store.getSnapshot();
  const team = new TeamStream();
  const posts = team.get({sessionId, snapshot: before});
  const doc = buildStageDocument(before, sessionId, ownerId, 96, {}, null);
  const prefix = doc.blocks[0];
  const seen: string[] = [];
  const stop = store.subscribeTo(['messages'], snapshot => seen.push(messageFrame(snapshot).at(-1)!.text));
  let prior = messageFrame(before);
  for (let tick = 1; tick <= 1000 / STREAM_COALESCE_MS; tick++) {
    store.appendMessage(id, '+');
    store.flush();
    const snapshot = store.getSnapshot(), frame = messageFrame(snapshot);
    assert.deepEqual(changedIndices(prior, frame), [9999]);
    assert.equal(frame.byId(id)?.text, 'Live' + '+'.repeat(tick));
    assert.equal(frame.at(0), prior.at(0));
    assert.equal(team.get({sessionId, snapshot}), posts);
    assert.equal(buildStageDocument(snapshot, sessionId, ownerId, 96, {}, null, {}, undefined, {}, doc), doc);
    assert.equal(doc.blocks[0], prefix);
    assert.ok(viewport(doc, 12, null).rows.some(row => row.text.includes(seen.at(-1)!)));
    assert.equal(frame.materialized, false);
    prior = frame;
  }
  stop();
  assert.equal(seen.length, 20);
  assert.equal(before.messages.at(-1)?.text, 'Live');
  assert.equal(store.getSnapshot().messages.at(-1)?.text, seen.at(-1));
  assert.ok(Object.isFrozen(store.getSnapshot().messages));
});

test('settled blocks survive structural changes and match a freshly built document including round offsets', () => {
  const store = new RuntimeStore();
  const first = store.message(sessionId, ownerId, 'user', 'Earlier');
  store.message(sessionId, ownerId, 'assistant', 'Already done.');
  store.activities.create(activity);
  store.message(sessionId, ownerId, 'user', 'Now', {activityId: 'active'});
  const draw = (previous?: RowDocument) => buildStageDocument(store.getSnapshot(), sessionId, ownerId, 90, {}, null, {}, undefined, {}, previous);
  let doc = draw();
  const prefix = doc.blocks[0];
  const cells = (document: RowDocument) => {
    for (let i = 0; i < document.blocks.length; i++) document.blockRows(i);
    return {rows: document.sliceRows(0, document.length).map(row => [row.messageId, row.text, row.tone, row.line]),
      rounds: stageScrollerIndex(document)!.rounds.map(r => [r.startRow, r.endRow, r.prompt, r.synopsis])};
  };
  const compare = () => {
    doc = draw(doc);
    assert.equal(doc.blocks[0], prefix);
    // Use another session key to bypass all projection memoization.
    const snapshot = structuredClone(store.getSnapshot());
    const fresh = buildStageDocument({...snapshot, messages: snapshot.messages.map(m => ({...m, sessionId: 'fresh'})),
      activities: snapshot.activities.map(a => ({...a, sessionId: 'fresh'}))}, 'fresh', ownerId, 90, {}, null);
    assert.deepEqual(cells(doc), cells(fresh));
  };
  const step = {title: 'Read', state: 'running', elapsedMs: 0, call: {id: 'call', name: 'Read', arguments: '{}'}} as const;
  const id = store.message(sessionId, ownerId, 'notice', 'Read', {activityId: 'active', kind: 'tool', step});
  compare();
  store.updateMessage(id, {step: {...step, elapsedMs: 50}});
  compare();
  store.updateMessage(id, {text: 'Read\nDone', step: {...step, state: 'completed'}});
  compare();
  const reply = store.message(sessionId, ownerId, 'assistant', 'Result', {activityId: 'active'});
  compare();
  store.appendMessage(reply, ' text');
  compare();
  store.activities.update(sessionId, 'active', {stage: 'Summarizing'});
  compare();
  store.activities.update(sessionId, 'active', {status: 'completed'});
  compare();
  store.updateMessage(first, {text: 'Edited history'});
  const changed = draw(doc);
  assert.notEqual(changed.blocks[0], prefix);
  assert.ok(cells(changed).rows.some(row => row[1] === 'Edited history'));
});

test('team, file, delegation and close cursors agree with replay after skips, broadcasts, settlement and purge', () => {
  const store = new RuntimeStore(), stream = new TeamStream();
  const files = new FileChangeStream(sessionId), closes = new DirectorCloseStream(sessionId);
  const check = () => {
    const snapshot = store.getSnapshot(), input = {sessionId, snapshot, now: 42};
    assert.deepEqual(stream.get(input), teamEvents(input));
    assert.deepEqual(stream.delegations, projectDelegations(input));
    assert.deepEqual(files.get(messageFrame(snapshot)), fileChanges(snapshot.messages, sessionId));
    assert.deepEqual(closes.get(snapshot.activities), directorCloses(snapshot, sessionId));
  };
  store.activities.create({...activity, startedAt: 10});
  store.message(sessionId, ownerId, 'user', 'Review', {activityId: 'active'});
  check();
  for (const [recipient, time] of [['techne', 6001], ['kalon', 3000], ['aletheia', 6000]] as const) {
    store.message(sessionId, recipient, 'user', '[Message from logox]\nReview', {inputKind: 'collaboration', source: 'logox', time});
    check();
  }
  const step = {title: 'Edit', state: 'completed', elapsedMs: 1} as const;
  const edit = store.message(sessionId, ownerId, 'notice', 'Edit', {kind: 'tool', activityId: 'active',
    step: {...step, facts: {file: recordEdit('a.ts', 'a', [{start: 0, end: 1}], 'b')}}});
  const reply = store.message(sessionId, ownerId, 'assistant', 'Done', {activityId: 'active'});
  check();
  store.updateMessage(edit, {step});
  store.appendMessage(reply, '!');
  store.activities.update(sessionId, 'active', {status: 'completed', finishedAt: 40});
  check();
  store.purgeActivity(sessionId, 'active');
  check();
});
