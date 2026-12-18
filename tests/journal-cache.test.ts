import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, truncate, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {digest, historySnapshot, historySnapshotAsync, prefixDigest, prefixDigestAsync} from '../src/context/budget.js';
import {Journal, type HistoryEntry} from '../src/store/journal.js';
import {RecentFiles} from '../src/store/journal-cache.js';

const identity = {sessionId: 's', ownerId: 'logox'};
const user = (text: string): HistoryEntry => ({version: 1, ...identity, activityId: text, role: 'user', text, time: 1});
const exact = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'logox-journal-cache-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return {root, journal: new Journal(root)};
}

test('a burst of events is deduplicated and a same-size external edit wins over the cached rows', async t => {
  const {journal} = await fixture(t);
  const a = randomUUID(), b = randomUUID(), c = randomUUID();
  const event = {version: 1 as const, ...identity, time: 1, text: 'first', kind: 'task_notice' as const, id: a};
  await journal.appendSystems('s', [event, event, {...event, id: b}]);
  const path = journal.path('s', '$system') + '.events.json';
  const raw = await readFile(path, 'utf8');
  await writeFile(path, raw.replace('first', 'other'));
  await journal.appendSystem({...event, id: c});
  assert.deepEqual((await journal.systemEvents('s')).map(({id, text}) => [id, text]), [[a, 'other'], [b, 'first'], [c, 'first']]);
});

test('recent files keep 32 ledgers and evict the least recently used', () => {
  const cache = new RecentFiles<string>();
  for (let i = 0; i < 32; i++) cache.set(String(i), String(i));
  assert.equal(cache.get('0'), '0');
  cache.set('32', '32');
  assert.equal(cache.get('1'), undefined);
  assert.equal(cache.get('0'), '0');
});

test('five turns extend a frozen prefix without rereading the ledger, rounds or 101 archives', async t => {
  const {root, journal} = await fixture(t);
  await journal.append(user('first'));
  const archives = [];
  for (let i = 0; i < 101; i++) {
    const call = {id: String(i), name: 'Read', arguments: '{}'};
    const result = {role: 'tool' as const, text: '字'.repeat(200), callId: call.id, name: call.name, isError: false};
    await journal.append({version: 1, ...identity, role: 'assistant', activityId: 'first', text: '', message: {role: 'assistant', text: '', toolCalls: [call]}});
    await journal.append({version: 1, ...identity, role: 'tool', activityId: 'first', text: result.text, message: result});
    archives.push({callIndex: i * 2 + 1, resultIndex: i * 2 + 2, hash: await journal.archive('s', 'logox', {call, result})});
  }
  await journal.finish('s', 'logox', 'first', 'completed');
  const initial = await journal.load('s', 'logox');
  await journal.saveContext({version: 1, ...identity, sourceLength: initial.length, sourceHash: exact(initial), folded: [], archives});
  const warm = new Journal(root);
  const cold = t.mock.method(warm as unknown as {readLedger(): Promise<unknown>}, 'readLedger');
  const [entries, same] = await Promise.all([warm.load('s', 'logox'), warm.load('s', 'logox')]);
  assert.equal(cold.mock.callCount(), 1);
  assert.equal(entries, same);
  const state = await warm.loadContext('s', 'logox', entries);
  assert.equal(state?.archives.length, 101);
  const rounds = await warm.rounds('s', 'logox', entries);
  assert.equal(rounds.length, 1);
  const reads = t.mock.method(warm as unknown as {read(file: string): Promise<string | undefined>}, 'read');
  for (let i = 0; i < 5; i++) {
    await warm.append(user('turn ' + i));
    const view = await warm.loadHistory('s', 'logox');
    assert.equal(view.entries, await warm.load('s', 'logox'));
    assert.equal(view.entries[0], entries[0]);
    assert.equal(view.entries.length, initial.length + i + 1);
    assert.equal(digest(view.entries), exact(view.entries));
    assert.equal(await warm.rounds('s', 'logox', view.entries), rounds);
    assert.equal(await warm.loadContext('s', 'logox', view.entries), state);
  }
  assert.equal(entries.length, initial.length);
  assert.ok(Object.isFrozen(entries[1]?.message));
  await Promise.all(Array.from({length: 4}, (_, i) => warm.append(user('parallel ' + i))));
  const current = await warm.load('s', 'logox');
  assert.deepEqual(current.slice(-4).map(entry => entry.text), ['parallel 0', 'parallel 1', 'parallel 2', 'parallel 3']);
  assert.equal(current[0], entries[0]);
  assert.equal(cold.mock.callCount(), 1);
  assert.equal(await warm.rounds('s', 'logox', current), rounds);
  assert.equal(await warm.loadContext('s', 'logox', current), state);
  await warm.saveContext({...state!, sourceLength: current.length, sourceHash: digest(current)});
  assert.equal((await warm.loadContext('s', 'logox', current))?.sourceLength, current.length);
  assert.equal(reads.mock.callCount(), 0);
  const call = {id: 'next', name: 'Read', arguments: '{}'};
  const result = {role: 'tool' as const, text: 'next', callId: call.id, name: call.name, isError: false};
  await warm.append({version: 1, ...identity, role: 'assistant', text: '', message: {role: 'assistant', text: '', toolCalls: [call]}});
  await warm.append({version: 1, ...identity, role: 'tool', text: result.text, message: result});
  const hash = await warm.archive('s', 'logox', {call, result});
  const next = await warm.load('s', 'logox');
  await warm.saveContext({...state!, sourceLength: next.length, sourceHash: digest(next),
    archives: [...archives, {callIndex: current.length, resultIndex: current.length + 1, hash}]});
  assert.equal((await warm.loadContext('s', 'logox', next))?.archives.length, 102);
  assert.ok(reads.mock.calls.every(item => item.arguments[0] === warm.archivePath('s', 'logox', hash)));
  await Promise.all([1, 2, 3].map(i => warm.archive('s', 'logox', {extra: i})));
  reads.mock.resetCalls();
  const saved = await warm.loadContext('s', 'logox', next);
  assert.ok(saved);
  await warm.saveContext(saved);
  assert.equal(reads.mock.callCount(), 0);
  const file = warm.archivePath('s', 'logox', hash);
  const content = await readFile(file, 'utf8');
  await writeFile(file, content.replace('next', 'evil'));
  assert.equal(await warm.loadContext('s', 'logox', next), undefined);
  await writeFile(file, content);
  assert.ok(await warm.loadContext('s', 'logox', next));
  await rm(file);
  assert.equal(await warm.loadContext('s', 'logox', next), undefined);
});

test('a write during a shared cold load retries the stale version once', async t => {
  const {journal} = await fixture(t);
  const file = journal.path('s', 'logox');
  await writeFile(file, JSON.stringify(user('old')) + '\n');
  const target = journal as unknown as {readLedger(...args: unknown[]): Promise<unknown>};
  const original = target.readLedger.bind(journal);
  const reads = t.mock.method(target, 'readLedger', async (...args: unknown[]) => {
    const loaded = await original(...args);
    if (reads.mock.callCount() === 1) await writeFile(file, JSON.stringify(user('replaced')) + '\n');
    return loaded;
  });
  const [a, b] = await Promise.all([journal.load('s', 'logox'), journal.load('s', 'logox')]);
  assert.equal(a, b);
  assert.equal(a[0]?.text, 'replaced');
  assert.equal(reads.mock.callCount(), 2);
});

test('asynchronous history hashes yield and match exact array bytes for full and partial prefixes', async () => {
  const entries = Array.from({length: 1024}, (_, i) => ({i, text: '字💡"\n'.repeat(1024)}));
  let yielded = false;
  setImmediate(() => {yielded = true;});
  const frozen = await historySnapshotAsync(entries);
  assert.ok(yielded && Object.isFrozen(frozen));
  assert.equal(await prefixDigestAsync(frozen, frozen.length), digest(historySnapshot([...entries])));
  yielded = false;
  setImmediate(() => {yielded = true;});
  assert.equal(await prefixDigestAsync(frozen, 1000), prefixDigest(entries, 1000));
  assert.ok(yielded);
  const appended = await historySnapshotAsync([entries[0]!], frozen);
  assert.equal(digest(appended), exact([...entries, entries[0]]));
  yielded = false;
  setImmediate(() => {yielded = true;});
  assert.equal(await prefixDigestAsync(appended, 1000), prefixDigest(entries, 1000));
  assert.equal(await prefixDigestAsync(appended, frozen.length), digest(frozen));
  assert.equal(yielded, false, 'a local append reuses both validated ranges without rehashing history');
  const other = historySnapshot([{i: -1, text: 'other branch'}], frozen);
  assert.notEqual(await prefixDigestAsync(other, other.length), digest(appended));
  assert.equal(await prefixDigestAsync([], 0), exact([]));
});

test('external replacements, forks, truncation and sidecar edits invalidate warm projections', async t => {
  const {root, journal} = await fixture(t);
  await journal.append(user('a'));
  await journal.finish('s', 'logox', 'a', 'completed');
  const file = journal.path('s', 'logox');
  const before = await journal.load('s', 'logox');
  await journal.saveContext({version: 1, ...identity, sourceLength: 1, sourceHash: digest(before), folded: [], archives: []});
  assert.ok(await journal.loadContext('s', 'logox', before));
  await writeFile(file + '.context.json', '{}');
  await assert.rejects(journal.loadContext('s', 'logox', before));
  await writeFile(file + '.rounds.json', '[]');
  assert.deepEqual(await journal.rounds('s', 'logox', before), []);
  await writeFile(file, JSON.stringify(user('b')) + '\n');
  assert.equal((await journal.load('s', 'logox'))[0]?.text, 'b');
  const other = new Journal(root);
  await other.append(user('c'));
  assert.equal((await journal.load('s', 'logox')).length, 2);
  await other.fork('s', ['logox'], ['b']);
  assert.deepEqual((await journal.load('s', 'logox')).map(item => item.text), ['c']);
  await journal.append(user('d'));
  assert.deepEqual(journal.sourceLines('s', 'logox', 1, 2), {start: 3, end: 3});
  const after = await journal.load('s', 'logox');
  assert.equal(digest(after), exact(after));
  await truncate(file);
  assert.deepEqual(await journal.loadRaw('s', 'logox'), []);
  await assert.rejects(journal.load('s', 'logox'), /Branch line/);
  await writeFile(file, '{');
  await assert.rejects(journal.append(user('e')), /fully committed/);
});

test('array digest matches JSON bytes and notices a mutation inside a caller-owned entry', () => {
  const entries = [user('💡\n"'), {...user('b'), message: {role: 'user', text: 'b'}}];
  const before = digest(entries);
  assert.equal(before, exact(entries));
  entries[1]!.message!.text = 'changed';
  assert.notEqual(digest(entries), before);
  assert.equal(digest(entries), exact(entries));
  assert.equal(digest([]), exact([]));
});

test('cold chunked read assembles multi-chunk JSONL lines without losing trailing entries', async t => {
  const {root, journal} = await fixture(t);
  const large = 'x'.repeat(600 * 1024);
  await journal.append(user('before'));
  await journal.append(user(large));
  await journal.append(user('after'));
  const cold = new Journal(root);
  const loaded = await cold.load('s', 'logox');
  assert.equal(loaded.length, 3);
  assert.equal(loaded[0]?.text, 'before');
  assert.equal(loaded[1]?.text.length, large.length);
  assert.equal(loaded[1]?.text, large);
  assert.equal(loaded[2]?.text, 'after');
});
