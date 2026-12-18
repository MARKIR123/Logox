import assert from 'node:assert/strict';
import test from 'node:test';
import {RuntimeStore, STREAM_COALESCE_MS} from '../src/runtime/store.js';
import {changedIndices, messageFrame} from '../src/runtime/message-frame.js';
import {projectDelegations} from '../src/runtime/delegations.js';
import {DirectorCloseStream, directorCloses} from '../src/runtime/team-acts.js';
import {TeamStream, teamEvents, sameTeamInputs} from '../src/runtime/team-events.js';
import {Steps} from '../src/runtime/steps.js';
import {cast} from '../src/actors/ensemble.js';
import {actorStyleResolver} from '../src/tui/appearance/actor-style.js';
import {stageFacts} from '../src/tui/theater/facts.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {buildStageDocument, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import type {RowDocument} from '../src/tui/timeline/row-document.js';
import {viewport} from '../src/tui/timeline/viewport.js';
import {fileChanges, FileChangeStream} from '../src/tui/panels/changes-model.js';
import {recordEdit} from '../src/tools/WriteTool/record.js';

const sessionId = 'incremental', ownerId = 'logox';
const activity = {sessionId, ownerId, activityId: 'active', kind: 'director', status: 'running', title: 'Review', stage: '', detail: ''} as const;

const companion = {...activity, ownerId: 'techne', activityId: 'work', kind: 'actor', rootActivityId: 'active', inputKind: 'director'} as const;

test('roster identity, team dependencies and repeated phase publication are independent of live progress', t => {
  t.mock.method(Date, 'now', () => 1800000000000);
  const store = new RuntimeStore(), team = new TeamStream(), styles = actorStyleResolver();
  store.activities.create({...companion, after: ['prior'], actorDispatch: {dispatcher: ownerId, order: 1}});
  const steps = new Steps(store, companion);
  const thought = steps.thinking();
  const definitions = Object.entries(cast).map(([id, role]) => ({id, ...role}));
  const before = store.getSnapshot(), roles = styles(definitions, before.activities);
  const events = team.get({snapshot: before, sessionId});
  steps.phase('model');
  assert.equal(store.getSnapshot(), before);
  for (const phase of ['tool', 'retry', 'model'] as const) {
    if (phase === 'retry') steps.reconnecting({attempt: 1, max: 3});
    else steps.phase(phase);
    const snapshot = store.getSnapshot();
    assert.equal(styles([...definitions], snapshot.activities), roles);
    assert.ok(sameTeamInputs(before, snapshot));
    assert.equal(team.get({snapshot, sessionId}), events);
    assert.equal(team.computed, 1);
    assert.deepEqual(team.delegations, projectDelegations({snapshot, sessionId}));
  }
  store.activities.update(sessionId, 'work', {phase: 'model', retrySince: 42});
  steps.phase('model');
  assert.equal(store.getSnapshot().activities[0]!.retrySince, undefined);
  steps.drafting(thought, {tool: 'Edit', target: 'file.ts', chars: 585});
  const draft = store.getSnapshot();
  assert.match(stageFacts(draft, sessionId, events, roles).actors.techne!.label!, /585 chars/);
  assert.equal(messageFrame(draft).materialized, false);
  store.activities.update(sessionId, 'work', {stage: 'Adjusting'});
  assert.ok(!sameTeamInputs(before, store.getSnapshot()));
  team.get({sessionId, snapshot: store.getSnapshot()});
  assert.equal(team.computed, 2);
  store.activities.create({...companion, ownerId: 'retired', activityId: 'other'});
  const past = styles(definitions, store.getSnapshot().activities);
  assert.notEqual(past, roles);
  assert.equal(past.retired?.title, 'Past role');
  store.activities.update(sessionId, 'other', {phase: 'tool'});
  assert.equal(styles(definitions, store.getSnapshot().activities), past);
  store.purgeActivity(sessionId, 'other');
  assert.deepEqual(styles(definitions, store.getSnapshot().activities), roles);
});

function concurrentSession(id: string) {
  const store = new RuntimeStore();
  const send = (activityId: string, type: 'ask' | 'reply', message: string) => {
    const [from, to] = type === 'ask' ? [ownerId, 'techne'] : ['techne', ownerId];
    return store.message(id, from, 'notice', 'Sent', {activityId, kind: 'tool', step: {
      title: 'SendMessage', state: 'completed', elapsedMs: 1,
      call: {id: message, name: 'SendMessage', arguments: JSON.stringify({to, type, message})}}});
  };
  const delivery = (activityId: string, text: string) => store.message(id, ownerId, 'user', '[Message from techne]\n' + text,
    {activityId, source: 'techne', inputKind: 'collaboration'});
  const check = (activityId: string, event: string) => store.message(id, ownerId, 'user',
    '[Event ' + event + '; collaboration; source prosoche]\nCheck progress', {activityId, inputKind: 'collaboration',
      source: 'prosoche', notice: {kind: 'prosoche', label: 'Check ' + event}});
  const launch = (activityId: string) => store.message(id, ownerId, 'notice', 'Shell', {activityId, kind: 'tool', step: {
    title: 'Shell', state: 'completed', elapsedMs: 0, call: {name: 'Shell', id: activityId, arguments: '{"command":"npm test"}'},
    facts: {command: {jobId: 'job-1', state: 'running'}}}});
  const receipt = (launchId: string) => store.message(id, ownerId, 'user', 'Exit details', {activityId: 'active',
    inputKind: 'collaboration', source: 'runtime', notice: {kind: 'shell', label: 'Shell · job-1 finished', launchId, jobId: 'job-1'}});
  store.activities.create({...activity, sessionId: id, activityId: 'old', status: 'completed'});
  store.activities.create({...companion, sessionId: id, activityId: 'past', status: 'completed', rootActivityId: 'old'});
  store.message(id, ownerId, 'user', 'Review history', {activityId: 'old', inputKind: 'human'});
  send('old', 'ask', 'Old question');
  send('past', 'reply', 'Old answer');
  delivery('old', 'Old answer');
  check('old', 'earlier');
  launch('old');
  const begin = () => {
    store.activities.create({...activity, sessionId: id});
    store.activities.create({...companion, sessionId: id});
    store.message(id, ownerId, 'user', 'Review current files', {activityId: 'active', inputKind: 'human'});
    store.message(id, 'techne', 'user', 'Read the file', {activityId: 'work', inputKind: 'director'});
  };
  let doc: RowDocument | undefined;
  let iteration = 0;
  const compare = (folds: Record<string, boolean> = {}, width = 108) => {
    const snapshot = store.getSnapshot();
    doc = buildStageDocument(snapshot, id, ownerId, width, folds, null, {}, undefined, {}, doc);
    // A new session key ensures even the projection and pairing start cold.
    const cold = id + '-replay-' + iteration++;
    const fresh = buildStageDocument({...snapshot, messages: snapshot.messages.map(m => ({...m, sessionId: cold})),
      activities: snapshot.activities.map(a => ({...a, sessionId: cold}))}, cold, ownerId, width, folds, null);
    const rows = (d: RowDocument) => d.blocks.flatMap((_, i) => d.blockRows(i));
    const actual = rows(doc), expected = rows(fresh);
    assert.deepEqual(actual.map((row, i) => encodeRow(row, i, null, width)), expected.map((row, i) => encodeRow(row, i, null, width)));
    const rounds = (d: RowDocument) => stageScrollerIndex(d)!.rounds.map(r => [r.startRow, r.endRow, r.prompt, r.synopsis]);
    assert.deepEqual(rounds(doc), rounds(fresh));
    return doc;
  };
  return {store, send, delivery, check, launch, receipt, begin, compare};
}

test('folded and open companion cards patch only their own rows amid concurrent sends, reports and tools', t => {
  t.mock.method(Date, 'now', () => 1800000000000);
  const id = 'live-cards';
  const {store, send, delivery, check, launch, receipt, begin, compare} = concurrentSession(id);
  begin();
  send('active', 'ask', 'New question');
  send('work', 'reply', 'New answer');
  delivery('active', 'New answer');
  const steps = new Steps(store, {...companion, sessionId: id});
  const thought = steps.thinking();
  const doc = compare(), prefix = doc.blocks[0], index = doc.blockFor('work')!;
  const card = doc.blockRows(index), revision = doc.revision;
  const append = (value: string) => {store.appendMessage(thought, value); store.flush();};
  append('Inspecting exports.');
  assert.equal(compare(), doc);
  assert.equal(doc.revision, revision);
  assert.equal(doc.blockRows(index), card);
  const draft = (chars: number) => steps.drafting(thought, {tool: 'Edit', target: 'file.ts', chars});
  draft(585);
  assert.equal(compare(), doc);
  assert.equal(doc.revision, revision + 1);
  assert.match(doc.blockRows(index).map(r => r.text).join(' '), /585 chars/);
  steps.phase('tool');
  assert.equal(compare(), doc);
  assert.equal(doc.revision, revision + 2);
  store.activities.update(id, 'work', {stage: 'Adjusting', detail: 'Retrying'});
  assert.equal(compare(), doc);
  const local = () => assert.equal(compare().blocks[0], prefix);
  store.message(id, ownerId, 'user', '[Report from techne · Review]\nFinished review.',
    {activityId: 'active', inputKind: 'collaboration', source: 'techne', reportOf: 'past'});
  local();
  check('active', 'earlier');
  check('active', 'new');
  local();
  launch('active');
  receipt('active');
  receipt('unrelated');
  local();
  const open = {work: true, [thought]: true};
  const unfolded = compare(open);
  append(' More details.');
  assert.equal(compare(open), unfolded);
  assert.ok(unfolded.blockRows(unfolded.blockFor('work')!).some(row => row.text.includes('More details')));
  draft(788);
  assert.equal(compare(open), unfolded);
  const script = steps.tool({id: 's', name: 'Script', arguments: '{"description":"Inspect","code":"return 1"}'});
  steps.start(script);
  const running = compare(open);
  store.updateMessage(script, {step: {...steps.get(script), script: [{call: {id: 'child', name: 'Read', arguments: '{}'},
    state: 'completed', text: 'ok', elapsedMs: 1}]}});
  assert.equal(compare(open), running);
  let seed = 9049;
  let folds: Record<string, boolean> = open;
  for (let i = 0; i < 45; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    switch (seed % 7) {
      case 0: append(' next'); break;
      case 1: draft(800 + i); break;
      case 2: steps.phase(i % 2 ? 'tool' : 'model'); break;
      case 3: folds = folds === open ? {} : open; break;
      case 4: store.message(id, ownerId, 'notice', 'Read', {activityId: 'active', kind: 'tool', step: {
        title: 'Read', state: 'completed', elapsedMs: 1, call: {name: 'Read', id: 'read' + i, arguments: '{}'}}}); break;
      case 5: check('active', 'event' + i % 3); break;
      case 6: send('active', 'ask', 'Q' + i); send('work', 'reply', 'A' + i); delivery('active', 'A' + i); break;
    }
    compare(folds);
  }
  store.purgeActivity(id, 'work');
  compare();
});

test('concurrent summaries and retry labels survive a later round, reflow and rematerialization', t => {
  t.mock.method(Date, 'now', () => 1800000000000);
  const id = 'overlap';
  const {store, begin, compare} = concurrentSession(id);
  begin();
  store.activities.create({...companion, activityId: 'review', ownerId: 'kalon', sessionId: id});
  const thought = (activityId: string, owner: string) => store.message(id, owner, 'assistant', '', {activityId, kind: 'thinking',
    reasoningSource: 'summary', step: {title: 'Thinking', groupId: activityId, state: 'running', elapsedMs: 0, runningSince: Date.now()}});
  const first = thought('work', 'techne'), second = thought('review', 'kalon');
  const doc = compare(), prefix = doc.blocks[0];
  store.appendMessage(first, '# Reading exports\n');
  store.appendMessage(second, '# Checking names\n');
  store.flush();
  assert.equal(compare(), doc);
  assert.ok(doc.blockRows(doc.blockFor('work')!).some(row => row.text.includes('Reading exports')));
  const retry = {phase: 'retry', retrySince: Date.now(), retry: {provider: 'server', attempt: 1, max: 4}} as const;
  store.activities.update(id, 'work', retry);
  assert.equal(compare(), doc);
  doc.clearMaterialized();
  assert.equal(compare({}, 76), doc);
  compare();
  for (const prompt of ['Keep going', 'Review again']) {
    store.message(id, ownerId, 'user', prompt, {inputKind: 'human'});
    assert.equal(compare().blocks[0], prefix);
  }
  store.activities.update(id, 'review', retry);
  compare();
  store.activities.update(id, 'review', {phase: 'model'});
  compare();
});

test('late answers, deliveries, Shell receipts and outage endings invalidate the exact affected history', () => {
  for (const action of ['reply', 'delivery', 'shell', 'outage', 'rewrite']) {
    const id = 'boundary-' + action;
    const {store, send, delivery, receipt, begin, compare} = concurrentSession(id);
    const question = send('old', 'ask', 'Late question');
    if (action === 'delivery') send('past', 'reply', 'Late answer');
    if (action === 'outage') store.message(id, ownerId, 'system', 'Waiting', {networkNotice: {kind: 'outage_wait', provider: 'test', waitMs: 2000}});
    begin();
    const first = compare().blocks[0];
    if (action === 'reply') send('work', 'reply', 'Late answer');
    if (action === 'delivery') delivery('active', 'Late answer');
    if (action === 'shell') receipt('old');
    if (action === 'outage') store.message(id, ownerId, 'system', 'Recovered', {networkNotice: {kind: 'outage_ended'}});
    if (action === 'rewrite') store.updateMessage(question, {text: 'Rewritten'});
    assert.notEqual(compare().blocks[0], first, action);
  }
});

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
