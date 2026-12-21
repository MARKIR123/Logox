import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {composeBaseSystemPrompt} from '../src/prompts/boundary.js';
import {createAgent} from '../src/kernel/agent.js';
import {PeerWait} from '../src/kernel/peer-wait.js';
import {EnsembleRuntime} from '../src/actors/ensemble.js';
import {Collaboration} from '../src/actors/collaboration.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {AskBoard, asksFor} from '../src/runtime/asks.js';
import type {ModelRequest, ModelTurn, Provider, ToolCall} from '../src/runtime/messages.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {Journal} from '../src/store/journal.js';
import {Tools, toolDefinitions} from '../src/tools/index.js';
import {sendMessageTool} from '../src/tools/coordination/SendMessageTool/SendMessageTool.js';
import type {ActorContext} from '../src/actors/ensemble.js';

const call = (id: string, name: string, args: unknown): ToolCall => ({id, name, arguments: JSON.stringify(args)});
const tools = (...calls: ToolCall[]): ModelTurn => ({message: {role: 'assistant', text: '', toolCalls: calls}, stop: 'tools'});
const closing = (text: string): ModelTurn => ({message: {role: 'assistant', text: text + '\n\n' + synopsisBlock({title: 'Done', summary: 'Round outcome.'})}, stop: 'complete'});
const send = (id: string, to: string, type: string, message = 'text') => call(id, 'SendMessage', {to, type, message, ...(type === 'ask' ? {about: 'work'} : {})});

async function fixture(respond: (request: ModelRequest, index: number) => ModelTurn, ownerId = 'techne') {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-ask-'));
  const store = new RuntimeStore();
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request, delta, signal) {
    signal.throwIfAborted();
    requests.push(request);
    const turn = respond(request, requests.length);
    if (turn.message.text) delta({kind: 'text', text: turn.message.text});
    return turn;
  }};
  const execute = createAgent({cwd, store, tools: new Tools(cwd), provider: () => provider, iterations: 0, retries: 0,
    extraTools: [sendMessageTool], extraApprovalHandled: ['SendMessage'], executeExtra: async () => ({text: 'Delivered.', isError: false}),
    requestBase: async () => ({...composeBaseSystemPrompt({cwd, ownerId, builtinPrompt: 'Test'}), tools: [...toolDefinitions, sendMessageTool]})});
  const ensemble = new EnsembleRuntime<string>('s', store, new Journal(join(cwd, 'sessions')), execute, {handoff: async () => {}, concurrency: 'actor'});
  const peer = (id: string, activityId = id) => store.activities.create({sessionId: 's', activityId, ownerId: id, kind: 'actor', title: id, status: 'running', stage: 'x', detail: ''});
  const status = (activityId: string) => store.activities.get('s', activityId)?.status;
  return {cwd, store, requests, ensemble, peer, status, board: asksFor(store), cleanup: async () => { await ensemble.close(); await rm(cwd, {recursive: true, force: true}); }};
}
const said = (request: ModelRequest, pattern: RegExp) => request.messages.some(message => (message.role === 'context' || message.role === 'tool') && pattern.test(message.text));

test('an ask does not stop work; closing parks with no requests; only a reply lets the task finish', async () => {
  const f = await fixture((_request, index) => [
    tools(send('a', 'kalon', 'ask', 'Tell me when the art is ready')),
    tools(call('g', 'Glob', {pattern: '*'})),
    closing('Everything else is done.'),
    closing('Rig finished with the art.'),
  ][index - 1]!);
  try {
    f.peer('kalon');
    const task = f.ensemble.dispatch('techne', 'Build the rig', 'direct');
    while (f.requests.length < 3) await delay(10);
    assert.ok(!said(f.requests[1]!, /Your question is open/), 'the sent ask result carries no runtime note');
    assert.ok(f.requests[1]!.tools.some(tool => tool.name === 'Glob'), 'asking takes no tools away');
    await delay(1200);
    assert.equal(f.requests.length, 3, 'no model requests while parked');
    assert.equal(f.status(task.activityId), 'running', 'the task cannot finish without the answer');
    assert.equal(f.board.owed('s', 'kalon').length, 1);
    f.board.answer('s', 'kalon', 'techne');
    await task.done;
    assert.equal(f.status(task.activityId), 'completed');
    assert.equal(f.requests.length, 4);
  } finally { await f.cleanup(); }
});

test('an inform needs no answer and never holds the task open', async () => {
  const f = await fixture((_request, index) => index === 1 ? tools(send('i', 'kalon', 'inform')) : closing('Done.'));
  try {
    f.peer('kalon');
    const task = f.ensemble.dispatch('techne', 'Tell Kalon', 'direct');
    await task.done;
    assert.equal(f.status(task.activityId), 'completed');
    assert.equal(f.requests.length, 2);
  } finally { await f.cleanup(); }
});

for (const [how, end] of [['finishes', 'completed'], ['fails', 'failed'], ['is cancelled', 'cancelled']] as const) {
  test(`the asker is told to stop waiting when the recipient ${how} without replying`, async () => {
    const f = await fixture((_request, index) => index === 1 ? tools(send('a', 'kalon', 'ask')) : closing(index === 2 ? 'Waiting.' : 'Continued without it.'));
    try {
      f.peer('kalon');
      const task = f.ensemble.dispatch('techne', 'Build', 'direct');
      while (f.requests.length < 2) await delay(10);
      await delay(30);
      f.store.activities.update('s', 'kalon', {status: end});
      await task.done;
      assert.equal(f.status(task.activityId), 'completed');
      assert.ok(said(f.requests.at(-1)!, /kalon ended its work without replying.*stop waiting/));
    } finally { await f.cleanup(); }
  });
}

test('a recipient is reminded twice at closing, can answer, and may finish anyway after that', async () => {
  const answering = await fixture((_request, index) => index === 1 ? closing('Done.') : index === 2 ? tools(send('r', 'techne', 'reply')) : closing('Now done.'), 'kalon');
  try {
    answering.board.open({sessionId: 's', from: 'techne', fromActivityId: 'asker', to: 'kalon', label: 'Where is the art?'});
    const task = answering.ensemble.dispatch('kalon', 'Draw', 'direct');
    await task.done;
    assert.equal(answering.requests.length, 3);
    assert.ok(said(answering.requests[1]!, /Do not finish yet.*techne.*Where is the art/));
    assert.equal(answering.board.owed('s', 'kalon').length, 0, 'the reply closed it');
    assert.equal(answering.board.awaited('asker').length, 0);
  } finally { await answering.cleanup(); }

  const ignoring = await fixture(() => closing('Done.'), 'kalon');
  try {
    ignoring.board.open({sessionId: 's', from: 'techne', fromActivityId: 'asker', to: 'kalon', label: 'Where is the art?'});
    const task = ignoring.ensemble.dispatch('kalon', 'Draw', 'direct');
    await task.done;
    assert.equal(ignoring.requests.length, 3, 'two reminders, then it may finish');
    assert.equal(ignoring.status(task.activityId), 'completed');
    assert.equal(ignoring.board.awaited('asker')[0]?.ended, true, 'its run ended, which releases the asker');
  } finally { await ignoring.cleanup(); }
});

test('one partial reply reports the number of waits it ended, not a claim of completeness', async () => {
  const f = await fixture((_request, n) => n === 1 ? tools(send('r', 'techne', 'reply', 'Warm.')) : closing('Done.'), 'kalon');
  try {
    for (const label of ['Palette?', 'Size?']) f.board.open({sessionId: 's', from: 'techne', fromActivityId: 'asker', to: 'kalon', label});
    await f.ensemble.dispatch('kalon', 'Review', 'direct').done;
    assert.ok(said(f.requests[1]!, /reply closed 2 waits/));
    assert.equal(f.board.awaited('asker').length, 0);
    f.board.open({sessionId: 's', from: 'techne', fromActivityId: 'asker', to: 'kalon', label: 'Size again?'});
    assert.equal(f.board.awaited('asker').length, 1);
  } finally {await f.cleanup();}
});

test('a working recipient is reminded once, and an inform does not close the question', async () => {
  const f = await fixture((_request, index) => {
    if (index === 1) return tools(send('s', 'techne', 'inform', 'Still drawing; I need the rig size'));
    if (index <= 7) return tools(call('g' + index, 'Glob', {pattern: index + '*'}));
    if (index === 8) return tools(send('r', 'techne', 'reply', 'Ready'));
    return closing('Done.');
  }, 'kalon');
  try {
    f.board.open({sessionId: 's', from: 'techne', fromActivityId: 'asker', to: 'kalon', label: 'Art ready?'});
    const task = f.ensemble.dispatch('kalon', 'Draw', 'direct');
    await task.done;
    // The nudge is a transient note: it rides on exactly one request and is gone once the model has answered it.
    const reminded = f.requests.filter(request => said(request, /You still owe techne/));
    assert.equal(reminded.length, 1);
    assert.ok(said(reminded[0]!, /If you cannot answer yet, carry on/));
    assert.ok(!said(f.requests.at(-1)!, /You still owe techne/), 'the nudge does not stay in context');
    assert.ok(!said(f.requests.at(-1)!, /Do not finish yet/), 'it replied, so closing was not stopped');
  } finally { await f.cleanup(); }
});

test('two actors asking each other: owing a reply comes first, and a real cycle releases exactly one', async () => {
  const store = new RuntimeStore();
  const board = asksFor(store);
  const controller = new AbortController();
  const peer = (ownerId: string, activityId: string) => store.activities.create({sessionId: 's', activityId, ownerId, kind: 'actor', title: ownerId, status: 'running', stage: 'x', detail: ''});
  peer('techne', 'a'); peer('kalon', 'b');
  const env = (ownerId: string, activityId: string) => ({store, sessionId: 's', activityId, ownerId, signal: controller.signal, pollMs: 5});
  board.open({sessionId: 's', from: 'techne', fromActivityId: 'a', to: 'kalon', label: 'q1'});
  board.open({sessionId: 's', from: 'kalon', fromActivityId: 'b', to: 'techne', label: 'q2'});
  const techne = new PeerWait(env('techne', 'a')), kalon = new PeerWait(env('kalon', 'b'));
  let techneDone = false;
  const first = techne.park().then(() => { techneDone = true; });
  await delay(30);
  assert.equal(techneDone, false, 'one parked actor is not a deadlock while the other can still act');
  const second = kalon.park();
  await first;
  assert.match(techne.take()[0]!.text, /waiting on each other.*Answer what you have been asked/);
  assert.equal(board.awaited('a').length, 0, 'the lowest id is released');
  assert.equal(board.awaited('b').length, 1, 'the other keeps waiting for the released one to answer');
  board.answer('s', 'techne', 'kalon');
  await second;
  assert.equal(board.awaited('b').length, 0);
});

test('deadlock detection follows chains and treats the Director and running actors as free', () => {
  const board = new AskBoard();
  const ask = (from: string, activity: string, to: string) => board.open({sessionId: 's', from, fromActivityId: activity, to, label: 'x'});
  ask('a', 'A', 'b'); ask('b', 'B', 'c'); ask('c', 'C', 'a');
  board.park('s', 'a', 'A'); board.park('s', 'b', 'B');
  assert.equal(board.deadlock('s', 'A'), undefined, 'c is still running');
  board.park('s', 'c', 'C');
  assert.deepEqual([...board.deadlock('s', 'A')!].sort(), ['A', 'B', 'C']);
  const director = new AskBoard();
  director.open({sessionId: 's', from: 'a', fromActivityId: 'A', to: 'logox', label: 'x'});
  director.park('s', 'a', 'A');
  assert.equal(director.deadlock('s', 'A'), undefined);
});

test('a question that reached the recipient lapses with its run; a later one waits for the next run', () => {
  const board = new AskBoard();
  const early = board.open({sessionId: 's', from: 'a', fromActivityId: 'A', to: 'b', label: 'x'});
  board.endRecipient('s', 'b', early.openedAt);
  assert.equal(board.awaited('A')[0]?.ended, true);
  assert.equal(board.owed('s', 'b').length, 0);
  const late = board.open({sessionId: 's', from: 'c', fromActivityId: 'C', to: 'b', label: 'x'});
  board.endRecipient('s', 'b', late.openedAt - 1);
  assert.equal(board.awaited('C')[0]?.ended, undefined);
});

test('the Director can ask and end its round: it never parks', async () => {
  const f = await fixture((_request, index) => index === 1 ? tools(send('a', 'techne', 'ask')) : closing('Waiting for Techne.'), 'logox');
  try {
    f.peer('techne');
    const task = f.ensemble.dispatch('logox', 'Plan', 'direct');
    await task.done;
    assert.equal(f.status(task.activityId), 'completed');
    assert.ok(!said(f.requests[1]!, /The reply wakes you/), 'the sent ask result carries no runtime note');
    assert.equal(f.board.owed('s', 'techne').length, 1, 'Techne still owes the answer');
  } finally { await f.cleanup(); }
});

function collaboration(active = false) {
  const injected: string[] = [], posted: string[] = [];
  const cooperate = new Collaboration({sessionId: 's', member: () => true, members: () => ['techne', 'kalon'],
    getActiveTask: () => active ? {activityId: 'x'} : undefined,
    injectMessage: (_to, message) => {injected.push(message); return true;},
    consult: async () => ({answer: 'ochre', model: 'test'}),
    post: async (_to, text) => {posted.push(text);}});
  const context = {sessionId: 's', activityId: 'me', ownerId: 'techne', signal: new AbortController().signal} as ActorContext;
  return {injected, posted, ask: (to: string, work = false) => cooperate.execute(call('c', 'SendMessage',
    {to, type: 'ask', message: 'Art ready?', ...(work ? {about: 'work'} : {})}), context)};
}

test('opinion never enters a running task, while a question about its work asks it for a reply', async () => {
  const running = collaboration(true);
  assert.equal((await running.ask('kalon')).facts?.consultation?.answer, 'ochre');
  assert.equal(running.injected.length, 0);
  assert.equal((await running.ask('kalon', true)).isError, false);
  assert.match(running.injected[0]!, /Question for you.*type "reply" to techne/);
  for (const to of ['all', 'techne']) assert.equal((await running.ask(to)).isError, true);
});

test('a work dependency cannot silently become an opinion, a dispatch or a message to the next task', async () => {
  const idle = collaboration();
  const result = await idle.ask('kalon', true);
  assert.equal(result.isError, true);
  assert.match(result.text, /No wait opened/);
  assert.deepEqual(idle.posted, []);
});

test('an ask is refused before delivery when the recipient is queued after the asker, including transitively', async () => {
  const store = new RuntimeStore();
  const add = (ownerId: string, activityId: string, status: 'queued' | 'paused' | 'running', after: string[] = []) =>
    store.activities.create({sessionId: 's', activityId, ownerId, kind: 'actor', title: activityId, status, stage: '', detail: '', inputKind: 'director', after});
  add('kalon', 'review', 'running');
  add('aletheia', 'audit', 'queued', ['review']);
  add('techne', 'polish', 'paused', ['audit']);
  const injected: string[] = [];
  const cooperate = new Collaboration({sessionId: 's', members: () => ['kalon','aletheia','techne'],
    member: () => true, getSnapshot: () => store.getSnapshot(), async post() {},
    getActiveTask: owner => store.activities.list().find(a => a.ownerId === owner && a.status === 'running'),
    injectMessage: owner => {injected.push(owner); return true;}});
  const context = {sessionId: 's', activityId: 'review', ownerId: 'kalon', signal: new AbortController().signal} as ActorContext;
  for (const recipient of ['aletheia', 'techne']) {
    const result = await cooperate.execute(send('a', recipient, 'ask'), context);
    assert.equal(result.isError, true);
    assert.match(result.text, /start only after this task ends.*report or handoff.*send an inform.*ask the Director/);
  }
  assert.equal(injected.length, 0);
  assert.equal((await cooperate.execute(send('i', 'techne', 'inform'), context)).isError, false);
  add('techne', 'engine', 'running');
  assert.equal((await cooperate.execute(send('r', 'techne', 'ask'), context)).isError, false, 'running work can take the question');
});

test('a parked actor releases an ask when a queued recipient gains a dependency on the asker', async () => {
  const store = new RuntimeStore(), signal = AbortSignal.timeout(2_000);
  store.activities.create({sessionId: 's', activityId: 'audit', ownerId: 'aletheia', kind: 'actor', title: 'Audit', status: 'running', stage: '', detail: ''});
  store.activities.create({sessionId: 's', activityId: 'polish', ownerId: 'techne', kind: 'actor', title: 'Polish', status: 'queued', stage: '', detail: '', inputKind: 'director'});
  const peer = new PeerWait({store, sessionId: 's', activityId: 'audit', ownerId: 'aletheia', signal, pollMs: 5});
  const board = asksFor(store);
  board.open({sessionId: 's', from: 'aletheia', fromActivityId: 'audit', to: 'techne', label: 'Ready?'});
  const parking = peer.park();
  assert.equal(board.isParked('s', 'aletheia'), true);
  store.activities.update('s', 'polish', {after: ['audit']});
  await parking;
  assert.match(peer.take()[0]!.text, /starts? only after this task ends.*question was closed/);
  assert.equal(board.owed('s', 'techne').length, 0);
});

test('withdraw releases questions from the current activity only, without parking', async () => {
  const f = await fixture((_request, index) => index === 1 ? tools(send('a', 'kalon', 'ask'))
    : index === 2 ? tools(send('w', 'kalon', 'withdraw', 'The input is available.'), send('none', 'kalon', 'withdraw')) : closing('Done.'));
  try {
    f.peer('kalon');
    f.board.open({sessionId: 's', from: 'techne', fromActivityId: 'old', to: 'kalon', label: 'Another question'});
    const task = f.ensemble.dispatch('techne', 'Ask and then withdraw', 'direct');
    await task.done;
    assert.equal(f.status(task.activityId), 'completed');
    assert.equal(f.requests.length, 3);
    assert.deepEqual(f.board.owed('s', 'kalon').map(ask => ask.fromActivityId), ['old']);
    assert.ok(said(f.requests[2]!, /Withdrew 1 .*No message sent/));
    assert.ok(said(f.requests[2]!, /Nothing to withdraw.*No message sent/));
  } finally {await f.cleanup();}
});
