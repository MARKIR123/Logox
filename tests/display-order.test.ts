import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {faultFoldId, resultId} from '../src/tui/timeline/fold-id.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {clickTimeline} from '../src/tui/timeline/timeline-click.js';
import {actionAt, hoveredCardAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {userLabel} from '../src/config/user-profile.js';
import {rowText} from './tool-fixture.js';

const texts = (rows: readonly SceneRow[]) => rows.map(rowText).map(text => text.replace(/\s+$/, ''));
const count = (rows: readonly SceneRow[], needle: string) => texts(rows).filter(text => text.includes(needle)).length;

interface Options {readonly kind?: 'director' | 'human' | 'collaboration'; readonly opening?: string}
/** One Techne activity opened by `kind`, with one tool call, as the runtime stores it. */
function fixture(options: Options = {}) {
  const store = new RuntimeStore();
  const kind = options.kind ?? 'director';
  store.activities.create({sessionId: 's', activityId: 'ta', ownerId: 'techne', kind: 'actor', title: 'Pelican', taskTitle: 'Pelican', status: 'running', stage: 'x', detail: '', startedAt: 1000, inputKind: kind});
  store.message('s', 'techne', 'user', options.opening ?? (kind === 'collaboration' ? '[Message from kalon · Anchor group]\nKalon here, art is ready.' : 'Build the pelican.'),
    {activityId: 'ta', inputKind: kind, source: kind === 'human' ? 'direct' : kind === 'director' ? 'logox' : 'kalon'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'ta', ownerId: 'techne'});
  let n = 0;
  const call = (name: string, args: Record<string, unknown>, state: 'completed' | 'failed' = 'completed', auto?: 'approved' | 'denied') => {
    const id = steps.tool({id: 'c' + n++, name, arguments: JSON.stringify(args)});
    steps.start(id);
    if (auto) steps.autoReview(id, {decision: auto, reason: 'Checked.'});
    steps.finish(id, state, state === 'failed' ? name + '\nboom' : name + '\nok');
    return id;
  };
  const end = (status: 'completed' | 'failed' | 'cancelled', detail = '') => store.activities.update('s', 'ta', {status, ...(detail ? {detail} : {}), finishedAt: 13000});
  const view = (who: string, folds: Record<string, boolean> = {}) => buildStageRows(store.getSnapshot(), 's', who, 100, folds, null);
  return {store, steps, call, end, view};
}

// 1. the user's header names only the sender
test('user message header is `❯ <user>` with no recipient, in the Director and in an actor window', () => {
  const f = fixture();
  f.store.message('s', 'logox', 'user', 'Hello Logox', {inputKind: 'human', source: 'direct'});
  f.store.message('s', 'techne', 'user', 'Hello Techne', {activityId: 'ta', inputKind: 'human', source: 'direct'});
  for (const view of ['logox', 'techne']) {
    const lines = texts(f.view(view)), at = lines.findIndex(text => text.trim() === userLabel());
    assert.ok(lines.every(text => !/ · (logox|techne|direct)\b/i.test(text)), view + '\n' + lines.join('\n'));
    assert.ok(at >= 0, view + ' has the bare user header\n' + lines.join('\n'));
  }
});

// 2. how an activity started decides how its opening input shows
test('a folded Logox brief opens the actor card without repeating Kalon before thinking and tools', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'art', ownerId: 'kalon', kind: 'actor', title: 'Pelican', taskTitle: 'Pelican', status: 'running', stage: '', detail: '', inputKind: 'director',
    acceptance: ['wheels turn', 'no gaps'], ownedFiles: ['src/art.svg']});
  const brief = store.message('s', 'kalon', 'user', 'Draw the **wheels**.\n\nPlan context:\n1 Pelican <- your task', {activityId: 'art', inputKind: 'director', source: 'logox'});
  const steps = new Steps(store, {sessionId: 's', ownerId: 'kalon', activityId: 'art'});
  const thought = steps.thinking();
  store.appendMessage(thought, 'Checking files.');
  steps.finish(thought, 'completed');
  const tool = steps.tool({id: 'c1', name: 'Read', arguments: '{"file_path":"art.svg"}'});
  steps.start(tool);
  const view = (who: string, folds: Record<string, boolean>) => buildStageRows(store.getSnapshot(), 's', who, 100, folds, brief + '-more');
  const folded = view('logox', {[brief + '-more']: true});
  assert.ok(folded.some(row => row.messageId === 'art'));
  assert.equal(count(folded, 'Logox · Pelican'), 0);
  assert.equal(count(folded, 'wheels'), 0);
  const open = view('logox', {art: true});
  const card = open.findIndex(row => row.action?.kind === 'actor_summary');
  const header = open[card + 1]!;
  assert.equal(header.messageId, brief, texts(open).join('\n'));
  assert.match(rowText(header), /^│ » Assignment · from Logox · 2 checks · owns art\.svg ▸/, 'the assignment row carries what the title does not');
  const title = open[card]!;
  assert.match(rowText(title), /^✧ Kalon · Pelican/);
  const printed = (index: number) => encodeRow(open[index]!, index, null, 100).replace(/\x1b\[[\d;]*m/g, '');
  assert.match(printed(card), /^│ ✧ Kalon/);
  assert.match(printed(card + 1), /^│ │ » Assignment/);
  assert.ok(printed(card + 1).indexOf('»') > printed(card).indexOf('✧'), 'the assignment row sits inside the card rail, with the work it starts');
  assert.equal(header.action?.foldId, brief + '-more');
  assert.ok(!header.hits?.some(hit => hit.action.kind === 'actor_summary' && hit.startCol < header.gutterCols + header.text.trimEnd().length && hit.endCol > header.gutterCols), 'the card toggle never covers the row text (only its blank tint)');
  assert.equal(count(open.slice(card), 'Kalon'), 1);
  assert.equal(count(open, 'wheels'), 0);
  assert.equal(open[card + 2]?.messageId, thought);
  assert.equal(open[card + 3]?.messageId, tool);
  for (const who of ['kalon', 'logox']) {
    const rows = view(who, {art: true, [brief + '-more']: true});
    assert.equal(count(rows, 'Draw the wheels.'), 1);
    assert.equal(count(rows, 'Plan context'), 0);
    // The recipient reads the brief as a chat message from Logox; in Logox's own timeline it is the card's assignment row.
    assert.equal(count(rows, 'Logox · Pelican'), who === 'kalon' ? 1 : 0);
    assert.equal(count(rows, 'Assignment · from Logox'), who === 'kalon' ? 0 : 1);
    if (who === 'kalon') {
      const index = rows.findIndex(row => row.messageId === thought);
      assert.equal(rows[index - 1]!.text.trim(), 'Kalon');
      assert.ok(index > rows.findIndex(row => row.messageId === brief + '-body'));
    }
  }
});

test('a human opening is a chat message in the actor window', () => {
  const typed = fixture({kind: 'human', opening: 'Please build the pelican.'});
  // A round the person started with the actor has no card in the Director timeline; the actor's window shows their chat block once, no Task brief.
  assert.equal(count(typed.view('logox', {ta: true}), 'Please build the pelican.'), 0, 'no card in the Director timeline');
  const rows = typed.view('techne', {}), lines = texts(rows);
  assert.equal(count(rows, 'Logox · Pelican'), 0, lines.join('\n'));
  assert.equal(count(rows, 'Please build the pelican.'), 1, 'drawn once');
  assert.ok(lines.some(text => text.trim() === userLabel()), lines.join('\n'));
});

test('a peer message that started the round is the peer\'s chat block with the real sender, never `peer`, and never also a Task card', () => {
  const f = fixture({kind: 'collaboration'});
  const rows = f.view('logox', {ta: true}), lines = texts(rows);
  assert.equal(count(rows, 'Logox · Pelican'), 0, lines.join('\n'));
  // A short message reads whole under its `Sender → Recipient` header, once.
  const head = lines.findIndex(text => /^✧ Kalon → Techne · Anchor group$/.test(text.trim()));
  assert.ok(head >= 0, lines.join('\n'));
  assert.equal(count(rows, 'Kalon here, art is ready.'), 1);
  assert.ok(!lines.some(text => /\bpeer\b/.test(text)), lines.join('\n'));
});

test('a runtime notice that started the round is its `◌` row, in the card and in the actor window', () => {
  const f = fixture({kind: 'collaboration', opening: '[Event e1; collaboration; source prosoche]\nCheck on Techne.'});
  f.store.message('s', 'techne', 'user', 'Prosoche notice body', {activityId: 'ta', inputKind: 'collaboration', source: 'prosoche', notice: {kind: 'prosoche', label: 'Prosoche · Techne 12m'}});
  for (const [view, folds] of [['logox', {ta: true}], ['techne', {}]] as const) {
    const rows = f.view(view, folds);
    assert.equal(count(rows, '◌ Prosoche · Techne 12m'), 1, view + '\n' + texts(rows).join('\n'));
    assert.equal(count(rows, 'Logox · Pelican'), 0);
  }
});

test('a runtime notice does not claim the actor opening before a peer message', () => {
  const {store, steps, view} = fixture();
  const thought = steps.thinking();
  store.appendMessage(thought, 'Checking inputs.');
  store.message('s', 'techne', 'user', 'Status update', {activityId: 'ta', inputKind: 'collaboration',
    source: 'prosoche', notice: {kind: 'prosoche', label: 'Check progress'}});
  const peer = store.message('s', 'techne', 'user', '[Message from kalon · Art ready]\nNew art.',
    {activityId: 'ta', inputKind: 'collaboration', source: 'kalon'});
  for (const window of ['techne', 'logox']) {
    const rows = view(window, {ta: true, [peer + '-more']: true, [thought]: true});
    const body = rows.findIndex(row => row.text.includes('New art.'));
    const summary = rows.findIndex(row => row.messageId === thought);
    assert.ok(body >= 0 && summary > body, texts(rows).join('\n'));
    assert.equal(rows[summary - 1]?.text.trim(), window === 'techne' ? 'Techne' : '');
    assert.ok(rows[summary + 1]?.text.includes('Checking inputs.'));
  }
});

// 3. peer blocks sit at the card header's level
test('inside a card a peer block breaks out to the header column with its own rail, and the actor\'s speaker header resumes', () => {
  const f = fixture({kind: 'director'});
  f.call('Read', {file_path: 'a.ts'});
  f.store.message('s', 'techne', 'user', '[Message from kalon · Anchor group]\nKalon here, art is ready.', {activityId: 'ta', inputKind: 'collaboration', source: 'kalon'});
  f.call('Shell', {command: 'echo done'});
  const rows = f.view('logox', {ta: true}), lines = texts(rows);
  const header = lines.findIndex(text => text.startsWith('⊞ Techne ·')), peer = lines.findIndex(text => text.startsWith('✧ Kalon'));
  assert.ok(peer > header, lines.join('\n'));
  assert.ok(lines[peer + 1]!.startsWith('│ Kalon here'), 'the body hangs under the peer header in the same column\n' + lines.join('\n'));
  assert.equal(lines[peer + 2]!.trim(), '', 'a blank row sets the two speakers apart');
  assert.equal(lines[peer + 3]!.trim(), '⊞ Techne', 'the actor resumes with its own header at the same level');
  assert.ok(lines[peer + 4]!.startsWith('│ ▮ Shell'), lines.join('\n'));
  // The peer's rail is the sender's colour, not the actor's.
  const rail = (row: SceneRow) => row.segments?.find(segment => segment.text === '│ ')?.color;
  assert.notEqual(rail(rows[peer + 1]!), rail(rows[peer + 4]!), 'sender rail differs from the actor rail');
  // Inside the card, text answers with its own controls or not at all; only the blank tint beside it folds the card.
  for (const index of [peer, peer + 1, peer + 3]) {
    const row = rows[index]!;
    assert.ok(!row.hits?.some(hit => hit.action.kind === 'actor_summary' && hit.startCol < row.gutterCols + row.text.trimEnd().length && hit.endCol > row.gutterCols), 'row ' + index + ' text does not fold the card');
  }
});

test('the person\'s steered words break out the same way', () => {
  const f = fixture({kind: 'director'});
  f.call('Read', {file_path: 'a.ts'});
  f.store.message('s', 'techne', 'user', 'Also cover the tests.', {activityId: 'ta', inputKind: 'human', source: 'steered'});
  f.call('Shell', {command: 'echo done'});
  const lines = texts(f.view('logox', {ta: true})), at = lines.findIndex(text => text.startsWith('❯ ' + userLabel()));
  assert.ok(at > 0, lines.join('\n'));
  assert.ok(lines[at + 1]!.startsWith('│ Also cover the tests.'), 'the person\'s words always show whole');
  assert.equal(lines[at + 2]!.trim(), '', 'a blank row sets the two speakers apart');
  assert.equal(lines[at + 3]!.trim(), '⊞ Techne');
});

// 4. corner rows in time order
test('a tool row\'s approval decision hangs above its result', () => {
  const f = fixture();
  const id = f.call('Shell', {command: 'rm x'}, 'failed', 'approved');
  for (const [view, folds] of [['techne', {[id]: true}], ['techne', {}], ['logox', {ta: true}]] as const) {
    const lines = texts(f.view(view, folds)), auto = lines.findIndex(text => text.includes('⎿ Auto-approved')), error = lines.findIndex(text => text.includes('⎿ Error'));
    assert.ok(auto > 0 && error > auto, view + '\n' + lines.join('\n'));
    assert.equal(lines.filter(text => text.includes('Auto-approved')).length, 1);
  }
  const clean = fixture(), ok = clean.call('Shell', {command: 'ls'}, 'completed', 'approved');
  const lines = texts(clean.view('techne', {[ok]: true}));
  assert.equal(lines.filter(text => text.includes('Auto-approved')).length, 1);
});

// 5. result placement of an open card
test('an open ended card carries its result in the header; none at the bottom', () => {
  const f = fixture();
  f.call('Read', {file_path: 'a.ts'});
  f.end('completed');
  const open = texts(f.view('logox', {ta: true}));
  assert.ok(/^⊞ Techne · Pelican ▾\s+1 tool use · 12s$/.test(open.find(text => text.startsWith('⊞ Techne'))!), open.join('\n'));
  assert.ok(!open.some(text => text.includes('⎿ Done')));
  const folded = texts(f.view('logox'));
  assert.ok(folded.some(text => text.includes('⎿ Done · 1 tool use · 12s')) && !/Completed/.test(folded.join('\n')));
});

test('an open failed card: `Failed` in the header, the reason corner closes the card where its rail ends, still expandable', () => {
  const f = fixture();
  f.call('Read', {file_path: 'a.ts'});
  f.end('failed', 'Failure reason: provider quota exhausted\nsecond line of detail');
  const rows = f.view('logox', {ta: true}), lines = texts(rows);
  assert.ok(/Pelican ▾\s+Failed$/.test(lines.find(text => text.startsWith('⊞ Techne'))!), lines.join('\n'));
  const head = lines.findIndex(text => text.startsWith('⊞ Techne'));
  const corner = lines.findIndex(text => text.includes('⎿ Failed · provider quota exhausted'));
  assert.ok(corner > lines.findIndex(text => text.includes('Read')), 'the corner comes after the body\n' + lines.join('\n'));
  assert.ok(lines.slice(head + 1, corner).every(text => text.startsWith('│')), 'the rail runs unbroken from the header to the corner\n' + lines.join('\n'));
  assert.equal(lines.filter(text => text.includes('⎿ Failed')).length, 1, 'drawn once');
  const open = texts(f.view('logox', {ta: true, [faultFoldId(resultId('ta'))]: true}));
  assert.ok(open.some(text => text.includes('second line of detail')), open.join('\n'));
  const color = rows[head]!.segments!.find(segment => segment.text.includes('Failed'))?.color;
  assert.ok(color, 'the status segment has a colour');
});

// 6. anamnesis
function harvested(options: {owner: string; activityId: string; detail?: string}) {
  const f = fixture();
  f.call('Read', {file_path: 'a.ts'});
  f.end('completed');
  f.store.activities.create({sessionId: 's', activityId: 'h1', ownerId: 'anamnesis', kind: 'anamnesis', title: 'Anamnesis', status: 'completed', createdAt: 5000, stage: options.owner === 'techne' ? 'Techne: Saved 2 memories' : 'Recap line',
    detail: options.detail ?? 'Remembered in this project\'s memory\n• one (pointer): first\n• two (pointer): second', harvest: {activityId: options.activityId, ownerId: options.owner, kind: options.owner === 'techne' ? 'dream' : 'recap'}});
  return f;
}

test('a companion\'s harvest is a corner under its activity\'s card in the Director timeline, expandable, and a block of its own window only', () => {
  const f = harvested({owner: 'techne', activityId: 'ta'});
  for (const open of [false, true]) {
    const lines = texts(f.view('logox', {ta: open}));
    assert.equal(lines.filter(text => text.includes('Anamnesis')).length, 1, lines.join('\n'));
    assert.ok(lines.some(text => text.includes('⎿ Anamnesis · dream · Saved 2 memories')), lines.join('\n'));
    assert.ok(!lines.some(text => text.includes('Harvesting') || text.includes('Techne: Saved')), 'no block of its own');
  }
  const expanded = texts(f.view('logox', {[faultFoldId('h1')]: true}));
  assert.ok(expanded.some(text => text.includes('Learned 2 memories · one · two')), expanded.join('\n'));
  const own = texts(f.view('techne'));
  assert.ok(own.some(text => text.includes('Saved 2 memories')), 'the companion\'s own window draws it\n' + own.join('\n'));
  assert.ok(!texts(f.view('kalon')).some(text => text.includes('Saved 2 memories')), 'another window does not');
});

test('harvest links own their rows and leave a gap before prose even on a folded parent', () => {
  const f = harvested({owner: 'techne', activityId: 'ta', detail: "Remembered in this project's memory\n• one (pointer): first\n• two (pointer): second\n\nLearned skills\n• build (created, project techne/testing)\nThey appear in prompts after /reload or the next start."});
  f.store.message('s', 'logox', 'assistant', 'Following text.');
  for (const ta of [false, true]) for (const expanded of [false, true]) {
    const rows = f.view('logox', {ta, [faultFoldId('h1')]: expanded});
    const after = rows.findIndex(row => row.text.includes('Following text.'));
    assert.equal(rows[after - 1]?.tone, 'spacer', texts(rows).join('\n'));
    const head = rows.find(row => row.text.includes('Anamnesis'))!;
    assert.equal(actionAt(head, head.gutterCols + 4)?.foldId, faultFoldId('h1'));
    if (!expanded) continue;
    assert.doesNotMatch(texts(rows).join('\n'), /created, project|\/reload|pointer/);
    for (const [label, name, id] of [['Learned 2 memories', 'two', 'project/two'], ['Learned 1 skill', 'build', 'build']] as const) {
      const line = rows.find(row => row.text.includes(label))!;
      assert.equal(actionAt(line, line.gutterCols), undefined);
      assert.equal(actionAt(line, 95), undefined);
      assert.equal(hoveredCardAt(line, line.gutterCols), null);
      const hit = actionAt(line, line.gutterCols + line.text.indexOf(name));
      assert.deepEqual(hit?.noticeAction, {kind: 'open-anamnesis', tab: name === 'two' ? 'memory' : 'skills', items: [id]});
      assert.ok(line.segments?.some(segment => segment.underline && segment.text === name));
      const opened: unknown[] = [];
      const surfaces = {anamnesisOpener: true, requestAnamnesis: async (target: unknown) => {opened.push(target);}};
      clickTimeline({surfaces} as never, hit!, line, {action: 'release', ctrl: true, button: 0, x: 0, y: 0});
      assert.deepEqual(opened, [{tab: name === 'two' ? 'memory' : 'skills', items: [id], edit: true}]);
    }
  }
});

test('a harvest whose activity has no card shows nowhere in the Director timeline; the Director\'s own stays', () => {
  const orphan = harvested({owner: 'techne', activityId: 'gone'});
  assert.ok(!texts(orphan.view('logox')).some(text => text.includes('Saved 2 memories') || text.includes('Anamnesis')), 'not in the Director timeline');
  const own = harvested({owner: 'logox', activityId: 'dir'});
  assert.ok(texts(own.view('logox')).some(text => text.includes('Recap line')), 'the Director\'s anamnesis stays a block');
});
