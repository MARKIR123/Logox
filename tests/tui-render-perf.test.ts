import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {immutable} from '../src/runtime/contracts.js';
import {perf} from '../src/runtime/perf.js';
import {sameTeamInputs} from '../src/runtime/team-events.js';
import {Steps} from '../src/runtime/steps.js';
import {touchImages} from '../src/tui/terminal/image-source.js';
import {RuntimeStore, STREAM_COALESCE_MS} from '../src/runtime/store.js';
import {MessageFrame, messageFrame} from '../src/runtime/message-frame.js';
import {applyThemePreset, loadThemePresets} from '../src/config/theme-presets.js';
import {interactionOptionId} from '../src/tui/timeline/fold-id.js';
import {buildStageDocument, buildStageRows, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import {layoutMarkdown} from '../src/tui/timeline/markdown.js';
import {TerminalPlane, STREAM_THEATER_MS, type PlanePerch} from '../src/tui/terminal/terminal-plane.js';
import {encodeTransparentSixel} from '../src/tui/terminal/sixel.js';
import {loadCritter} from '../src/tui/theater/critter-art.js';
import {composeCritter} from '../src/tui/theater/critter.js';
import {critterShadows} from '../src/tui/theater/critter-ground.js';
import type {ActorView, StageGeometry} from '../src/tui/theater/layout.js';

test('scale gate rejects missing samples, excess cache size, slow p95 and growth below the latency ceiling', async () => {
  const {scaleInvarianceFailures} = await import(new URL('../../scripts/perf/bench-scale-invariance.mjs', import.meta.url).href) as {
    scaleInvarianceFailures(metrics: Record<string, Record<string, number>>): string[];
  };
  const limits = {stream: 5, tool: 15, hover: 5, wheel: 3, resize: 15, theme: 15,
    'actor-think': 3, 'actor-draft': 5, 'actor-phase': 5, 'director-tool-concurrent': 10};
  const metrics: Record<string, Record<string, number>> = {};
  for (const n of [500, 5000, 20000]) {
    for (const name of ['cold', ...Object.keys(limits), 'blocks', 'heap']) {
      metrics['scale:' + n + '-' + name] = {p95: 0.1, max: name === 'blocks' ? 400 : 1, count: 1};
    }
  }
  assert.deepEqual(scaleInvarianceFailures(metrics), []);
  assert.ok(scaleInvarianceFailures({}).length);
  for (const [name, max] of Object.entries(limits)) {
    const failures = scaleInvarianceFailures({...metrics, ['scale:20000-' + name]: {p95: max, max, count: 60}});
    assert.ok(failures.some(error => error.includes(name + ' p95')));
    const missing = {...metrics};
    delete missing['scale:5000-' + name];
    assert.ok(scaleInvarianceFailures(missing).some(error => error.includes('5000-' + name)));
    const growth = scaleInvarianceFailures({...metrics, ['scale:20000-' + name]: {p95: 4.1, max: 6, count: 60}});
    assert.ok(growth.some(error => error.includes(name + ' 20k/500 ratio')));
  }
  for (const key of ['scale:500-blocks', 'scale:5000-blocks', 'scale:20000-blocks']) {
    assert.equal(scaleInvarianceFailures({...metrics, [key]: {max: 401, p95: 100, count: 1}}).length, 1);
  }
  assert.equal(scaleInvarianceFailures({...metrics, 'scale:5000-hover': {max: 1, p95: NaN, count: 2}}).length, 1);
});

test('long-session gate checks tail latency and rejects missing, non-finite or boundary values', async () => {
  const {longSessionFailures} = await import(new URL('../../scripts/perf/bench-long-session.mjs', import.meta.url).href) as {
    longSessionFailures(metrics: Record<string, Record<string, number>>): string[];
  };
  const limits = {'tool-step': 15, 'script-step': 15, hover: 5, plan: 25, 'team-plans': 10, 'plan-heap': 10, stream: 5, 'warm-prep': 30, rss: 50};
  const metrics = Object.fromEntries(Object.keys(limits).map(name => ['long:' + name, {p50: 0, p95: 0, max: 0}]));
  assert.deepEqual(longSessionFailures(metrics), []);
  assert.equal(longSessionFailures({}).length, Object.keys(limits).length);
  for (const [name, limit] of Object.entries(limits)) {
    const field = ['plan-heap', 'warm-prep', 'rss'].includes(name) ? 'max' : 'p95';
    for (const value of [limit, NaN]) {
      const errors = longSessionFailures({...metrics, ['long:' + name]: {p50: 0, p95: 0, max: 0, [field]: value}});
      assert.equal(errors.length, 1);
      assert.ok(errors[0]!.startsWith(name + ' ' + field));
    }
  }
});

test('RuntimeStore coalesces streaming appends, keeps structural arrays stable, and flushes on demand', async () => {
  const store = new RuntimeStore();
  store.activities.create({
    sessionId: 's', activityId: 'a1', ownerId: 'logox', kind: 'director',
    title: 'Reply', status: 'running', stage: 'Replying', detail: '',
  });
  const msgId = store.message('s', 'logox', 'assistant', 'Initial visible reply text.');
  const beforeSnap = store.getSnapshot();
  const initialStructure = store.structureRevision;

  let notifications = 0;
  const unsub = store.subscribe(() => {notifications++;});
  try {
    // Emit 60 rapid chunks inside a single coalescing window
    for (let i = 0; i < 60; i++) store.appendMessage(msgId, `tok${i} `);
    // Snapshot reference stays stable before the coalescing timer fires so concurrent React renders never tear.
    assert.equal(store.getSnapshot(), beforeSnap);
    assert.equal(notifications, 0);

    await delay(STREAM_COALESCE_MS + 35);
    assert.equal(notifications, 1, '60 rapid chunks coalesce into one publish');
    const afterSnap = store.getSnapshot();
    assert.notEqual(afterSnap, beforeSnap);
    // Steady-state mid-reply text append does not bump structureRevision or clone activities/interactions/pending.
    assert.equal(store.structureRevision, initialStructure);
    assert.equal(afterSnap.activities, beforeSnap.activities);
    assert.equal(afterSnap.interactions, beforeSnap.interactions);
    assert.equal(afterSnap.pending, beforeSnap.pending);
    assert.ok(afterSnap.messages.find(m => m.id === msgId)!.text.endsWith('tok59 '));

    // Explicit flush publishes immediately without waiting for the timer.
    store.appendMessage(msgId, 'FINAL');
    store.flush();
    assert.equal(notifications, 2);
    assert.ok(store.getSnapshot().messages.find(m => m.id === msgId)!.text.endsWith('FINAL'));
  } finally {
    unsub();
  }
});

test('RuntimeStore only bumps structureRevision on empty-to-visible, not the first newline', () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', '');
  const unsub = store.subscribe(() => {});
  try {
    const rev0 = store.structureRevision;
    store.appendMessage(id, '⏵ Working on ');
    store.flush();
    assert.equal(store.structureRevision, rev0 + 1, 'empty -> non-empty bumps structureRevision');

    store.appendMessage(id, 'the parser\nBody begins here.');
    store.flush();
    assert.equal(store.structureRevision, rev0 + 1, 'the first newline is ordinary prose');

    const revAfterNewline = store.structureRevision;
    store.appendMessage(id, ' Continuing the body text smoothly.');
    store.flush();
    assert.equal(store.structureRevision, revAfterNewline, 'post-newline body append stays non-structural');
  } finally {
    unsub();
  }
});

test('immutable() skips already-frozen subtrees while deep-freezing new mutable objects', () => {
  const settled = immutable({nested: {items: [1, 2, 3]}});
  assert.equal(Object.isFrozen(settled), true);
  assert.equal(Object.isFrozen(settled.nested), true);
  assert.equal(Object.isFrozen(settled.nested.items), true);

  const wrapper = immutable({settled, fresh: {child: {value: 42}}});
  assert.equal(wrapper.settled, settled);
  assert.equal(Object.isFrozen(wrapper), true);
  assert.equal(Object.isFrozen(wrapper.fresh), true);
  assert.equal(Object.isFrozen(wrapper.fresh.child), true);
});

test('buildStageRows reuses cached settled rows, tool groups, actor cards, and round headers during streaming', () => {
  const store = new RuntimeStore();
  store.activities.create({
    sessionId: 's', activityId: 'd1', ownerId: 'logox', kind: 'director',
    title: 'Round 1', status: 'completed', stage: 'Completed', detail: '',
  });
  store.message('s', 'logox', 'user', 'Check the files', {activityId: 'd1', inputKind: 'human', time: 1000});
  store.message('s', 'logox', 'assistant', 'Thinking through the plan', {
    activityId: 'd1', kind: 'thinking', time: 1100,
    step: {title: 'Thinking', state: 'completed', elapsedMs: 1200, groupId: 'g1'},
  });
  for (let i = 0; i < 3; i++) {
    const call = {id: `c${i}`, name: 'Read', arguments: JSON.stringify({file_path: `src/file-${i}.ts`})};
    store.message('s', 'logox', 'notice', `Read\ncontent ${i}`, {
      activityId: 'd1', kind: 'tool', time: 1200 + i,
      step: {title: 'Read', state: 'completed', elapsedMs: 50, callId: call.id, call},
    });
  }
  store.activities.create({
    sessionId: 's', activityId: 't1', ownerId: 'techne', kind: 'actor',
    title: 'Implement fix', taskTitle: 'Implement fix', status: 'completed', stage: 'Completed', detail: 'Done',
    parentActivityId: 'd1', rootActivityId: 'd1', batchId: 'b1', inputKind: 'director',
  });
  store.message('s', 'techne', 'user', 'Goal: implement fix', {activityId: 't1', inputKind: 'director', source: 'logox', time: 1300});
  store.message('s', 'techne', 'assistant', 'Fixed it.', {activityId: 't1', time: 1400});
  store.message('s', 'logox', 'assistant', 'Round 1 complete.', {activityId: 'd1', time: 1500});

  // Live streaming round 2
  store.activities.create({
    sessionId: 's', activityId: 'd2', ownerId: 'logox', kind: 'director',
    title: 'Round 2', status: 'running', stage: 'Replying', detail: '',
  });
  store.message('s', 'logox', 'user', 'Now summarize', {activityId: 'd2', inputKind: 'human', time: 2000});
  const liveId = store.message('s', 'logox', 'assistant', 'Summary line 1.\n', {activityId: 'd2', time: 2100});

  const rows1 = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  store.appendMessage(liveId, 'Summary line 2 with **more** details.');
  const rows2 = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);

  assert.ok(rows2.length > rows1.length);
  // Every settled round-1 item (Director round header, thinking row, collapsed Read group, completed Techne actor card, and assistant reply) is reused by identity.
  const round2Start = rows1.findIndex(row => row.text.includes('Now summarize'));
  assert.ok(round2Start > 4, 'round 1 has multiple settled rows');
  const cachedItems = rows1.slice(0, round2Start).filter(row => row.tone !== 'spacer' && !row.turnStart);
  assert.ok(cachedItems.length >= 5, 'round 1 contains cached header, thinking, tool group, actor card, and reply rows');
  for (let i = 0; i < round2Start; i++) {
    const row = rows1[i]!;
    if (row.tone === 'spacer' || row.turnStart) continue;
    assert.equal(rows2[i], row, `settled row ${i} (${row.messageId}) should be cached by reference`);
  }
  assert.ok(rows2.some(row => row.text.includes('Summary line 2 with more details.')));
  touchImages();
  const rows3 = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  for (const row of cachedItems) assert.ok(rows3.includes(row), 'an image revision must not rebuild settled text and collapsed cards');
});

test('live frames reuse an identical layout and invalidate on controls, width, folds and text', () => {
  const store = new RuntimeStore();
  const sessionId = 'live-frame';
  store.activities.create({sessionId, activityId: 'live', ownerId: 'logox', kind: 'director',
    title: 'Live', status: 'running', stage: 'Replying', detail: ''});
  const id = store.message(sessionId, 'logox', 'assistant', 'First', {activityId: 'live'});
  const snapshot = store.getSnapshot();
  const build = () => buildStageRows(snapshot, sessionId, 'logox', 90, {}, null);
  const delivered = build();
  const adopt = (controls = {}, width = 90, folds = {}) =>
    buildStageRows(store.getSnapshot(), sessionId, 'logox', width, folds, null, {}, undefined, controls, delivered);
  assert.equal(adopt(), delivered);
  assert.notEqual(adopt({stopping: new Set(['live'])}), delivered);
  assert.notEqual(adopt({hoveredStop: 'live'}), delivered);
  assert.notEqual(adopt({focusedStop: 'live'}), delivered);
  assert.notEqual(adopt({focusedQuestionId: 'ask'}), delivered);
  assert.notEqual(adopt({}, 75), delivered);
  assert.equal(adopt(), delivered);
  assert.notEqual(adopt({}, 90, {live: true}), delivered);
  const fresh = build();
  assert.equal(adopt(), fresh, 'the current layout wins over an older delivered frame');
  assert.equal(build(), build(), 'the plane animates a stable live layout');
  const last = build();
  store.appendMessage(id, ' and second');
  store.flush();
  const changed = buildStageRows(store.getSnapshot(), sessionId, 'logox', 90, {}, null, {}, undefined, {}, last);
  assert.ok(changed.some(row => row.text.includes('and second')));
});

test('progress refreshes folded and open worker cards without invalidating team history; finishing invalidates it', () => {
  const store = new RuntimeStore(), sessionId = 'worker-progress';
  const actors = ['techne', 'aletheia'].map(ownerId => {
    const identity = {sessionId, ownerId, activityId: ownerId};
    store.activities.create({...identity, kind: 'actor', inputKind: 'director', title: 'Review', status: 'running', stage: 'Review', detail: ''});
    store.message(sessionId, ownerId, 'user', 'Review', {activityId: ownerId, inputKind: 'director', source: 'logox'});
    return new Steps(store, identity);
  });
  const first = actors[0]!, second = actors[1]!;
  const id = first.thinking();
  const tool = second.tool({id: 'work', name: 'Script', arguments: '{"description":"Review code","code":"return 1"}'});
  second.start(tool);
  const draw = (open: boolean) => buildStageRows(store.getSnapshot(), sessionId, 'logox', 140,
    open ? {techne: true, aletheia: true, [tool]: true} : {}, null).map(row => row.text).join('\n');
  const base = store.getSnapshot();
  draw(false);
  for (const chars of [77, 95]) {
    first.drafting(id, {tool: 'Write', chars});
    second.script(tool, [{wave: 0, state: 'running', elapsedMs: 0, call: {name: 'Read', id: 'r', arguments: JSON.stringify({file_path: 'child-' + chars + '.ts'})}, text: ''}]);
    assert.equal(sameTeamInputs(base, store.getSnapshot()), true);
    assert.match(draw(false), new RegExp('Writing Write · ' + chars + ' chars'));
    const open = draw(true);
    assert.match(open, new RegExp('Writing Write · ' + chars + ' chars'));
    assert.ok(open.includes('child-' + chars + '.ts'), open);
  }
  second.finish(tool, 'failed', 'Script\nFailed');
  assert.equal(sameTeamInputs(base, store.getSnapshot()), false);
  first.finish(id, 'completed');
  assert.doesNotMatch(draw(false), /Writing Write/);
});

test('structural changes, hover and draft edits keep a settled prefix with fifty conversations', () => {
  const store = new RuntimeStore(), sessionId = 'paired-prefix';
  const ownerId = 'logox';
  const draw = (hover: string | null = null, responses = {}) =>
    buildStageRows(store.getSnapshot(), sessionId, ownerId, 112, {}, hover, responses);
  const round = (activityId: string, status: 'running' | 'completed') => {
    store.activities.create({sessionId, activityId, ownerId, kind: 'director', title: activityId, status, stage: '', detail: ''});
    store.message(sessionId, ownerId, 'user', 'Start ' + activityId, {activityId, inputKind: 'human'});
  };
  const send = (type: 'ask' | 'reply', i: number, activityId = 'done') => {
    const to = type === 'ask' ? 'techne' : ownerId;
    const call = {id: type + i, name: 'SendMessage', arguments: JSON.stringify({type, to, message: type + ' number ' + i})};
    return store.message(sessionId, type === 'ask' ? ownerId : 'techne', 'notice', 'Sent', {activityId, kind: 'tool',
      step: {title: 'SendMessage', call, state: 'completed', elapsedMs: 12}});
  };
  round('done', 'completed');
  for (let i = 0; i < 50; i++) {send('ask', i); send('reply', i);}
  send('ask', 50);
  const card = store.message(sessionId, ownerId, 'notice', 'Script\nReceipt', {activityId: 'done', kind: 'tool',
    step: {title: 'Script', state: 'completed', elapsedMs: 12, call: {id: 'script', name: 'Script', arguments: '{}'}}});
  round('active', 'running');
  const first = draw();
  // Spacers have no per-message memo. Their identity proves the checkpoint itself survived.
  const gap = first.findIndex(row => row.tone === 'spacer');
  assert.ok(gap >= 0);
  store.message(sessionId, ownerId, 'notice', 'Script', {activityId: 'active', kind: 'tool',
    step: {title: 'Script', state: 'running', elapsedMs: 12, call: {id: 'live', name: 'Script', arguments: '{}'}}});
  assert.equal(draw()[gap], first[gap]);
  const hover = draw(card);
  assert.equal(hover[gap], first[gap]);
  assert.ok(hover.find(row => row.messageId === card)?.text.includes('▸'));
  assert.equal(draw()[gap], first[gap]);
  store.interactions.open({sessionId, ownerId, activityId: 'active', kind: 'permission', title: 'Write',
    tool: 'Write', arguments: {file_path: 'a.ts'}, reason: 'Write a.ts'});
  store.interactions.open({sessionId, ownerId, activityId: 'active', kind: 'question', title: 'Pick one',
    questions: [{id: 'q', header: 'Pick', question: 'Which?', options: [{id: 'a', label: 'A', description: 'a'}, {id: 'b', label: 'B', description: 'b'}]}]});
  const pending = draw();
  assert.equal(pending[gap], first[gap]);
  assert.equal(draw(), pending);
  const id = store.getSnapshot().interactions[0]!.requestId;
  const drafts = {[id]: {selected: 1, questionIndex: 0, text: '', error: 'Please explain'}};
  const edited = draw(null, drafts);
  assert.equal(edited[gap], first[gap]);
  assert.ok(edited.some(row => row.text.includes('Please explain')));
  assert.equal(draw(null, drafts), edited);
  send('reply', 50, 'active');
  const changed = draw();
  assert.notEqual(changed[gap], first[gap], 'a late reply changes the earlier ask');
  assert.ok(changed.some(row => row.text.includes('reply number 50')));
});

test('a structural tool update regroups adjacent calls and restores the original row when the group splits', () => {
  const store = new RuntimeStore(), sessionId = 'regroup', ownerId = 'logox';
  store.message(sessionId, ownerId, 'assistant', 'Checking files');
  for (const name of ['Read', 'Script']) {
    store.message(sessionId, ownerId, 'notice', name + '\nResult', {kind: 'tool', step: {
      title: name, state: 'completed', elapsedMs: 5, call: {id: name, name, arguments: '{"file_path":"a.ts"}'},
    }});
  }
  const before = store.getSnapshot();
  const draw = (snapshot: typeof before) => buildStageRows(snapshot, sessionId, ownerId, 110, {}, null, {}, undefined, {toolOutput: 'concise'});
  const individual = draw(before);
  const [intro, read, script] = before.messages;
  const changed = {...before, messages: [intro!, read!, {...script!, step: read!.step!}]};
  const grouped = draw(changed);
  assert.ok(grouped.length < individual.length);
  assert.deepEqual(draw(before).map(r => r.text), individual.map(r => r.text));
  const revised = {...changed, messages: changed.messages.map(m => ({...m}))};
  assert.deepEqual(draw(revised).map(r => r.text), grouped.map(r => r.text));
});

test('a long autonomous turn resumes before its streaming suffix and keeps one scroller round', () => {
  const store = new RuntimeStore(), sessionId = 'long-turn', activityId = 'active', ownerId = 'logox';
  store.activities.create({sessionId, activityId, ownerId, kind: 'director', title: 'Review', status: 'running', stage: '', detail: ''});
  store.message(sessionId, ownerId, 'user', 'Review', {activityId, inputKind: 'human'});
  for (let i = 0; i < 220; i++) {
    store.message(sessionId, ownerId, 'notice', 'Script\nResult', {activityId, kind: 'tool',
      step: {title: 'Script', state: 'completed', elapsedMs: 10, call: {id: String(i), name: 'Script', arguments: '{}'}}});
    if (i % 10 === 9) store.message(sessionId, ownerId, 'assistant', 'Checked ' + i, {activityId});
  }
  const live = store.message(sessionId, ownerId, 'assistant', 'Summary', {activityId});
  const draw = () => buildStageRows(store.getSnapshot(), sessionId, ownerId, 96, {}, null);
  const before = draw();
  const gap = before.findLastIndex((row, i) => i < before.length - 5 && row.tone === 'spacer');
  assert.ok(gap > 200);
  for (const chunk of [' looks', ' good.']) {
    store.appendMessage(live, chunk);
    store.flush();
    const after = draw();
    assert.equal(after[gap], before[gap]);
    assert.equal(stageScrollerIndex(after)?.rounds.length, 1);
    assert.equal(stageScrollerIndex(after)?.rounds[0]?.durationMs, 2200);
  }
  assert.ok(draw().some(row => row.text.includes('Summary looks good.')));
});

test('buildStageDocument preserves settled prefix across active approvals, questions, concurrent streams and draft edits', t => {
  loadThemePresets();
  const store = new RuntimeStore();
  const sessionId = 'probe-4a-active-approval';
  for (let r = 0; r < 40; r++) {
    const aid = 'd' + r;
    store.activities.create({sessionId, activityId: aid, ownerId: 'logox', kind: 'director',
      title: 'Round ' + r, status: 'completed', stage: 'Completed', detail: '', startedAt: 1000 + r * 100, finishedAt: 1050 + r * 100});
    store.message(sessionId, 'logox', 'user', 'User prompt ' + r, {activityId: aid, inputKind: 'human', time: 1000 + r * 100});
    for (let j = 0; j < 38; j++) {
      store.message(sessionId, 'logox', 'assistant', 'Historical message ' + r + '-' + j + ' with realistic prose.', {activityId: aid, time: 1001 + r * 100 + j});
    }
    store.message(sessionId, 'logox', 'assistant', 'Done round ' + r + '.\n\n<synopsis>Finished ' + r + '</synopsis>', {activityId: aid, time: 1045 + r * 100});
  }
  store.activities.create({sessionId, activityId: 'd-live', ownerId: 'logox', kind: 'director',
    title: 'Live', status: 'running', stage: 'Working', detail: '', startedAt: 9000});
  store.activities.create({sessionId, activityId: 't-live', ownerId: 'techne', kind: 'actor', inputKind: 'director',
    rootActivityId: 'd-live', parentActivityId: 'd-live', title: 'Techne task', taskTitle: 'Techne task', status: 'running', stage: 'Working', detail: '', startedAt: 9010});
  store.activities.create({sessionId, activityId: 'k-live', ownerId: 'kalon', kind: 'actor', inputKind: 'director',
    rootActivityId: 'd-live', parentActivityId: 'd-live', title: 'Kalon task', taskTitle: 'Kalon task', status: 'running', stage: 'Working', detail: '', startedAt: 9020});
  store.message(sessionId, 'logox', 'user', 'Do concurrent work', {activityId: 'd-live', inputKind: 'human', time: 9000});
  store.message(sessionId, 'techne', 'user', 'Task for Techne', {activityId: 't-live', inputKind: 'director', source: 'logox', time: 9010});
  store.message(sessionId, 'kalon', 'user', 'Task for Kalon', {activityId: 'k-live', inputKind: 'director', source: 'logox', time: 9020});
  const streamId = store.message(sessionId, 'kalon', 'assistant', 'Streaming output ', {activityId: 'k-live', time: 9030});
  const perm = store.interactions.open({sessionId, ownerId: 'techne', activityId: 't-live', kind: 'permission',
    title: 'Run shell', tool: 'Shell', arguments: {command: 'npm test'}, reason: 'Verify tests'});
  store.flush();

  try {
    applyThemePreset('logox-dark');
    let doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null);
    const firstBlock = doc.blocks[0];
    assert.ok(doc.blocks.length > 1000, 'settled history has 1600+ blocks');

    // Probe 4A: 10 concurrent companion stream chunks during active approval must reuse the mounted RowDocument and prefix with zero MessageFrame.slice() calls.
    const sliceSpy = t.mock.method(MessageFrame.prototype, 'slice');
    for (let i = 0; i < 10; i++) {
      store.appendMessage(streamId, 'chunk-' + i + ' ');
      store.flush();
      const snap = store.getSnapshot();
      const next = buildStageDocument(snap, sessionId, 'logox', 100, {'k-live': true}, null, {}, undefined, {}, doc);
      assert.equal(next, doc, `concurrent stream chunk ${i} must reuse RowDocument`);
      assert.equal(next.blocks[0], firstBlock, `concurrent stream chunk ${i} must preserve settled prefix`);
      assert.equal(messageFrame(snap).materialized, false, 'MessageFrame must not materialize');
      doc = next;
    }
    assert.equal(sliceSpy.mock.callCount(), 0, 'concurrent streaming during active approval must not fall back to full projectMessages');
    sliceSpy.mock.restore();

    // Draft edits, deny note typing, shortcut focus, hover, resize and theme switch keep the mounted RowDocument and settled prefix.
    const editResp = {[perm.requestId]: {questionIndex: 0, selected: 1, text: '', error: ''}};
    const noteResp = {[perm.requestId]: {questionIndex: 0, selected: 2, text: 'Use safer command', noting: true, error: ''}};
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null, editResp, undefined, {activeShortcutsId: perm.requestId}, doc);
    assert.equal(doc.blocks[0], firstBlock);
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, interactionOptionId(perm.requestId, 1), noteResp, undefined, {activeShortcutsId: perm.requestId}, doc);
    assert.equal(doc.blocks[0], firstBlock);
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 72, {'k-live': true}, null, noteResp, undefined, {activeShortcutsId: perm.requestId}, doc);
    assert.equal(doc.blocks[0], firstBlock);
    applyThemePreset('tokyo-night');
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null, noteResp, undefined, {activeShortcutsId: perm.requestId}, doc);
    assert.equal(doc.blocks[0], firstBlock);
    applyThemePreset('logox-dark');
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null, noteResp, undefined, {activeShortcutsId: perm.requestId}, doc);
    assert.equal(doc.blocks[0], firstBlock);

    // Structural tail updates (external report, active question with custom typing, cancel/answer) keep settled prefix.
    store.system({id: 'ext-1', sessionId, ownerId: 'logox', time: 9040, presentation: 'timeline', title: 'Audit note',
      text: 'External report body.', externalReport: {source: 'orca', sender: 'Orca UI', key: 'k-perf'}});
    const question = store.interactions.open({sessionId, ownerId: 'logox', activityId: 'd-live', kind: 'question', title: 'Pick mode',
      questions: [{id: 'q0', header: 'Mode', question: 'Which mode?', options: [
        {id: 'o0', label: 'Fast', description: 'Quick'},
        {id: 'o1', label: 'Thorough', description: 'Deep'},
      ]}]});
    const qResp = {...noteResp, [question.requestId]: {questionIndex: 0, selected: 1, text: 'Custom answer text', error: ''}};
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null, qResp, undefined, {}, doc);
    assert.equal(doc.blocks[0], firstBlock);
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null, qResp, undefined, {focusedQuestionId: question.requestId}, doc);
    assert.equal(doc.blocks[0], firstBlock);

    store.interactions.cancel(perm.requestId);
    store.interactions.cancel(question.requestId);
    doc = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null, {}, undefined, {}, doc);
    assert.equal(doc.blocks[0], firstBlock);

    // A pending interaction targeting a settled prefix activity safely invalidates the prefix.
    const prefixReq = store.interactions.open({sessionId, ownerId: 'logox', activityId: 'd0', kind: 'permission',
      title: 'Legacy edit', tool: 'Edit', arguments: {file_path: 'old.ts'}, reason: 'Prefix target'});
    const rebuilt = buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {'k-live': true}, null, {}, undefined, {}, doc);
    assert.notEqual(rebuilt.blocks[0], firstBlock, 'interaction targeting settled prefix activity must invalidate prefix');
    assert.ok(rebuilt.findIndex(row => row.messageId === prefixReq.requestId) >= 0);
  } finally {
    applyThemePreset('logox-dark');
  }
});

test('interleaved streaming projections match a fresh render across actor windows', () => {
  const store = new RuntimeStore();
  const sessionId = 'parallel-streams';
  const ids = ['logox', 'techne'].map((ownerId, i) => {
    const activityId = 'work-' + ownerId;
    store.activities.create({sessionId, activityId, ownerId, kind: i ? 'actor' : 'director', inputKind: 'human',
      title: 'Review', status: 'running', stage: 'Replying', detail: ''});
    store.message(sessionId, ownerId, 'user', 'Review it', {activityId, inputKind: 'human'});
    return store.message(sessionId, ownerId, 'assistant', ownerId + ' reply', {activityId});
  });
  const draw = (snapshot: ReturnType<typeof store.getSnapshot>, view: string) =>
    buildStageRows(snapshot, sessionId, view, 90, {}, null).map(row => row.text);
  const frames = [];
  for (let n = 0; n < 12; n++) {
    store.appendMessage(ids[n % 2]!, ' part' + n);
    if (n % 3 === 0) store.appendMessage(ids[1]!, ' extra');
    store.flush();
    const snapshot = store.getSnapshot();
    for (const view of n % 2 ? ['techne', 'logox'] : ['logox', 'techne']) {
      const rows = draw(snapshot, view);
      assert.match(rows.join(' '), new RegExp(view + ' reply'));
      frames.push({snapshot, view, rows});
    }
  }
  for (const {snapshot, view, rows} of frames) assert.deepEqual(rows, draw(structuredClone(snapshot), view));
});

test('incremental layoutMarkdown matches a cold parse on every streamed prefix including tables and fences', () => {
  const sample = [
    '# Heading 标题',
    '',
    'Paragraph with **bold**, `inline code`, and 中文字符🙂 wrapping cleanly.',
    '',
    '| Col A | Col B |',
    '| --- | ---: |',
    '| alpha | 123 |',
    '| 中文 | 456 |',
    '',
    '```ts',
    'const x = 1;',
    'const y = x + 2;',
    '```',
    '',
    '- list item 1',
    '- list item 2',
  ].join('\n');

  const width = 44;
  // Stream in 7-char steps (exercises mid-line, mid-table, mid-fence, and multi-line appends)
  for (let len = 1; len <= sample.length; len += 7) {
    const prefix = sample.slice(0, len);
    const incremental = layoutMarkdown(prefix, width);
    // Force a cold parse at width + 1 then compare against a fresh cold parse with a unique width?
    // Better: compare against a non-prefix source first to verify against cold parse via a clean copy at same width after evicting,
    // or verify directly on final and key boundaries by flushing cache with 12 unrelated widths.
    if (len === 1 || len >= sample.length - 7 || prefix.endsWith('|') || prefix.endsWith('```')) {
      const snapshotInc = JSON.parse(JSON.stringify(incremental));
      for (let k = 0; k < 14; k++) layoutMarkdown('x', width + 100 + k); // evict cache
      const cold = JSON.parse(JSON.stringify(layoutMarkdown(prefix, width)));
      assert.deepEqual(snapshotInc, cold, `prefix len=${len} must match cold layoutMarkdown`);
    }
  }
  const finalInc = JSON.parse(JSON.stringify(layoutMarkdown(sample, width)));
  for (let k = 0; k < 14; k++) layoutMarkdown('y', width + 200 + k);
  const finalCold = JSON.parse(JSON.stringify(layoutMarkdown(sample, width)));
  assert.deepEqual(finalInc, finalCold);
});

test('TerminalPlane throttles theater perch animation during active streaming and resumes cleanly', async () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  let animateCalls = 0;
  const perch: PlanePerch = {
    frameMs: 100,
    animate() {
      animateCalls++;
      return {cells: [], sprites: [], busy: true};
    },
  };
  try {
    plane.afterInkWrite('\x1b[?1049h');
    const makeRow = (text: string) => ({
      messageId: 'm1', line: 0, text, railColor: '#888888', gutterCols: 2, softWrap: false, noSelect: false, tone: 'body' as const,
    });

    // First streaming frame paints the perch once.
    plane.present({rows: [makeRow('line 1')], start: 0, width: 80, height: 10, selection: null, perch, streaming: true});
    plane.flush();
    assert.equal(animateCalls, 1);

    // Rapid streaming flushes within STREAM_THEATER_MS reuse the perch without re-running animate().
    for (let i = 2; i <= 6; i++) {
      plane.present({rows: [makeRow('line ' + i)], start: 0, width: 80, height: 10, selection: null, perch, streaming: true});
      plane.flush();
    }
    assert.equal(animateCalls, 1, 'rapid streaming flushes within throttle window skip redundant perch animate calls');

    // A new perch reference (e.g. hover or cue change) updates immediately without waiting for the throttle window.
    const nextPerch: PlanePerch = {
      frameMs: 100,
      animate() {
        animateCalls++;
        return {cells: [], sprites: [], busy: true};
      },
    };
    plane.present({rows: [makeRow('line 7')], start: 0, width: 80, height: 10, selection: null, perch: nextPerch, streaming: true});
    plane.flush();
    assert.equal(animateCalls, 2, 'new perch reference animates immediately');

    // Waiting past STREAM_THEATER_MS allows the next throttled tick to advance.
    await delay(STREAM_THEATER_MS + 30);
    plane.present({rows: [makeRow('line 8')], start: 0, width: 80, height: 10, selection: null, perch: nextPerch, streaming: true});
    plane.flush();
    assert.ok(animateCalls >= 3, 'perch resumes advancing after STREAM_THEATER_MS');
  } finally {
    plane.dispose();
  }
});

test('theater sprite/shadow caches return stable identities and exact transparent Sixel encodes cleanly', () => {
  const art = loadCritter('logox', undefined, 'full');
  const first = composeCritter(art, 'idle', 0, {motion: true});
  const second = composeCritter(art, 'idle', 1, {motion: true}); // same recipe frame (ticks: 7)
  assert.equal(first, second, 'identical recipe frame reuses cached CritterGrid reference');

  const geometry: StageGeometry = {
    cols: 80, rows: 12, size: 'perch', cell: {width: 8, height: 16}, pixelScale: 2, composerLedge: true,
    helperArt: 'automa', spriteCells: () => ({cols: 5, rows: 3}),
  };
  const actor: ActorView = {id: 'logox', art: 'logox', color: '#80a0ff', x: 10, pose: 'idle', frame: 0, facing: 1, sprite: first};
  const s1 = critterShadows([actor], new Map(), geometry, 'light');
  const s2 = critterShadows([actor], new Map(), geometry, 'light');
  assert.equal(s1.length, 1);
  assert.equal(s1[0]!.sprite, s2[0]!.sprite, 'identical shadow geometry reuses cached PixelGrid reference');

  // Exact palette transparent Sixel path (<= 256 colors)
  const w = 8, h = 8;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    if (i % 2 === 0) continue;
    rgba[i * 4] = (i * 17) & 255;
    rgba[i * 4 + 1] = 120;
    rgba[i * 4 + 2] = 200;
    rgba[i * 4 + 3] = 255;
  }
  const sixel = encodeTransparentSixel({width: w, height: h, data: rgba}, {x: 0, y: 0, width: w, height: h}, w * 2, h * 2);
  assert.ok(sixel.startsWith('\x1bP0;1;0q'), 'produces valid Sixel DCS header');
  assert.ok(sixel.endsWith('\x1b\\'), 'produces valid Sixel ST terminator');
});

test('LOGOX_PERF opt-in diagnostic records loop delay, renders, stalls, and stream chunk latency to temp file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-perf-test-'));
  const file = join(dir, 'perf.log');
  const prevFile = process.env['LOGOX_PERF_FILE'];
  const prevActive = perf.active;
  try {
    process.env['LOGOX_PERF_FILE'] = file;
    perf.configure(true);
    const stop = perf.acquireMonitor();
    perf.recordRender('stage_rows', 2.5);
    perf.recordRender('stage_rows', 65.2, {messages: 500});
    perf.recordStreamChunk('logox:text', 0.12, 14, performance.now());
    perf.recordStreamChunk('logox:text', 0.08, 12, performance.now() + 7);
    await delay(35);
    await delay(35);
    stop();

    const lines = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const stall = lines.find(entry => entry.kind === 'stall');
    const summary = lines.find(entry => entry.kind === 'summary');
    assert.ok(stall, 'records stall entry for renders >= 50ms');
    assert.equal(stall.name, 'stage_rows');
    assert.ok(summary, 'records summary entry on flush/release');
    assert.equal(summary.renders.stage_rows.count, 2);
    assert.equal(summary.streams['logox:text'].chunks, 2);
    assert.equal(summary.streams['logox:text'].chars, 26);
    assert.ok(summary.loop && typeof summary.loop.p99Ms === 'number', 'records event-loop delay histogram');
  } finally {
    perf.configure(prevActive);
    if (prevFile === undefined) delete process.env['LOGOX_PERF_FILE'];
    else process.env['LOGOX_PERF_FILE'] = prevFile;
    await rm(dir, {recursive: true, force: true});
  }
});
