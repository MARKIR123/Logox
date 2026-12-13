import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {cast} from '../src/actors/ensemble.js';
import {Steps} from '../src/runtime/steps.js';
import {stepSchema} from '../src/runtime/contracts.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {faintColor} from '../src/tui/appearance/colors.js';
import {rowText} from './tool-fixture.js';

const texts = (rows: readonly SceneRow[]) => rows.map(rowText);
const corner = (rows: readonly SceneRow[]) => texts(rows).filter(text => text.includes('⎿')).map(text => text.replace(/\s+/g, ' ').replace(/^[│ ]+/, '').trim());

/** Techne and Kalon working under the Director, with `send` as in the real runtime (a step per call). */
function team(options: {finish?: 'completed' | 'failed' | 'cancelled' | undefined; detail?: string} = {}) {
  const store = new RuntimeStore();
  for (const [owner, id] of [['techne', 'ta'], ['kalon', 'ka'], ['aletheia', 'la']] as const) {
    store.activities.create({sessionId: 's', activityId: id, ownerId: owner, kind: 'actor', title: owner, status: 'running', stage: 'x', detail: '', startedAt: 1000});
    store.message('s', owner, 'user', 'Task.', {activityId: id, inputKind: 'director'});
  }
  const steps: Record<string, Steps> = {};
  for (const [owner, id] of [['techne', 'ta'], ['kalon', 'ka'], ['aletheia', 'la']] as const) steps[owner] = new Steps(store, {sessionId: 's', activityId: id, ownerId: owner});
  let count = 0;
  const call = (owner: string, name: string, args: Record<string, unknown>) => {
    const id = steps[owner]!.tool({id: 'c' + count++, name, arguments: JSON.stringify(args)});
    steps[owner]!.start(id); steps[owner]!.finish(id, 'completed', name + '\nok');
    return id;
  };
  const incoming = (owner: string, from: string, text: string, kind: 'collaboration' | 'human' = 'collaboration') =>
    store.message('s', owner, 'user', text, {activityId: owner === 'techne' ? 'ta' : owner === 'kalon' ? 'ka' : 'la', source: from, inputKind: kind});
  const end = (id: string, status: 'completed' | 'failed' | 'cancelled', detail = '') =>
    store.activities.update('s', id, {status, ...(detail ? {detail} : {}), finishedAt: 13000});
  if (options.finish) end('ta', options.finish, options.detail);
  const view = (who: string, folds: Record<string, boolean> = {}) => buildStageRows(store.getSnapshot(), 's', who, 110, folds, null);
  return {store, steps, call, incoming, end, view};
}

// ---------------------------------------------------------------- 1. result row of an actor card
test('actor card: a completed activity ends with `⎿ Done · N tool uses · elapsed`, folded and open; running shows none', () => {
  const f = team();
  f.call('techne', 'Read', {file_path: 'a.ts'}); f.call('techne', 'Shell', {command: 'ls'});
  assert.deepEqual(corner(f.view('logox')), [], 'a running card has no result row');
  f.end('ta', 'completed');
  const opened = texts(f.view('logox', {ta: true}));
  assert.deepEqual(corner(f.view('logox', {ta: true})), [], 'an open card has no corner at the bottom');
  assert.ok(opened.some(text => / ▾\s+Done · 2 tool uses · 12s$/.test(text)), 'its result is in the header');
  for (const open of [false]) {
    const rows = f.view('logox', {ta: open});
    assert.deepEqual(corner(rows), ['⎿ Done · 2 tool uses · 12s'], open ? 'open' : 'folded');
    const resultRow = rows.find(row => row.text.includes('⎿ Done'))!;
    assert.ok(!(resultRow.segments ?? []).some(segment => segment.text.includes('│')), 'the result corner hangs from the header, outside the inline rail');
    assert.equal(rows.findLast(row => rowText(row).includes('⎿'))!.segments!.find(segment => segment.text.includes('⎿'))!.color, faintColor());
    // It lights up with the folded card, in the actor's colour like the card's header.
    const header = rows.find(row => row.messageId === 'ta')!;
    assert.equal(resultRow.hover?.foldId, 'ta');
    assert.equal(resultRow.hoverColor, header.hoverColor, 'the result corner hovers in the header colour');
    assert.equal(resultRow.hoverColor, cast.techne!.color);
  }
});

test('actor card: Failed carries a short reason, a cancelled card says Interrupted', () => {
  const failed = team({finish: 'failed', detail: 'Failure reason: provider quota exhausted\nmore detail'});
  assert.deepEqual(corner(failed.view('logox')), ['⎿ Failed · provider quota exhausted']);
  const cancelled = team({finish: 'cancelled'});
  assert.deepEqual(corner(cancelled.view('logox')), ['⎿ Interrupted']);
  assert.ok(texts(cancelled.view('logox', {ta: true})).some(text => / ▾\s+Interrupted$/.test(text)), 'open: in the header');
});

// ---------------------------------------------------------------- 2. auto-mode annotation
test('tool row: the approval model\'s verdict shows as a corner row; rule and human decisions show none; it survives the ledger shape', () => {
  const f = team();
  const approved = f.call('techne', 'ExternalTool', {command: 'npm test'});
  f.steps.techne!.autoReview(approved, {decision: 'approved', reason: 'Runs the project tests the user asked for.'});
  const plain = f.call('techne', 'ExternalTool', {path: 'b.ts'});
  const rows = f.view('techne', {[approved]: true, [plain]: true});
  assert.deepEqual(corner(rows), ['⎿ Auto-approved · Runs the project tests the user asked for.']);
  const at = texts(rows).findIndex(text => text.includes('⎿'));
  assert.deepEqual(texts(rows).slice(at - 3, at + 1).map(text => text.trim()), ['▮ ExternalTool ▾', 'command  npm test', 'ok', '⎿ Auto-approved · Runs the project tests the user asked for.'], 'open, it closes its card under the body, never between the header and the body');
  const folded = texts(f.view('techne', {[plain]: true})), atFolded = folded.findIndex(text => text.includes('⎿'));
  assert.match(folded[atFolded - 1]!, /^▮ ExternalTool\s*$/, 'folded, it hangs right under the header');

  const denied = team();
  const id = denied.call('techne', 'ExternalTool', {command: 'rm -rf build'});
  denied.steps.techne!.autoReview(id, {decision: 'denied', reason: 'Deletes files nobody asked to delete.'});
  assert.deepEqual(corner(denied.view('techne', {[id]: true})), ['⎿ Auto-denied · Deletes files nobody asked to delete.']);

  // The ledger stores the step as JSON: parsing it keeps the verdict, so a restored session draws the same row.
  const stored = stepSchema.parse(JSON.parse(JSON.stringify(f.store.getSnapshot().messages.find(message => message.id === approved)!.step)));
  assert.deepEqual(stored.auto, {decision: 'approved', reason: 'Runs the project tests the user asked for.'});
  const finished = f.steps.techne!.get(approved);
  assert.equal(finished.state, 'completed');
  assert.deepEqual(finished.auto?.decision, 'approved', 'finish keeps the verdict');
});

// ---------------------------------------------------------------- 3. speaker turns
const headers = (rows: readonly SceneRow[], name: string) => texts(rows).map((text, index) => ({text: text.trim(), index})).filter(item => item.text === name).map(item => item.index);

test('actor window: the actor\'s next rows after an incoming peer message (a folded header row) start with its own speaker header, once', () => {
  const f = team();
  f.call('techne', 'Read', {file_path: 'a.ts'});
  f.incoming('techne', 'kalon', '[Message from kalon · palette]\nUse the warm one.');
  assert.equal(headers(f.view('techne'), 'Techne').length, 1, 'nothing of Techne follows the message: no second header');
  f.call('techne', 'Shell', {command: 'echo done'});
  const rows = f.view('techne'), at = headers(rows, 'Techne'), lines = texts(rows);
  assert.equal(at.length, 2, lines.join('\n'));
  assert.ok(at[0]! < lines.findIndex(text => text.includes('Kalon · palette')) && lines.findIndex(text => text.includes('Kalon · palette')) < at[1]!);
  assert.ok(lines.slice(at[1]!).some(text => text.includes('echo done')), 'the second header is followed by the actor\'s tool row');
  assert.ok(rows[at[1]!]!.railGlyph, 'same header as the round start');
  f.call('techne', 'Read', {file_path: 'c.ts'});
  assert.equal(headers(f.view('techne'), 'Techne').length, 2, 'not repeated for each row');
});

test('actor window: words the person steered in also hand the turn back with a header', () => {
  const f = team();
  f.call('techne', 'Read', {file_path: 'a.ts'});
  f.incoming('techne', 'steered', 'Also cover the tests.', 'human');
  f.call('techne', 'Shell', {command: 'echo steered-next'});
  assert.equal(headers(f.view('techne'), 'Techne').length, 2);
});

test('actor card in the Director timeline: the nested speaker header follows an incoming block', () => {
  const f = team();
  f.call('techne', 'Read', {file_path: 'a.ts'});
  f.incoming('techne', 'kalon', '[Message from kalon · palette]\nUse the warm one.');
  assert.equal(headers(f.view('logox', {ta: true}), 'Techne').length, 0, 'nothing follows the message');
  f.call('techne', 'Shell', {command: 'echo done'});
  const rows = f.view('logox', {ta: true}), lines = texts(rows);
  const message = lines.findIndex(text => text.includes('Kalon · palette'));
  const speaker = lines.findIndex((text, index) => index > message && /^\W*Techne\s*$/.test(text.trim().replace(/^[^\w]+/, '')) && !text.includes('Task'));
  assert.ok(speaker > message, lines.join('\n'));
  assert.ok(lines.slice(speaker).some(text => text.includes('echo done')));
});

// ---------------------------------------------------------------- 4. SendMessage reply under its ask
const peerBlocks = (rows: readonly SceneRow[], name: string) => texts(rows).filter(text => new RegExp('^\\W*' + name + ' · (palette|ready)').test(text.trim()) && !text.includes('⎿'));

test('SendMessage: the reply hangs under its ask card; the incoming copy is not drawn again as a chat block', () => {
  const f = team();
  const ask = f.call('techne', 'SendMessage', {to: 'kalon', type: 'ask', summary: 'Art ready?', message: 'Is the art ready?'});
  f.call('kalon', 'SendMessage', {to: 'techne', type: 'reply', message: 'Yes, ready at assets/art.png'});
  f.incoming('techne', 'kalon', '[Message from kalon · ready]\nYes, ready at assets/art.png');
  const rows = f.view('techne'), lines = texts(rows);
  assert.match(lines.find(text => text.includes('SendMessage to'))!, /SendMessage to ✧ Kalon · Art ready\? · ask · answered/);
  const header = lines.findIndex(text => /⎿ ✧ Kalon · reply/.test(text));
  assert.ok(header > lines.findIndex(text => text.includes('SendMessage to')), 'under the ask');
  assert.match(lines[header + 1]!, /Yes, ready at assets\/art\.png/);
  assert.equal(lines.filter(text => text.includes('Yes, ready at assets/art.png')).length, 1, 'once: no separate chat block');
  assert.equal(peerBlocks(rows, 'Kalon').length, 0);
  // Folded or open, the reply stays under the ask.
  assert.ok(texts(f.view('techne', {[ask]: true})).some(text => /⎿ ✧ Kalon · reply/.test(text)));
});

test('SendMessage: inside the sender\'s card in the Director timeline the same rule holds', () => {
  const f = team();
  // Logox asks, so the ask card is in the Director timeline (actor-to-actor asks are hidden there).
  const director = new Steps(f.store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
  f.store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  const id = director.tool({id: 'd1', name: 'SendMessage', arguments: JSON.stringify({to: 'techne', type: 'ask', message: 'Status?'})});
  director.start(id); director.finish(id, 'completed', 'SendMessage\nok');
  f.call('techne', 'SendMessage', {to: 'logox', type: 'reply', message: 'All green.'});
  const lines = texts(f.view('logox', {[id]: true}));
  assert.ok(lines.some(text => /⎿ ⊞ Techne · reply/.test(text)));
});

test('SendMessage: in the Director timeline an actor-to-actor ask keeps its reply underneath, never repeated as a chat block', () => {
  const f = team();
  f.call('techne', 'SendMessage', {to: 'kalon', type: 'ask', message: 'Is the art ready?'});
  f.call('kalon', 'SendMessage', {to: 'techne', type: 'reply', message: 'Yes, ready at assets/art.png'});
  f.incoming('techne', 'kalon', '[Message from kalon · ready]\nYes, ready at assets/art.png');
  // The asker's card shows the ask as a tool row, the reply hangs under it, and the delivered copy of the reply is not drawn again.
  const rows = f.view('logox', {ta: true}), lines = texts(rows);
  assert.ok(lines.some(text => text.includes('⎿ ✧ Kalon · reply')), lines.join('\n'));
  assert.equal(peerBlocks(rows, 'Kalon').length, 0, lines.join('\n'));
});

test('SendMessage: two asks to two actors each get their own reply underneath', () => {
  const f = team();
  f.call('techne', 'SendMessage', {to: 'kalon', type: 'ask', message: 'Palette?'});
  f.call('techne', 'SendMessage', {to: 'aletheia', type: 'ask', message: 'Tests?'});
  f.call('kalon', 'SendMessage', {to: 'techne', type: 'reply', message: 'Warm palette.'});
  f.call('aletheia', 'SendMessage', {to: 'techne', type: 'reply', message: 'Tests pass.'});
  f.incoming('techne', 'kalon', '[Message from kalon]\nWarm palette.');
  f.incoming('techne', 'aletheia', '[Message from aletheia]\nTests pass.');
  const lines = texts(f.view('techne'));
  const [first, second] = [lines.findIndex(text => /⎿ ✧ Kalon · reply/.test(text)), lines.findIndex(text => /⎿ .*Aletheia · reply/.test(text))];
  assert.ok(first > 0 && second > first, lines.join('\n'));
  assert.match(lines[first + 1]!, /Warm palette\./);
  assert.match(lines[second + 1]!, /Tests pass\./);
  assert.equal(lines.filter(text => text.includes('Warm palette.')).length, 1);
  assert.equal(lines.filter(text => text.includes('Tests pass.')).length, 1);
});


// ---------------------------------------------------------------- 2b. the guard reports only the approval model's own verdicts
test('guard: only a model verdict reaches `autoReviewed`; rule allows and human answers do not', async () => {
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {PermissionEngine} = await import('../src/permissions/engine.js');
  const {PermissionGuard} = await import('../src/permissions/guard.js');
  const cwd = await mkdtemp(join(tmpdir(), 'logox-auto-row-'));
  try {
    const engine = new PermissionEngine(cwd, 'auto', undefined, undefined, join(cwd, 'mode', 'permission-mode.json'));
    const seen: unknown[] = [];
    const verdict = (decision: 'allow' | 'danger') => ({stop: 'complete' as const, message: {role: 'assistant' as const, text: JSON.stringify({decision, reason: 'Matches the request.'})}, usage: {input: 1, output: 1}});
    let answer: 'allow' | 'danger' = 'allow';
    const guard = new PermissionGuard(engine, {reviewer: () => ({model: 'm', provider: {respond: async () => verdict(answer)} as never})});
    const context = {sessionId: 's', activityId: 'a', ownerId: 'logox', history: [], signal: new AbortController().signal, reviewMessages: () => [{role: 'user' as const, text: 'do it'}],
      say() {}, report() {}, record: async () => {}, permission: async () => true, ask: async () => ({status: 'cancelled' as const, reason: 'fixture'}),
      autoReviewed: (item: unknown) => {seen.push(item);}};
    const review = {tool: 'mcp:server:deploy', paths: [], risky: false};
    assert.equal(await guard.authorize(review, {n: 1}, context), true);
    assert.deepEqual(seen, [{decision: 'approved', reason: 'Matches the request.'}]);
    assert.equal(await guard.authorize({tool: 'shell', command: 'git status', paths: [], risky: false}, {}, context), true, 'a rule allow');
    assert.equal(await guard.authorize({tool: 'shell', command: 'rm -rf src', paths: [], risky: false, effect: 'unknown'}, {}, context), true, 'the human approved a static danger');
    assert.equal(seen.length, 1, 'neither a rule allow nor a human approval is annotated');
    answer = 'danger';
    assert.equal(await guard.authorize(review, {n: 2}, context), false, 'the approval model blocked it');
    assert.deepEqual(seen.at(-1), {decision: 'denied', reason: 'Matches the request.'});
  } finally {await rm(cwd, {recursive: true, force: true});}
});
