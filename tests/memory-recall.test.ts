import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryStore} from '../src/anamnesis/memory.js';
import {MemoryRecall, RECALL_RECORD_BYTES, RECALL_SESSION_BYTES, parseRecallAnswer, recallQuery, recallSection, surfacedMemory} from '../src/anamnesis/recall.js';
import {memorySection} from '../src/prompts/memory.js';
import type {HistoryEntry} from '../src/store/journal.js';
import type {ModelRequest} from '../src/runtime/messages.js';
import type {ResolvedModel} from '../src/anamnesis/model.js';

const base = {version: 1 as const, sessionId: 's', ownerId: 'logox'};
const human = (text: string, inputKind: 'human' | 'director' | 'actor' = 'human'): HistoryEntry => ({...base, role: 'user', text, inputKind});
const reply = (text: string, calls: {name: string; arguments: string}[] = []): HistoryEntry =>
  ({...base, role: 'assistant', text, message: {role: 'assistant', text, ...(calls.length ? {toolCalls: calls.map((call, index) => ({id: 'c' + index, ...call}))} : {})}});
const recalled = (paths: string[], query: number, text = 'x'): HistoryEntry =>
  ({...base, role: 'context', text, message: {role: 'context', kind: 'memory-recall', text, data: {paths, query}}});
/** The selection reads the memory folder (real file I/O): give it time to finish. */
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

async function rig(answer = '{"selected": ["ship-day.md"]}') {
  const root = await mkdtemp(join(tmpdir(), 'logox-recall-'));
  const memory = new MemoryStore(join(root, 'project'), join(root, 'home'));
  await memory.save({name: 'ship-day', description: 'Releases go out on Fridays only', type: 'project', content: 'Ship on Fridays.\nWhy: QA is Thursday.\nHow to apply: plan releases for Friday.'}, 'project');
  await memory.save({name: 'tabs', description: 'The user wants tabs', type: 'feedback', content: 'Tabs.'}, 'project');
  const seen: ModelRequest[] = [];
  const signals: AbortSignal[] = [];
  const control = {answer, gate: undefined as Promise<void> | undefined};
  const model = async (): Promise<ResolvedModel> => ({provider: 'p', model: 'm', identity: 'id', inherited: false, respond: {
    async respond(request: ModelRequest, _delta: unknown, signal: AbortSignal) {
      seen.push(request); signals.push(signal);
      if (control.gate) await control.gate;
      return {message: {role: 'assistant', text: control.answer}, stop: 'complete', usage: {input: 50, output: 10}};
    }}} as unknown as ResolvedModel);
  const charged: string[] = [];
  const recall = new MemoryRecall({memory, model, now: () => Date.now(), charge: (_usage, identity) => {charged.push(identity);}});
  return {root, memory, recall, seen, signals, control, charged, close: () => rm(root, {recursive: true, force: true})};
}

test('the query is the latest human message or brief, long enough in any script and not a command', () => {
  assert.deepEqual(recallQuery([human('帮我看看为什么kalon这么慢')]), {index: 0, text: '帮我看看为什么kalon这么慢'}, 'a Chinese sentence without spaces counts');
  assert.equal(recallQuery([human('继续')]), undefined, 'a short reply recalls nothing');
  assert.equal(recallQuery([human('ok go')]), undefined);
  assert.equal(recallQuery([human('/anamnesis recap now')]), undefined, 'a command recalls nothing');
  assert.deepEqual(recallQuery([human('Fix the parser please'), reply('done'), human('Build the release notes', 'director')])?.index, 2, 'a brief is a query');
  assert.deepEqual(recallQuery([human('Fix the parser please'), human('a peer message here', 'actor')])?.index, 0, 'peer messages are not queries');
});

test('what is already surfaced: recalled paths and bytes, answered queries, and memory files read directly', () => {
  const surfaced = surfacedMemory([human('question one'), recalled(['/m/a.md'], 0, 'abc'), reply('r', [{name: 'Read', arguments: JSON.stringify({file_path: '/m/b.md'})}])]);
  assert.deepEqual([...surfaced.paths].sort(), ['/m/a.md', '/m/b.md']);
  assert.equal(surfaced.bytes, 3);
  assert.deepEqual([...surfaced.answered], [0]);
});

test('selector answers are read leniently and only name known files', () => {
  const known = new Set(['a.md', 'b.md']);
  assert.deepEqual(parseRecallAnswer('Here: {"selected": ["b.md", "zzz.md", "a.md", "b.md"]}', known), ['b.md', 'a.md']);
  assert.deepEqual(parseRecallAnswer('nothing useful', known), []);
  assert.deepEqual(parseRecallAnswer('{"selected": "a.md"}', known), []);
});

test('a recalled record carries its path, type and age, a staleness note past a day, and stays within the byte limit', () => {
  const now = Date.UTC(2026, 11, 11);
  const record = {name: 'big', description: 'd', type: 'project' as const, scope: 'project' as const, filePath: '/m/big.md', content: 'x'.repeat(RECALL_RECORD_BYTES + 100)};
  const old = recallSection(record, now - 3 * 86_400_000, now);
  assert.ok(old.startsWith('## /m/big.md (project, saved 3 days ago)\nThis record is 3 days old'));
  assert.ok(old.endsWith('[Truncated. Read /m/big.md for the whole record.]'));
  assert.ok(Buffer.byteLength(old) < RECALL_RECORD_BYTES + 400);
  const fresh = recallSection({...record, content: 'short'}, now - 1000, now);
  assert.equal(fresh, '## /m/big.md (project, saved today)\nshort');
});

test('recall runs beside the turn: the first request starts it, the first request after it settled carries it once', async () => {
  const r = await rig();
  try {
    const entries = [human('When do we ship the release?')];
    assert.equal(r.recall.next('logox', entries), undefined, 'never blocks the first request');
    await settle();
    const message = r.recall.next('logox', entries);
    assert.equal(message?.kind, 'memory-recall');
    assert.ok(message!.text.includes('ship-day.md (project, saved today)') && message!.text.includes('Ship on Fridays.'));
    assert.equal(message!.data?.query, 0);
    assert.equal(r.recall.next('logox', entries), message, 'offered again until the history holds it');
    assert.equal(r.seen.length, 1);
    assert.ok(r.seen[0]!.messages[0]!.text.includes('- ship-day.md [project, today]: Releases go out on Fridays only'));
    assert.deepEqual(r.charged, ['id']);
    // The ledger now holds it: a new manager (restart) does not ask again for the same query.
    const after = [...entries, {...base, role: 'context' as const, text: message!.text, message: message!}];
    assert.equal(new MemoryRecall({memory: r.memory, model: async () => {throw new Error('not asked');}}).next('logox', after), undefined);
  } finally {await r.close();}
});

test('a newer query cancels the one in flight; records already surfaced are not offered again; the session budget stops recall', async () => {
  const r = await rig();
  try {
    let open!: () => void;
    r.control.gate = new Promise<void>(resolve => {open = resolve;});
    r.recall.next('logox', [human('When do we ship the release?')]);
    await settle();
    r.recall.next('logox', [human('When do we ship the release?'), reply('Friday'), human('And what indentation do we use?')]);
    assert.equal(r.signals[0]!.aborted, true, 'the older selection is cancelled');
    open(); await settle();
    const shipPath = (await r.memory.list()).find(record => record.name === 'ship-day')!.filePath!;
    const withSeen = [human('When do we ship again?'), recalled([shipPath], 99)];
    r.recall.next('other', withSeen);
    await settle();
    assert.ok(!r.seen.at(-1)!.messages[0]!.text.includes('ship-day.md'), 'a surfaced record is not a candidate');
    const spent = [human('Anything about tabs here?'), recalled([], 98, 'y'.repeat(RECALL_SESSION_BYTES))];
    const asked = r.seen.length;
    assert.equal(r.recall.next('third', spent), undefined);
    await settle();
    assert.equal(r.seen.length, asked, 'no selection once the budget is spent');
  } finally {await r.close();}
});

test('a board source excludes a stale selection without hiding unrelated memory', async () => {
  const r = await rig('{"selected":["ship-day.md","tabs.md"]}');
  try {
    const prompt = [human('When do we ship the release?')];
    const path = (await r.memory.list()).find(record => record.name === 'ship-day')!.filePath!;
    r.recall.next('logox', prompt);
    await settle();
    assert.equal(r.recall.next('logox', prompt, [path]), undefined, 'the old result must not escape');
    await settle();
    assert.ok(!r.seen.at(-1)!.messages[0]!.text.includes('ship-day.md'));
    const result = r.recall.next('logox', prompt, [path]);
    assert.ok(result?.text.includes('Tabs.') && !result.text.includes('Ship on Fridays.'));
  } finally {r.recall.dispose(); await r.close();}
});

test('an old record is offered with its age; a failed or empty selection adds nothing', async () => {
  const r = await rig('no json at all');
  try {
    const record = (await r.memory.list()).find(item => item.name === 'tabs')!;
    const old = new Date(Date.now() - 10 * 86_400_000);
    await utimes(record.filePath!, old, old);
    r.recall.next('logox', [human('Format the files in the repo')]);
    await settle();
    assert.ok(r.seen[0]!.messages[0]!.text.includes('- tabs.md [feedback, 10 days ago]: The user wants tabs'));
    assert.equal(r.recall.next('logox', [human('Format the files in the repo')]), undefined);
  } finally {await r.close();}
});

test('the recall memory section lists no records, keeps the rules, and is the same whatever the records', () => {
  const dirs = {projectMemoryDir: '/p/.logox/memory', userMemoryDir: '/h/.logox/memory'};
  const none = memorySection({...dirs, records: [], recall: true});
  const some = memorySection({...dirs, records: [{scope: 'project', name: 'a', type: 'project', description: 'A'}], recall: true});
  assert.equal(none, some);
  assert.ok(none.includes('arrive with it as `memory-recall` context') && none.includes('Save at the moment'));
  assert.ok(!none.includes('No records yet') && !none.includes('{{') && none.endsWith('`/anamnesis`.'));
});

test('in the app with recall on: the system prompt lists no records and the recalled records reach the request after the first tool call', async () => {
  const {realpath, mkdir, writeFile} = await import('node:fs/promises');
  const {loadConfig} = await import('../src/config/config.js');
  const {createTestApplication, waitForSnapshot} = await import('./runtime-fixture.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-recall-app-')));
  const cwd = join(root, 'project'), home = join(root, 'home');
  await mkdir(cwd, {recursive: true}); await mkdir(home, {recursive: true});
  await writeFile(join(cwd, 'notes.txt'), 'release notes draft\n');
  const memory = new MemoryStore(cwd, home);
  await memory.save({name: 'ship-day', description: 'Releases go out on Fridays only', type: 'project', content: 'Ship on Fridays.'}, 'project');
  const config = await loadConfig(cwd, {permissions: {mode: 'auto'}, provider: {model: 'fixture', context_window: 131072}}, {}, home, root);
  const main: ModelRequest[] = [];
  const provider = {async respond(request: ModelRequest) {
    if (request.system.startsWith('You pick long-term memory records')) return await new Promise(resolve => setTimeout(resolve, 100)), {message: {role: 'assistant' as const, text: '{"selected": ["ship-day.md"]}'}, stop: 'complete' as const};
    if (request.tools.length === 0) return {message: {role: 'assistant' as const, text: 'ok'}, stop: 'complete' as const};
    main.push(request);
    if (main.length === 1) {
      await new Promise(resolve => setTimeout(resolve, 300));
      return {message: {role: 'assistant' as const, text: '', toolCalls: [{id: 'r1', name: 'Read', arguments: JSON.stringify({file_path: join(cwd, 'notes.txt')})}]}, stop: 'tools' as const};
    }
    return {message: {role: 'assistant' as const, text: 'Friday.'}, stop: 'complete' as const};
  }};
  const app = await createTestApplication({cwd, config, provider, sessionId: 'recall-app', resourceOptions: {home, boundary: root}, env: {}, authPath: join(root, 'auth.json'), anamnesis: {recall: true}});
  try {
    await app.submit('When should the release go out?');
    await waitForSnapshot(app.store, snapshot => snapshot.activities.some(activity => activity.status === 'completed') && !app.ensemble.isBusy());
    assert.ok(main.length >= 2);
    assert.ok(main[0]!.system.includes('arrive with it as `memory-recall` context') && !main[0]!.system.includes('ship-day.md'), 'no records in the system prompt');
    const seenText = (request: ModelRequest) => JSON.stringify(request.messages);
    assert.ok(!seenText(main[0]!).includes('Ship on Fridays.'), 'the first request is not held back for the recall');
    assert.ok(seenText(main[1]!).includes('Ship on Fridays.'), 'the request after the tool call carries the recalled record');
    assert.equal(main[1]!.system, main[0]!.system, 'the prefix is unchanged');
  } finally {await app.close(); await rm(root, {recursive: true, force: true});}
});
