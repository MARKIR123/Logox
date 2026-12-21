import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {messageFrame} from '../src/runtime/message-frame.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {studioSnapshot, type StudioActor} from '../src/tui/studio/snapshot.js';

const S = 'session-main';
const OTHER = 'session-other';

const ROSTER: readonly StudioActor[] = [
  {id: 'techne', name: 'Techne', color: '#457b9d'},
  {id: 'kalon', name: 'Kalon', color: '#e07a5f'},
];

function addActivity(
  store: RuntimeStore,
  sessionId: string,
  ownerId: string,
  activityId: string,
  overrides: Partial<{
    kind: 'director' | 'actor' | 'anamnesis';
    title: string;
    taskTitle: string;
    status: 'queued' | 'running' | 'waiting_input' | 'paused' | 'completed' | 'failed' | 'cancelled';
    detail: string;
    model: string;
  }> = {},
) {
  store.activities.create({
    sessionId,
    activityId,
    ownerId,
    kind: overrides.kind ?? (ownerId === 'logox' ? 'director' : 'actor'),
    title: overrides.title ?? 'Session task',
    status: 'queued',
    stage: '',
    detail: '',
    ...(overrides.taskTitle ? {taskTitle: overrides.taskTitle} : {}),
    ...(overrides.model
      ? {
          taskModel: {
            initial: {provider: 'openai', model: 'initial-model'},
            actual: {provider: 'openai', model: overrides.model},
            inherited: false,
            switched: true,
            phase: 'ready' as const,
          },
        }
      : {}),
  });
  if (overrides.status && overrides.status !== 'queued') {
    if (overrides.status === 'waiting_input' || overrides.status === 'completed' || overrides.status === 'failed') {
      store.activities.update(sessionId, activityId, {status: 'running'});
    }
    store.activities.update(sessionId, activityId, {
      status: overrides.status,
      ...(overrides.detail !== undefined ? {detail: overrides.detail} : {}),
    });
  } else if (overrides.detail !== undefined) {
    store.activities.update(sessionId, activityId, {detail: overrides.detail});
  }
}

describe('studioSnapshot', () => {
  it('returns project basename only and puts Logox first followed by the real roster without duplicates', () => {
    const store = new RuntimeStore();
    const actors: readonly StudioActor[] = [
      {id: 'techne', name: 'Techne', color: '#457b9d'},
      {id: 'kalon', name: 'Kalon', color: '#e07a5f'},
      {id: 'techne', name: 'Duplicate Techne', color: '#000000'},
    ];

    const snap = studioSnapshot(store, S, actors, 'C:\\work\\Logox');
    assert.equal(snap.project, 'Logox');
    assert.deepEqual(
      snap.members.map(m => m.id),
      ['logox', 'techne', 'kalon'],
    );
    assert.equal(snap.members[0]!.name, 'Logox');
    assert.equal(snap.members[1]!.color, '#457b9d');
    for (const member of snap.members) {
      assert.equal(member.active, false);
      assert.equal(member.status, 'idle');
      assert.equal(member.task, '');
      assert.equal(member.model, '');
    }
    assert.deepEqual(snap.papers, []);
  });

  it('uses explicit Logox roster entry first and tracks real presence, activity title, and model', () => {
    const store = new RuntimeStore();
    const actors: readonly StudioActor[] = [
      {id: 'techne', name: 'Techne', color: '#457b9d'},
      {id: 'logox', name: 'Logox', color: '#112233'},
      {id: 'kalon', name: 'Kalon', color: '#e07a5f'},
    ];

    addActivity(store, S, 'logox', 'act-logox', {
      title: 'Coordinate studio snapshot',
      status: 'running',
      detail: 'Read("src/secret.ts", {"offset": 1})',
      model: 'gpt-5',
    });
    addActivity(store, S, 'techne', 'act-techne', {
      title: 'Fallback title',
      taskTitle: 'Implement snapshot extractor',
      status: 'waiting_input',
      detail: 'Shell("npm test --full")',
      model: 'claude-sonnet',
    });
    addActivity(store, S, 'kalon', 'act-kalon-dream', {
      kind: 'anamnesis',
      title: 'Dreaming recap',
      status: 'running',
    });
    addActivity(store, OTHER, 'kalon', 'act-other-session', {
      title: 'Wrong session task',
      status: 'running',
    });

    const snap = studioSnapshot(store, S, actors, '/workspace/demo/Logox/');
    assert.equal(snap.project, 'Logox');
    assert.deepEqual(
      snap.members.map(m => m.id),
      ['logox', 'techne', 'kalon'],
    );
    assert.equal(snap.members[0]!.color, '#112233');
    assert.equal(snap.members[0]!.active, true);
    assert.equal(snap.members[0]!.status, 'running');
    assert.equal(snap.members[0]!.task, 'Coordinate studio snapshot');
    assert.equal(snap.members[0]!.model, 'gpt-5');
    assert.equal(snap.members[1]!.active, true);
    assert.equal(snap.members[1]!.status, 'waiting_input');
    assert.equal(snap.members[1]!.task, 'Implement snapshot extractor');
    assert.equal(snap.members[1]!.model, 'claude-sonnet');
    assert.equal(snap.members[2]!.active, false);
    assert.equal(snap.members[2]!.status, 'idle');
    assert.equal(snap.members[2]!.task, '');
  });

  it('marks members waiting_input when a pending interaction exists on unfinished work', () => {
    const store = new RuntimeStore();
    addActivity(store, S, 'techne', 'act-techne', {
      title: 'Edit configuration',
      status: 'running',
    });
    store.interactions.open({
      sessionId: S,
      activityId: 'act-techne',
      ownerId: 'techne',
      kind: 'permission',
      title: 'Approve edit',
      tool: 'Edit',
      arguments: {file: 'secret.txt'},
      reason: 'Needs confirmation',
    });

    const snap = studioSnapshot(store, S, ROSTER, '/projects/Logox');
    const techne = snap.members.find(m => m.id === 'techne')!;
    assert.equal(techne.active, true);
    assert.equal(techne.status, 'waiting_input');
    assert.equal(techne.task, 'Edit configuration');
  });

  it('includes real human utterances and assistant replies across views while stripping synopsis, streaming partials, and image binaries', () => {
    const store = new RuntimeStore();
    addActivity(store, S, 'logox', 'act-1', {title: 'Answer question', status: 'completed'});
    addActivity(store, S, 'techne', 'act-2', {title: 'Draft patch', status: 'running'});

    const userId = store.message(S, 'logox', 'user', 'Please summarize the change.\ndata:image/png;base64,AAAA1111BBBB2222', {
      activityId: 'act-1',
      inputKind: 'human',
      time: 100,
    });
    const replyId = store.message(
      S,
      'logox',
      'assistant',
      '# Summary\nHere is the clean answer.\n\n<synopsis title="Done">\nShould not leak.\n</synopsis>',
      {activityId: 'act-1', time: 200},
    );
    const directUserId = store.message(S, 'techne', 'user', 'Focus on snapshot.ts', {
      activityId: 'act-2',
      inputKind: 'human',
      time: 300,
    });
    const liveReplyId = store.message(S, 'techne', 'assistant', 'Working on it now', {
      activityId: 'act-2',
      time: 400,
    });
    store.appendMessage(liveReplyId, '\n<synop');

    const before = studioSnapshot(store, S, ROSTER, '/projects/Logox');
    assert.deepEqual(
      before.papers.map(p => p.id),
      [liveReplyId, directUserId, replyId, userId],
    );
    assert.equal(before.papers[0]!.source, 'Techne reply · live');
    assert.equal(before.papers[0]!.text, 'Working on it now');
    assert.equal(before.papers[1]!.owner, 'user');
    assert.equal(before.papers[1]!.source, 'User prompt · Techne');
    assert.equal(before.papers[2]!.source, 'Logox reply');
    assert.equal(before.papers[2]!.text.includes('synopsis'), false);
    assert.equal(before.papers[2]!.text.includes('Should not leak'), false);
    assert.equal(before.papers[2]!.title, 'Summary');
    assert.equal(before.papers[3]!.source, 'User prompt');
    assert.equal(before.papers[3]!.text, 'Please summarize the change.');

    // Streaming update preserves stable unique ID.
    store.appendMessage(liveReplyId, 'sis title="Tmp">\nDraft\n</synopsis>');
    const after = studioSnapshot(store, S, ROSTER, '/projects/Logox');
    assert.equal(after.papers[0]!.id, liveReplyId);
    assert.equal(after.papers[0]!.text, 'Working on it now');
  });

  it('excludes interrupted, synopsis-only, system, tool, thinking, notice, delegation, and other-session messages', () => {
    const store = new RuntimeStore();
    addActivity(store, S, 'logox', 'act-1', {title: 'Main work', status: 'completed'});

    const keptUser = store.message(S, 'logox', 'user', 'Real question', {
      activityId: 'act-1',
      inputKind: 'human',
      time: 10,
    });
    store.message(OTHER, 'logox', 'user', 'Other session prompt', {inputKind: 'human', time: 20});
    store.message(S, 'logox', 'system', 'System event', {time: 30});
    store.message(S, 'logox', 'notice', 'Notice text', {time: 40});
    store.message(S, 'logox', 'user', 'Prosoche check details', {
      notice: {kind: 'prosoche', label: 'Prosoche · Techne'},
      time: 50,
    });
    store.message(S, 'logox', 'assistant', 'Internal reasoning', {kind: 'thinking', time: 60});
    store.message(S, 'logox', 'assistant', 'Tool output payload', {
      kind: 'tool',
      step: {
        title: 'Read file.ts',
        call: {id: 'c1', name: 'Read', arguments: JSON.stringify({path: 'file.ts'})},
        state: 'completed',
        elapsedMs: 12,
      },
      time: 70,
    });
    const interruptedId = store.message(S, 'logox', 'assistant', 'Interrupted partial answer', {
      time: 80,
    });
    store.updateMessage(interruptedId, {droppedByAttempt: 'attempt-2'});
    store.message(S, 'logox', 'assistant', '<synopsis title="Only">\nRecap only.\n</synopsis>', {
      activityId: 'act-1',
      time: 90,
    });
    store.message(S, 'techne', 'user', 'Delegated task brief', {
      inputKind: 'director',
      source: 'logox',
      time: 100,
    });
    store.message(S, 'logox', 'user', '[Report from techne · Done]\nFinished task', {
      inputKind: 'actor',
      source: 'techne',
      reportOf: 'act-techne',
      time: 110,
    });
    store.message(S, 'techne', 'user', '[Message from kalon · Note]\nHi', {
      inputKind: 'collaboration',
      source: 'kalon',
      time: 120,
    });
    store.message(S, 'logox', 'user', '[Event e1; report; source techne; activity a1; root r1]\nWake', {
      inputKind: 'actor',
      source: 'techne',
      time: 130,
    });
    const keptReply = store.message(S, 'logox', 'assistant', 'Real final answer', {
      activityId: 'act-1',
      time: 140,
    });

    const snap = studioSnapshot(store, S, ROSTER, '/projects/Logox');
    assert.deepEqual(
      snap.papers.map(p => p.id),
      [keptReply, keptUser],
    );
  });

  it('caps per-paper length, total paper text budget, and tail scan without materializing full history', () => {
    const store = new RuntimeStore();
    store.batch(() => {
      for (let i = 0; i < 2000; i++) {
        store.message(S, 'logox', 'user', `Historical prompt #${i} ` + 'x'.repeat(i === 1999 ? 4100 : 7200), {
          inputKind: 'human',
          time: i + 1,
        });
      }
    });

    const snap = studioSnapshot(store, S, ROSTER, '/projects/Logox');
    assert.equal(messageFrame(store.getSnapshot()).materialized, false);
    assert.ok(snap.papers.length > 0 && snap.papers.length <= 16);

    let total = 0;
    for (const paper of snap.papers) {
      assert.ok(paper.text.length <= 6000, `paper too long: ${paper.text.length}`);
      total += paper.text.length;
    }
    assert.ok(total <= 32000, `total too large: ${total}`);
    assert.equal(snap.papers[0]!.text, 'Historical prompt #1999 ' + 'x'.repeat(4100));
    assert.match(snap.papers[1]!.source, /excerpt/);
    assert.equal(snap.papers[0]!.text.startsWith('Historical prompt #1999 '), true);
    assert.equal(new Set(snap.papers.map(p => p.id)).size, snap.papers.length);
  });
});
