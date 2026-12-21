import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import type {Message} from '../src/runtime/contracts.js';
import {DIRECTOR_ID} from '../src/runtime/director-id.js';
import {messageFrame} from '../src/runtime/message-frame.js';
import {echoesHistory} from '../src/tui/panels/echoes-history.js';
import {turnHeaderId} from '../src/tui/timeline/fold-id.js';
import {buildStageRows, stageScrollerIndex} from '../src/tui/timeline/stage.js';
import type {ScrollerRound} from '../src/tui/timeline/scroller-geometry.js';

function msg(overrides: Partial<Message> & Pick<Message, 'id' | 'ownerId' | 'role' | 'text'>): Message {
  return {
    sessionId: 'echoes-s',
    ...overrides,
  };
}

function round(index: number, headerMessageId: string, prompt = ''): ScrollerRound {
  return {
    index,
    startRow: index * 4,
    endRow: index * 4 + 3,
    headerMessageId,
    prompt,
    durationMs: 0,
  };
}

test('echoesHistory projects real stageScrollerIndex Director timeline newest-first', () => {
  const store = new RuntimeStore();
  const t1 = 1_760_000_001_000;
  const t2 = 1_760_000_002_000;
  const t3 = 1_760_000_003_000;

  store.activities.create({
    sessionId: 'echoes-s',
    activityId: 'dir-1',
    ownerId: DIRECTOR_ID,
    kind: 'director',
    title: 'Round 1',
    status: 'completed',
    stage: 'Completed',
    detail: 'Done',
    inputKind: 'human',
    startedAt: t1,
    finishedAt: t1 + 100,
  });
  const u1 = store.message('echoes-s', DIRECTOR_ID, 'user', 'First line\nSecond line verbatim', {
    activityId: 'dir-1',
    source: 'direct',
    inputKind: 'human',
    time: t1,
  });
  store.message('echoes-s', DIRECTOR_ID, 'assistant', 'SECRET_THINKING', {
    activityId: 'dir-1',
    kind: 'thinking',
    time: t1 + 10,
  });
  store.message('echoes-s', DIRECTOR_ID, 'assistant', 'SECRET_TOOL_OUTPUT', {
    activityId: 'dir-1',
    kind: 'tool',
    time: t1 + 20,
  });
  store.message('echoes-s', 'system', 'system', 'SECRET_SYSTEM', {time: t1 + 30});
  store.message('echoes-s', DIRECTOR_ID, 'notice', 'SECRET_NOTICE', {time: t1 + 40});
  store.message('echoes-s', DIRECTOR_ID, 'assistant', 'Visible answer one.\n\n<synopsis title="Alpha title">\nSummary one.\n</synopsis>', {
    activityId: 'dir-1',
    time: t1 + 50,
  });

  // Round 2 without synopsis (title falls back to first line of prompt).
  store.activities.create({
    sessionId: 'echoes-s',
    activityId: 'dir-2',
    ownerId: DIRECTOR_ID,
    kind: 'director',
    title: 'Round 2',
    status: 'completed',
    stage: 'Completed',
    detail: 'Done',
    inputKind: 'human',
    startedAt: t2,
    finishedAt: t2 + 100,
  });
  const u2 = store.message('echoes-s', DIRECTOR_ID, 'user', 'Check config\nwith details', {
    activityId: 'dir-2',
    source: 'direct',
    inputKind: 'human',
    time: t2,
  });
  store.message('echoes-s', DIRECTOR_ID, 'assistant', 'Config looks good.', {
    activityId: 'dir-2',
    time: t2 + 10,
  });

  // Round 3 with interrupted attempt then final answer + synopsis-only follow-up.
  store.activities.create({
    sessionId: 'echoes-s',
    activityId: 'dir-3',
    ownerId: DIRECTOR_ID,
    kind: 'director',
    title: 'Round 3',
    status: 'completed',
    stage: 'Completed',
    detail: 'Done',
    inputKind: 'human',
    startedAt: t3,
    finishedAt: t3 + 100,
  });
  const u3 = store.message('echoes-s', DIRECTOR_ID, 'user', 'Fix retry', {
    activityId: 'dir-3',
    source: 'direct',
    inputKind: 'human',
    time: t3,
  });
  store.message('echoes-s', DIRECTOR_ID, 'assistant', 'A finding before tools.', {activityId: 'dir-3', time: t3 + 5});
  const a3Drop = store.message('echoes-s', DIRECTOR_ID, 'assistant', 'Half broken sentence', {
    activityId: 'dir-3',
    time: t3 + 10,
  });
  store.updateMessage(a3Drop, {droppedByAttempt: 'step-retry'});
  store.message('echoes-s', DIRECTOR_ID, 'assistant', 'Retry fixed cleanly.', {
    activityId: 'dir-3',
    time: t3 + 20,
  });
  store.message('echoes-s', DIRECTOR_ID, 'assistant', '<synopsis title="Retry fix">\nReplaced partial attempt.\n</synopsis>', {
    activityId: 'dir-3',
    time: t3 + 30,
  });

  const snapshot = store.getSnapshot();
  const rows = buildStageRows(snapshot, 'echoes-s', DIRECTOR_ID, 90, {}, null);
  const index = stageScrollerIndex(rows);
  assert.ok(index, 'stageScrollerIndex should be built alongside buildStageRows');
  assert.equal(index.rounds.length, 3);

  const visible = messageFrame(snapshot).visible('echoes-s').list();
  const entries = echoesHistory(index.rounds, visible, DIRECTOR_ID);

  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map(e => e.number), [3, 2, 1]);
  assert.deepEqual(entries.map(e => e.headerId), [turnHeaderId(u3), turnHeaderId(u2), turnHeaderId(u1)]);

  // Newest round: final answer + follow-up synopsis, dropped half-sentence excluded.
  assert.equal(entries[0]!.title, 'Retry fix');
  assert.equal(entries[0]!.prompt, 'Fix retry');
  assert.equal(entries[0]!.answer, 'A finding before tools.\n\nRetry fixed cleanly.');
  assert.equal(entries[0]!.summary, 'Replaced partial attempt.');
  assert.equal(entries[0]!.owner, DIRECTOR_ID);
  assert.equal(entries[0]!.time, t3);
  assert.equal(entries[0]!.interrupted, undefined);

  // Middle round: fallback title from first line of prompt.
  assert.equal(entries[1]!.title, 'Check config');
  assert.equal(entries[1]!.prompt, 'Check config\nwith details');
  assert.equal(entries[1]!.answer, 'Config looks good.');
  assert.equal(entries[1]!.summary, '');
  assert.equal(entries[1]!.interrupted, undefined);

  // Oldest round: verbatim multiline prompt, synopsis stripped from answer, no leaks.
  assert.equal(entries[2]!.title, 'Alpha title');
  assert.equal(entries[2]!.prompt, 'First line\nSecond line verbatim');
  assert.equal(entries[2]!.answer, 'Visible answer one.');
  assert.equal(entries[2]!.summary, 'Summary one.');
  for (const entry of entries) {
    const joined = `${entry.title}\n${entry.prompt}\n${entry.answer}\n${entry.summary}`;
    assert.ok(!joined.includes('SECRET_'));
    assert.ok(!joined.includes('<synopsis'));
    assert.ok(!joined.includes('Half broken sentence'));
  }
});

test('echoesHistory projects actor window dispatch round from real stageScrollerIndex and strips protocol scaffolding', () => {
  const store = new RuntimeStore();
  const t1 = 1_760_000_010_000;
  store.activities.create({
    sessionId: 'echoes-s',
    activityId: 'act-techne-1',
    ownerId: 'techne',
    parentActivityId: 'root',
    kind: 'actor',
    title: 'Implement parser',
    status: 'completed',
    stage: 'Completed',
    detail: 'Done',
    inputKind: 'director',
    startedAt: t1,
    finishedAt: t1 + 100,
  });

  const rawBrief = [
    'Implement the echoes reader.',
    '',
    '[Teammates on this task right now; do not repeat]',
    '- kalon: busy',
    'Use ListActors for the current state.',
    '',
    'Brief',
    'You own (may change):',
    '- src/tui/panels/echoes-history.ts',
    'Acceptance:',
    '- Read-only projection',
    '',
    'Plan context:',
    'node: p1',
  ].join('\n');

  const d1 = store.message('echoes-s', 'techne', 'user', rawBrief, {
    activityId: 'act-techne-1',
    source: DIRECTOR_ID,
    inputKind: 'director',
    time: t1,
  });
  store.message('echoes-s', 'techne', 'user', '[Message from kalon · note]\nHIDDEN_PEER_COLLAB', {
    activityId: 'act-techne-1',
    source: 'kalon',
    inputKind: 'collaboration',
    time: t1 + 20,
  });
  store.message('echoes-s', 'kalon', 'assistant', 'HIDDEN_OTHER_MEMBER', {time: t1 + 30});
  store.message('echoes-s', 'techne', 'assistant', 'Implemented echoesHistory.\n\n<synopsis title="Echoes reader">\nAdded read-only echoes history.\n</synopsis>', {
    activityId: 'act-techne-1',
    time: t1 + 50,
  });

  const snapshot = store.getSnapshot();
  const rows = buildStageRows(snapshot, 'echoes-s', 'techne', 90, {}, null);
  const index = stageScrollerIndex(rows);
  assert.ok(index);
  assert.equal(index.rounds.length, 1);

  const visible = messageFrame(snapshot).visible('echoes-s', 'techne').list();
  const entries = echoesHistory(index.rounds, visible, 'techne');

  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.headerId, d1);
  assert.equal(entries[0]!.owner, 'techne');
  assert.equal(entries[0]!.title, 'Echoes reader');
  assert.equal(entries[0]!.summary, 'Added read-only echoes history.');
  assert.equal(entries[0]!.answer, 'Implemented echoesHistory.');
  assert.equal(entries[0]!.assignment, true);
  assert.ok(entries[0]!.prompt.includes('Implement the echoes reader.'));
  assert.ok(entries[0]!.prompt.includes('Acceptance:\n- Read-only projection'));
  assert.ok(!entries[0]!.prompt.includes('Teammates on this task'));
  assert.ok(!entries[0]!.prompt.includes('Plan context:'));
  assert.ok(!entries[0]!.prompt.includes('You own (may change):'));
  assert.ok(!entries[0]!.answer.includes('HIDDEN_'));
});

test('echoesHistory blocks cross-member messages, same-id collisions, and marks unrecovered dropped attempts interrupted', () => {
  const messages: Message[] = [
    // Foreign member message sharing the same ID as a Director round anchor must NOT match.
    msg({id: 'shared-1', ownerId: 'kalon', role: 'user', source: 'direct', text: 'KALON_PROMPT'}),
    msg({id: 'shared-1-ans', ownerId: 'kalon', role: 'assistant', text: 'KALON_ANSWER'}),
    // Owner's own message with the same ID.
    msg({id: 'shared-1', ownerId: DIRECTOR_ID, role: 'user', source: 'direct', time: 1000, text: 'OWNER_PROMPT'}),
    // Cross-member assistant message sitting inside owner's round must be ignored.
    msg({id: 'foreign-mid', ownerId: 'kalon', role: 'assistant', text: 'KALON_LEAK'}),
    msg({id: 'owner-steer', ownerId: DIRECTOR_ID, role: 'user', source: 'steered', text: 'steered note'}),
    msg({id: 'owner-ans-1', ownerId: DIRECTOR_ID, role: 'assistant', text: 'OWNER_ANSWER'}),
    // Foreign-only round header must be skipped entirely.
    msg({id: 'kalon-only', ownerId: 'kalon', role: 'user', source: 'direct', text: 'NEVER_SHOWN'}),
    // Second owner round where only a dropped attempt exists (no final reply).
    msg({id: 'u-drop', ownerId: DIRECTOR_ID, role: 'user', source: 'direct', time: 2000, text: 'Drop test'}),
    msg({id: 'a-only-drop', ownerId: DIRECTOR_ID, role: 'assistant', droppedByAttempt: 'step-2', text: 'FAILED_HALF'}),
  ];

  const rounds: ScrollerRound[] = [
    round(0, turnHeaderId('shared-1'), 'stale prompt'),
    round(1, turnHeaderId('kalon-only'), 'NEVER_SHOWN'),
    round(2, turnHeaderId('u-drop'), 'Drop test'),
  ];

  const entries = echoesHistory(rounds, messages, DIRECTOR_ID);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map(e => e.headerId), [turnHeaderId('u-drop'), turnHeaderId('shared-1')]);
  assert.deepEqual(entries.map(e => e.number), [3, 1]);

  assert.equal(entries[0]!.prompt, 'Drop test');
  assert.equal(entries[0]!.answer, '');
  assert.equal(entries[0]!.interrupted, true);
  assert.equal(entries[0]!.title, 'Drop test');

  assert.equal(entries[1]!.prompt, 'OWNER_PROMPT');
  assert.equal(entries[1]!.answer, 'OWNER_ANSWER');
  assert.equal(entries[1]!.interrupted, undefined);
  assert.equal(entries[1]!.title, 'OWNER_PROMPT');

  const blob = JSON.stringify(entries);
  assert.ok(!blob.includes('KALON_'));
  assert.ok(!blob.includes('NEVER_SHOWN'));
  assert.ok(!blob.includes('FAILED_HALF'));
});

test('echoesHistory ignores wake batches, actor reports, notice attachments, and handles empty input', () => {
  const messages: Message[] = [
    msg({id: 'wake-1', ownerId: 'techne', role: 'user', source: 'kalon', inputKind: 'actor', text: '[Event e1; done; source kalon]\nSECRET_WAKE'}),
    msg({id: 'rep-1', ownerId: 'techne', role: 'user', source: 'kalon', inputKind: 'actor', text: '[Report from kalon · task]\nSECRET_REPORT'}),
    msg({id: 'not-1', ownerId: 'techne', role: 'user', source: DIRECTOR_ID, notice: {kind: 'shell', label: 'Shell · done'}, text: 'SECRET_NOTICE'}),
  ];
  const rounds = [round(0, 'wake-1', 'wake'), round(1, 'rep-1', 'rep'), round(2, 'not-1', 'notice')];

  assert.deepEqual(echoesHistory(rounds, messages, 'techne'), []);
  assert.deepEqual(echoesHistory([], messages, 'techne'), []);
  assert.deepEqual(echoesHistory(rounds, [], 'techne'), []);
});
