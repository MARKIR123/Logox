import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Journal} from '../src/store/journal.js';
import {loadConfig} from '../src/config/config.js';
import {withoutSynopses} from '../src/context/round-memory.js';
import {ROUND_SYNOPSIS_CONTRACT} from '../src/prompts/charter.js';
import {createApplication as production} from '../src/application.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {ProviderError} from '../src/providers/http.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {synopsisFoldId} from '../src/tui/timeline/fold-id.js';
import type {ModelMessage, ModelRequest, Provider} from '../src/runtime/messages.js';
import {createTestApplication as createApplication, waitForSnapshot} from './runtime-fixture.js';

const ANSWER = 'The wheels now sit on the ground line; all four phases checked in the browser.';
const SYNOPSIS = '<synopsis title="Wheel alignment">\nAligned both wheels to y=610 in pelican-bike.html; verified 4 phases; nothing open.\n</synopsis>';

for (const mode of ['queue', 'steer', 'queued before close', 'transport failure'] as const) {
  test(`optional synopsis yields to ${mode} without losing the delivered answer`, {timeout: 15000}, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'logox-synopsis-yield-'));
    const requests: ModelRequest[] = [];
    let started!: (signal: AbortSignal) => void, release!: () => void;
    const closing = new Promise<AbortSignal>(done => {started = done;});
    const released = new Promise<void>(done => {release = done;});
    const provider: Provider = {async respond(request, _delta, signal) {
      requests.push(request);
      if (requests.length === 1) {
        if (mode === 'queued before close') {started(signal); await released;}
        return {stop: 'complete', message: {role: 'assistant', text: ANSWER}};
      }
      const tail = request.messages.at(-1);
      if (tail?.role === 'context' && tail.kind === 'finalizer') {
        if (mode === 'transport failure') throw new ProviderError('Temporary service unavailable', true, 'temporary', {status: 503});
        started(signal);
        if (!signal.aborted) await Promise.race([released, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}))]);
        signal.throwIfAborted();
        return {stop: 'complete', message: {role: 'assistant', text: SYNOPSIS}};
      }
      return {stop: 'complete', message: {role: 'assistant', text: 'Followed up.\n' + SYNOPSIS}};
    }};
    const config = await loadConfig(cwd, {permissions: {mode: 'creative'}, provider: {model: 'fixture', context_window: 131072}, kernel: {max_retries: 1}}, {}, cwd, cwd);
    const app = await production({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'yield', config, provider, env: {}, authPath: join(cwd, 'auth.json')});
    try {
      await app.submit('Original goal');
      const failure = mode === 'transport failure';
      if (!failure) {
        const signal = await closing;
        const activityId = app.store.activities.list().find(a => a.status === 'running')!.activityId;
        app.store.addPending({sessionId: 'yield', ownerId: 'logox', windowId: 'logox', text: 'old draft', restored: true});
        assert.equal(signal.aborted, false);
        await app.submit('New direction', 'logox', mode === 'steer' ? {mode, activityId} : {mode: 'queue'});
        assert.equal(signal.aborted, mode !== 'queued before close', 'interrupt only a pending follow-up, not the primary reply');
        release();
      }
      await waitForSnapshot(app.store, s => s.activities.length === (failure || mode === 'steer' ? 1 : 2) && s.activities.every(a => a.status === 'completed'));
      assert.equal(requests.length, failure || mode === 'queued before close' ? 2 : 3);
      const ledger = await app.journal.load('yield', 'logox');
      const original = ledger.find(e => e.text === ANSWER)!;
      assert.ok(original);
      if (failure) assert.equal((await app.journal.lastRound('yield', 'logox'))?.memory?.source, 'runtime');
      else {
        const fresh = ledger.filter(e => e.role === 'user' && e.text.includes('New direction'));
        assert.equal(fresh.length, 1);
        assert.equal(fresh[0]!.activityId === original.activityId, mode === 'steer');
        const next = requests.at(-1)!.messages;
        assert.ok(next.some(m => m.text === ANSWER) && next.some(m => m.text.includes('New direction')));
        assert.ok(!next.some(m => m.role === 'context' && m.kind === 'finalizer'));
      }
    } finally {release(); await app.close(); await rm(cwd, {recursive: true, force: true});}
  });
}

test('a reply ending with a synopsis closes the round with no further request, and later requests never carry the block', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-synopsis-app-'));
  const requests: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {
    requests.push(request);
    return {message: {role: 'assistant', text: requests.length === 1 ? ANSWER + '\n\n' + SYNOPSIS : 'Second answer.'}, stop: 'complete'};
  }};
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const app = await createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'syn', config, provider, env: {}, authPath: join(cwd, 'auth.json')});
  try {
    await app.ensemble.dispatch('logox', 'Fix the wheels').done;
    assert.equal(requests.length, 1, 'no closing follow-up: the synopsis is the round memory');
    assert.ok(!requests[0]!.tools.some(tool => tool.name === '_FinishRound'), '_FinishRound is not offered');
    assert.ok(requests[0]!.system.includes(ROUND_SYNOPSIS_CONTRACT.trim()) && !requests[0]!.system.includes('_FinishRound'));
    const record = await app.journal.lastRound('syn', 'logox');
    assert.ok(record);
    assert.deepEqual({title: record.memory!.title, summary: record.memory!.summary, source: record.memory!.source},
      {title: 'Wheel alignment', summary: 'Aligned both wheels to y=610 in pelican-bike.html; verified 4 phases; nothing open.', source: 'model'});
    assert.equal(record.summary.title, 'Wheel alignment');
    assert.equal(record.summary.report, ANSWER, 'the report is the answer without the block');
    const raw = (await app.journal.load('syn', 'logox')).findLast(entry => entry.role === 'assistant');
    assert.ok(raw?.text.endsWith('</synopsis>'), 'the ledger keeps the reply exactly as written');

    await app.ensemble.dispatch('logox', 'And now?').done;
    const history = JSON.stringify(requests[1]!.messages);
    assert.ok(history.includes(ANSWER) && !history.includes('<synopsis') && !history.includes('verified 4 phases'), 'the next request carries the answer, never the block');
    assert.equal(requests.length, 2);
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('a one-line answer and synopsis are stored separately', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-synopsis-line-'));
  const seen: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {
    seen.push(request);
    return {message: {role: 'assistant', text: 'Checked the wheel alignment\n\n' + SYNOPSIS}, stop: 'complete'};
  }};
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const app = await production({cwd, sessionId: 's', config, env: {}, provider, authPath: join(cwd, 'auth.json'), resourceOptions: {home: cwd, boundary: cwd}});
  try {
    await app.ensemble.dispatch('logox', 'Check the wheels').done;
    assert.equal(seen.length, 1, 'the synopsis is there: no follow-up');
    const record = await app.journal.lastRound('s', 'logox');
    assert.equal(record?.memory?.title, 'Wheel alignment');
    assert.equal(record?.summary.report, 'Checked the wheel alignment');
    const rows = buildStageRows(app.store.getSnapshot(), 's', 'logox', 90, {}, null).map(row => row.text).join('\n');
    assert.ok(rows.includes('Checked the wheel alignment') && rows.includes('Synopsis · Wheel alignment') && !rows.includes('<synopsis'));
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('attached synopsis needs no repair and never enters the report or next request', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-attached-synopsis-'));
  const requests: ModelRequest[] = [];
  const text = '你怎么看？' + SYNOPSIS.replaceAll('\n', '');
  const provider: Provider = {async respond(request) {
    requests.push(request);
    return {message: {role: 'assistant', text}, stop: 'complete'};
  }};
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  const app = await production({cwd, sessionId: 's', config, provider, env: {}, authPath: join(cwd, 'auth.json'), resourceOptions: {home: cwd, boundary: cwd}});
  try {
    await app.ensemble.dispatch('logox', 'Explain').done;
    assert.equal(requests.length, 1);
    const round = await app.journal.lastRound('s', 'logox');
    assert.equal(round?.summary.report, '你怎么看？');
    assert.equal(round?.memory?.title, 'Wheel alignment');
    const rows = buildStageRows(app.store.getSnapshot(), 's', 'logox', 90, {}, null).map(row => row.text).join('\n');
    assert.match(rows, /你怎么看？/);
    assert.match(rows, /Synopsis · Wheel alignment/);
    assert.doesNotMatch(rows, /<synopsis|verified 4 phases/);
    await app.ensemble.dispatch('logox', 'Continue').done;
    assert.doesNotMatch(JSON.stringify(requests[1]!.messages), /<synopsis|verified 4 phases/);
    assert.equal(requests.length, 2);
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('restoring an attached synopsis with a later memory-only repair shows just the authoritative fold', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-double-synopsis-'));
  const config = await loadConfig(cwd, {provider: {model: 'fixture'}}, {}, cwd, cwd);
  const options = {cwd, sessionId: 's', config, env: {}, authPath: join(cwd, 'auth.json'), resourceOptions: {home: cwd, boundary: cwd}};
  let app = await production(options);
  try {
    const id = {version: 1 as const, sessionId: 's', ownerId: 'logox', activityId: 'task'};
    await app.journal.append({...id, role: 'user', inputKind: 'human', text: 'Review'});
    const original = '完成。' + SYNOPSIS.replaceAll('\n', '');
    await app.journal.append({...id, role: 'assistant', text: original, message: {role: 'assistant', text: original}});
    const repair = '<synopsis title="Repaired">Final summary</synopsis>';
    await app.journal.append({...id, role: 'assistant', text: repair, message: {role: 'assistant', text: repair, memoryOnly: true}});
    await app.journal.finishRecord('s', 'logox', 'task', 'completed');
    const control = {...id, activityId: 'control'};
    const example = 'Token<synopsis title="example">literal text';
    await app.journal.append({...control, role: 'user', inputKind: 'human', text: 'Example'});
    await app.journal.append({...control, role: 'assistant', text: example, message: {role: 'assistant', text: example}});
    await app.journal.finishRecord('s', 'logox', 'control', 'completed');
    await app.close(); app = await production(options);
    const rows = buildStageRows(app.store.getSnapshot(), 's', 'logox', 90, {}, null).map(row => row.text).join('\n');
    assert.match(rows, /完成。/);
    assert.match(rows, /Synopsis · Repaired/);
    assert.ok(rows.includes(example));
    assert.doesNotMatch(rows.replace(example, ''), /<synopsis|Wheel alignment|verified 4 phases/);
    assert.ok((await app.journal.load('s', 'logox')).some(e => e.text === original));
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('a companion report delivered to the Director carries the answer without the synopsis', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-synopsis-journal-'));
  try {
    const journal = new Journal(root);
    const identity = {version: 1 as const, sessionId: 's', ownerId: 'techne', activityId: 'task'};
    const put = async (message: ModelMessage) => journal.append({...identity, role: message.role, text: message.text, message});
    await journal.append({...identity, role: 'user', inputKind: 'director', text: 'Fix the wheels.'});
    await put({role: 'assistant', text: '', toolCalls: [{id: 'edit', name: 'Edit', arguments: '{"file_path":"pelican-bike.html"}'}]});
    await put({role: 'tool', callId: 'edit', name: 'Edit', isError: false, text: 'ok'});
    const report = '⏵ Example glyph\n' + ANSWER;
    await put({role: 'assistant', text: report + '\n\n' + SYNOPSIS});
    const record = await journal.finishRecord('s', 'techne', 'task', 'completed');
    assert.equal(record.delivery?.text, report, 'the first line is ordinary report content');
    assert.equal(record.delivery?.title, 'Wheel alignment');
    assert.equal(record.memory!.source, 'model');

    // A reply that is only a synopsis delivers nothing itself: the report is the last text before it.
    const next = {...identity, activityId: 'task2'};
    await journal.append({...next, role: 'user', inputKind: 'director', text: 'Check again.'});
    await journal.append({...next, role: 'assistant', text: ANSWER, message: {role: 'assistant', text: ANSWER, toolCalls: [{id: 'read', name: 'Read', arguments: '{}'}]}});
    await journal.append({...next, role: 'tool', text: 'ok', message: {role: 'tool', callId: 'read', name: 'Read', isError: false, text: 'ok'}});
    await journal.append({...next, role: 'assistant', text: SYNOPSIS, message: {role: 'assistant', text: SYNOPSIS}});
    const only = await journal.finishRecord('s', 'techne', 'task2', 'completed');
    assert.equal(only.delivery?.text, ANSWER);
    assert.equal(only.memory!.title, 'Wheel alignment');

    const leaked = '  </parameter>\n</invoke>';
    const last = {...identity, activityId: 'task3'};
    await journal.append({...last, role: 'user', inputKind: 'director', text: 'Inspect the result.'});
    await journal.append({...last, role: 'assistant', text: leaked, message: {role: 'assistant', text: leaked}});
    const bare = await journal.finishRecord('s', 'techne', 'task3', 'completed');
    assert.equal(bare.delivery?.text, 'No report text was provided.');
    assert.doesNotMatch(bare.summary.report, /<\/invoke>/);
    assert.equal((await journal.load('s', 'techne')).at(-1)?.text, leaked);
  } finally {await rm(root, {recursive: true, force: true});}
});

test('history projection drops synopses and a reply left empty, keeping tool calls', () => {
  const messages: ModelMessage[] = [
    {role: 'assistant', text: ANSWER + '\n' + SYNOPSIS},
    {role: 'assistant', text: SYNOPSIS},
    {role: 'assistant', text: SYNOPSIS, toolCalls: [{id: 'x', name: 'Read', arguments: '{}'}]},
    {role: 'assistant', text: 'Quoted `<synopsis>` stays.'},
    {role: 'user', text: SYNOPSIS},
  ];
  assert.deepEqual(withoutSynopses(messages), [
    {role: 'assistant', text: ANSWER},
    {role: 'assistant', text: '', toolCalls: [{id: 'x', name: 'Read', arguments: '{}'}]},
    {role: 'assistant', text: 'Quoted `<synopsis>` stays.'},
    {role: 'user', text: SYNOPSIS},
  ]);
});

test('a follow-up that repeats the answer shows only its synopsis, before and after a restart, and no later request carries either', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-synopsis-repair-'));
  const seen: ModelRequest[] = [];
  const provider: Provider = {async respond(request) {
    seen.push(request);
    const text = seen.length === 1 ? 'Normal answer' : seen.length === 2 ? 'PRIVATE_REPAIR_TEXT\n\n<synopsis title="Folded title">\nPRIVATE_SUMMARY\n</synopsis>' : 'Next answer';
    return {message: {role: 'assistant', text}, stop: 'complete'};
  }};
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
  // The plain production application: no fixture appends synopses, so the first reply really lacks one.
  const options = {cwd, sessionId: 's', config, env: {}, provider, authPath: join(cwd, 'auth.json'), resourceOptions: {home: cwd, boundary: cwd}};
  let app = await production(options);
  try {
    const first = app.ensemble.dispatch('techne', 'Explain', 'direct', {inputKind: 'human'});
    await first.done;
    assert.equal(seen.length, 2, 'one follow-up for the missing synopsis');
    assert.ok((await readFile(app.journal.path('s', 'techne'), 'utf8')).includes('PRIVATE_REPAIR_TEXT'), 'the ledger keeps the follow-up as written');
    const rows = () => ['logox', 'techne'].map(view => buildStageRows(app.store.getSnapshot(), 's', view, 90, {[first.activityId]: true}, null).map(row => row.text).join('\n'));
    for (const text of rows()) assert.ok(!text.includes('PRIVATE_REPAIR_TEXT') && !text.includes('PRIVATE_SUMMARY') && !text.includes('<synopsis'));
    assert.ok(rows()[1]!.includes('Normal answer') && rows()[1]!.includes('Synopsis · Folded title'));
    await app.close(); app = await production(options);
    assert.equal(seen.length, 2, 'a restart requests no model');
    for (const text of rows()) assert.ok(!text.includes('PRIVATE_REPAIR_TEXT') && !text.includes('PRIVATE_SUMMARY'));
    assert.ok(rows()[1]!.includes('Synopsis · Folded title'), 'the restored follow-up synopsis still folds under the answer');
    // A restart alone is not permission to rewrite a hot prefix. Simulate expiry before the next task.
    app.contexts.cacheClock.refresh({sessionId: 's', ownerId: 'techne'}, 1);
    await app.ensemble.dispatch('techne', 'Continue', 'direct', {inputKind: 'human'}).done;
    const history = JSON.stringify(seen[2]!.messages);
    assert.ok(history.includes('T1|Folded title|PRIVATE_SUMMARY|'), 'the closed round is its index line: the synopsis is the memory'); assert.ok(!history.includes('PRIVATE_REPAIR_TEXT') && !history.includes('<synopsis') && !history.includes('Round closure'));
  } finally {await app.close(); await rm(cwd, {recursive: true, force: true});}
});

test('the timeline folds a synopsis under the reply and opens it on demand', () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', ANSWER + '\n\n' + SYNOPSIS);
  const text = (folds: Record<string, boolean>) => buildStageRows(store.getSnapshot(), 's', 'logox', 100, folds, null).map(row => row.text).join('\n');
  const folded = text({});
  assert.ok(folded.includes('The wheels now sit on the ground line'));
  assert.match(folded, /Synopsis · Wheel alignment/);
  assert.ok(!folded.includes('<synopsis') && !folded.includes('verified 4 phases'), 'folded: neither the tag nor the summary shows');
  const opened = text({[synopsisFoldId(id)]: true});
  assert.match(opened, /Synopsis · Wheel alignment.* ▾/);
  assert.ok(opened.includes('verified 4 phases') && !opened.includes('<synopsis'));
  // While the block streams in, the reply shows only its answer.
  store.updateMessage(id, {text: ANSWER + '\n\n<synop'});
  const streaming = text({});
  assert.ok(streaming.includes('The wheels now sit') && !streaming.includes('<synop'));
});
