import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {contextPolicySchema} from '../src/config/config.js';
import {estimateText} from '../src/context/budget.js';
import {RESTORE_FILES, RESTORE_FILE_TOKENS, RESTORE_LOW_FRACTION, RESTORE_TOTAL_TOKENS} from '../src/context/file-restore.js';
import {ContextManager, type ContextOptions} from '../src/context/manager.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {RESTORED_FILES_HEADER} from '../src/prompts/compaction.js';
import type {ModelMessage, ModelRequest} from '../src/runtime/messages.js';
import {Journal} from '../src/store/journal.js';
import {Tools} from '../src/tools/index.js';

const SESSION = 's';
const base = {system: 'rules', tools: []};
const signal = new AbortController().signal;
const noModel = () => {throw new Error('A mechanical fold must not ask the model.');};
const T0 = 1_000_000_000_000;
const LIFETIME = 5 * 60_000;

async function workspace(window = 131072, keep = 0) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'logox-fold-restore-')));
  const journal = new Journal(join(directory, 'state'));
  const reads: string[][] = [];
  const clock = {now: T0 + LIFETIME};
  const options = (extra: Partial<ContextOptions> = {}, journalOverride = journal): ContextOptions => ({journal: journalOverride, maxOutput: 256, cwd: directory, now: () => clock.now,
    cacheLifetime: () => ({ms: LIFETIME, confidence: 'known'}), model: () => ({identity: 'test', window}), summarizer: noModel,
    policy: () => contextPolicySchema.parse({keep_recent_rounds: keep, keep_recent_tools: 0}),
    restored: (_identity, files) => {reads.push(files.map(file => file.path));}, ...extra});
  return {directory, journal, reads, clock, options, manager: new ContextManager(options()), cleanup: () => rm(directory, {recursive: true, force: true})};
}
type Workspace = Awaited<ReturnType<typeof workspace>>;
const file = (f: Workspace, name: string, text: string) => writeFile(join(f.directory, name), text).then(() => join(f.directory, name));
const lines = (count: number, tag = 'line') => Array.from({length: count}, (_, index) => `${tag} ${index + 1} ` + 'x'.repeat(20)).join('\n') + '\n';

interface Step {name?: 'Read' | 'Edit' | 'Write'; path: string; fail?: boolean}
let counter = 0;
/** One closed round whose assistant used the file tools on `steps`, then the round record. */
async function round(f: Workspace, owner: string, activityId: string, steps: readonly Step[], at = T0, pad = 0) {
  const id = {version: 1 as const, sessionId: SESSION, ownerId: owner, activityId, time: at};
  await f.journal.append({...id, role: 'user', text: 'task ' + activityId});
  for (const step of steps) {
    const callId = 'call-' + ++counter, name = step.name ?? 'Read';
    const args = name === 'Read' ? {file_path: step.path} : name === 'Edit' ? {file_path: step.path, old_string: 'a', new_string: 'b'} : {file_path: step.path, content: 'c'};
    const call: ModelMessage = {role: 'assistant', text: '', toolCalls: [{id: callId, name, arguments: JSON.stringify(args)}]};
    await f.journal.append({...id, role: 'assistant', text: '', message: call});
    const result: ModelMessage = {role: 'tool', callId, name, text: step.fail ? 'failed' : 'ok', isError: step.fail === true};
    await f.journal.append({...id, role: 'tool', text: result.text, message: result});
  }
  await f.journal.append({...id, role: 'assistant', text: 'work '.repeat(pad) + 'done ' + activityId + '\n\n<synopsis title="' + activityId + '">\nDone.\n</synopsis>'});
  await f.journal.finishRecord(SESSION, owner, activityId, 'completed');
}
const open = (f: Workspace, owner: string) => f.journal.append({version: 1, sessionId: SESSION, ownerId: owner, activityId: 'next', role: 'user', text: 'the next request', time: T0});
const identityOf = (owner: string) => ({sessionId: SESSION, ownerId: owner, activityId: 'next'});
const fold = (f: Workspace, owner = 'techne', manager = f.manager) => manager.roundStart(identityOf(owner), base, signal, {keepLast: false});
const requestOf = async (f: Workspace, owner = 'techne', manager = f.manager) => (await manager.prepare(identityOf(owner), base, signal)).request;
const restoredText = (request: ModelRequest) => request.messages.find(message => message.role === 'assistant' && message.text.startsWith(RESTORED_FILES_HEADER))?.text;
const sections = (text: string | undefined) => (text ?? '').split('\n\nFile: ').slice(1).map(part => part.split('\n')[0]!);

test('a warm Director neither snapshots files nor notifies the Edit guard before expiry', async () => {
  const f = await workspace(131072, 1);
  try {
    f.clock.now = T0;
    const path = await file(f, 'large.ts', lines(400));
    await round(f, 'logox', 'old', [{path}], T0, 1600);
    await round(f, 'logox', 'recent', [], T0, 3200);
    await open(f, 'logox');
    const manager = new ContextManager(f.options({policy: contextPolicySchema.parse({keep_recent_rounds: 1, max_budget_tokens: 11000})}));
    const before = await requestOf(f, 'logox', manager);
    await fold(f, 'logox', manager);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(await requestOf(f, 'logox', manager), before);
    // Expiry, not the changing size of a workspace file, permits a snapshot.
    f.clock.now = T0 + LIFETIME;
    await writeFile(path, 'short');
    await fold(f, 'logox', manager);
    assert.deepEqual(f.reads, [[path]]);
    assert.match(restoredText(await requestOf(f, 'logox', manager))!, /short/);
  } finally {await f.cleanup();}
});

test('files read or edited in the folded rounds come back most recent first, once each, and only when they are not in view in the kept rounds', async () => {
  const f = await workspace(131072, 1);
  try {
    const [a, b, c, d, e] = await Promise.all(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map(name => file(f, name, lines(5, name))));
    await round(f, 'logox', 'r1', [{path: a!}, {path: b!}, {path: d!}]);
    await round(f, 'logox', 'r2', [{name: 'Edit', path: c!}, {path: a!}, {path: e!, fail: true}]);
    await round(f, 'logox', 'r3', [{path: d!}]); // kept: d is still in view there
    await open(f, 'logox');
    const result = await f.manager.prepare(identityOf('logox'), base, signal, true);
    assert.equal(result.compacted, true);
    // a was touched last in r2 (after c); b only in r1; d is visible in the kept round r3; e failed.
    assert.deepEqual(sections(restoredText(result.request)), [a, c, b]);
    assert.deepEqual(f.reads, [[a, c, b]], 'the Edit guard is told the same files, in order');
    const text = restoredText(result.request)!;
    assert.match(text, /^File: .*a\.ts\n1: a\.ts 1 x{20}$/m, 'the numbering is the one Read prints');
    const index = result.request.messages.findIndex(message => message.text === text);
    assert.ok(result.request.messages.slice(0, index).some(message => message.text.startsWith('T2|')), 'it follows the last folded round');
    assert.ok(result.request.messages.slice(index + 1).some(message => message.text === 'task r3'), 'the kept round comes after it');
  } finally {await f.cleanup();}
});

test('a file written in a kept round is in view there and is not attached', async () => {
  const f = await workspace(131072, 1);
  try {
    const a = await file(f, 'a.ts', lines(5));
    await round(f, 'logox', 'r1', [{path: a}]);
    await round(f, 'logox', 'r2', [{name: 'Write', path: a}]);
    await open(f, 'logox');
    const result = await f.manager.prepare(identityOf('logox'), base, signal, true);
    assert.equal(restoredText(result.request), undefined, 'a Write in the kept round shows the model its own text');
  } finally {await f.cleanup();}
});

test('at most five files, 5,000 tokens each and 25,000 in all, cut with a marker that names the line range to Read', async () => {
  const f = await workspace();
  try {
    assert.deepEqual([RESTORE_FILES, RESTORE_FILE_TOKENS, RESTORE_TOTAL_TOKENS, RESTORE_LOW_FRACTION], [5, 5000, 25_000, 0.2]);
    const big = await file(f, 'big.ts', lines(3000, 'big'));
    const mid = await Promise.all(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map(name => file(f, name + '.ts', lines(150, name))));
    await round(f, 'techne', 'r1', [...mid.map(path => ({path})), {path: big}]);
    await open(f, 'techne');
    await fold(f);
    const request = await requestOf(f), text = restoredText(request)!;
    assert.deepEqual(sections(text), [big, ...mid.slice(-4).reverse()], 'five files, the newest first');
    const [first, ...rest] = text.split('\n\nFile: ').slice(1);
    assert.ok(estimateText(first!) <= RESTORE_FILE_TOKENS, 'the big file stays within its share');
    const marker = /\n\(Truncated after line (\d+) of 3001; Read (.+) with offset (\d+) for the rest\.\)$/.exec(first!);
    assert.ok(marker, 'the cut says how to read the rest');
    const shown = Number(marker[1]);
    assert.equal(marker[2], big);
    assert.equal(Number(marker[3]), shown + 1);
    assert.match(first!.split('\n').at(-2)!, new RegExp('^' + shown + ': big ' + shown + ' '), 'the last shown line is the one the marker names');
    assert.ok(shown > 100 && shown < 3001);
    assert.ok(rest.every(section => !section.includes('(Truncated')), 'a file that fits is shown whole');
    assert.ok(estimateText(text) <= RESTORE_TOTAL_TOKENS, 'the total cap holds');
  } finally {await f.cleanup();}
});

test('the total shrinks with a small window: never more than a fifth of the low watermark', async () => {
  const f = await workspace(8000);
  try {
    const paths = await Promise.all(['a', 'b', 'c'].map(name => file(f, name + '.ts', lines(120, name))));
    await round(f, 'techne', 'r1', paths.map(path => ({path})));
    await open(f, 'techne');
    await fold(f);
    const text = restoredText(await requestOf(f))!;
    assert.ok(text, 'something fits');
    assert.ok(estimateText(text) <= 4000 * RESTORE_LOW_FRACTION, 'low watermark of an 8,000 token window is 4,000');
    assert.ok(sections(text).length < 3);
  } finally {await f.cleanup();}
});

test('deleted, binary, non-UTF-8, image, oversized and offloaded files are skipped and do not count toward the five', async () => {
  const f = await workspace();
  try {
    const ok = await file(f, 'ok.ts', lines(5));
    const gone = await file(f, 'gone.ts', lines(5));
    const bin = join(f.directory, 'blob.dat'); await writeFile(bin, Buffer.from([1, 2, 0, 3, 4]));
    const latin = join(f.directory, 'latin.txt'); await writeFile(latin, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const png = join(f.directory, 'pic.png'); await writeFile(png, Buffer.from('not really a png'));
    const huge = await file(f, 'huge.txt', 'y'.repeat(300 * 1024));
    const offloadDir = join(f.directory, 'logox-scratchpad', 'abc', SESSION, 'techne', 'tool-results');
    await mkdir(offloadDir, {recursive: true});
    const offloaded = join(offloadDir, 'out.txt'); await writeFile(offloaded, 'big shell output\n');
    const empty = await file(f, 'empty.ts', '');
    await round(f, 'techne', 'r1', [{path: ok}, {path: gone}, {path: bin}, {path: latin}, {path: png}, {path: huge}, {path: offloaded}, {path: empty}, {path: join(f.directory, 'never-existed.ts')}, {path: f.directory}]);
    await rm(gone);
    await open(f, 'techne');
    await fold(f);
    assert.deepEqual(sections(restoredText(await requestOf(f))), [ok]);
  } finally {await f.cleanup();}
});

test('the snapshot is stable: later requests and later changes on disk replay the same bytes, with no second read', async () => {
  const f = await workspace();
  try {
    const a = await file(f, 'a.ts', lines(8, 'old'));
    await round(f, 'techne', 'r1', [{path: a}]);
    await open(f, 'techne');
    await fold(f);
    const first = await requestOf(f), text = restoredText(first)!;
    assert.match(text, /1: old 1 /);
    await writeFile(a, lines(8, 'new'));
    await utimes(a, new Date(T0 + 5000), new Date(T0 + 5000));
    await fold(f); // nothing new to fold: no second snapshot either
    const second = await requestOf(f), third = await requestOf(f);
    assert.equal(JSON.stringify(second.messages), JSON.stringify(first.messages), 'byte for byte, although the file changed');
    assert.equal(JSON.stringify(third.messages), JSON.stringify(first.messages));
    assert.equal(f.reads.length, 1, 'one fold, one registration');
    const state = await f.journal.loadContext(SESSION, 'techne', await f.journal.load(SESSION, 'techne'));
    assert.equal(state?.restored?.length, 1);
    assert.match(state!.restored![0]!.hash, /^[a-f0-9]{64}$/);
    // A later fold is the only thing that refreshes it, from the disk as it is then.
    await f.journal.append({version: 1, sessionId: SESSION, ownerId: 'techne', activityId: 'next', role: 'assistant', time: T0, text: 'ok\n\n<synopsis title="next">\nDone.\n</synopsis>'});
    await f.journal.finishRecord(SESSION, 'techne', 'next', 'completed');
    await f.journal.append({version: 1, sessionId: SESSION, ownerId: 'techne', activityId: 'later', role: 'user', text: 'again', time: T0});
    await f.manager.roundStart({sessionId: SESSION, ownerId: 'techne', activityId: 'later'}, base, signal, {keepLast: false});
    assert.match(restoredText((await f.manager.prepare({sessionId: SESSION, ownerId: 'techne', activityId: 'later'}, base, signal)).request)!, /1: new 1 /);
  } finally {await f.cleanup();}
});

test('a resumed session replays the stored snapshot, not the disk', async () => {
  const f = await workspace();
  try {
    const a = await file(f, 'a.ts', lines(8, 'old'));
    await round(f, 'techne', 'r1', [{path: a}]);
    await open(f, 'techne');
    await fold(f);
    const before = JSON.stringify((await requestOf(f)).messages);
    await rm(a);
    const resumed = new Journal(join(f.directory, 'state'));
    const manager = new ContextManager(f.options({}, resumed));
    assert.equal(JSON.stringify((await requestOf(f, 'techne', manager)).messages), before, 'identical bytes, even though the file is gone');
    assert.equal(f.reads.length, 1, 'a replay registers nothing: the views of a resumed process start empty, as they do for every history read');
  } finally {await f.cleanup();}
});

test('a re-attached file counts as read at its snapshot: an Edit right after passes the guard and a later outside change is still caught', async () => {
  const f = await workspace();
  const tools = new Tools(f.directory, undefined, new PermissionEngine(f.directory, 'creative'), {home: f.directory, dataDir: join(f.directory, 'data')});
  try {
    const a = await file(f, 'a.ts', lines(40, 'row'));
    // The actor read the file before; the fold makes it forget its views, and the restore then registers the snapshot.
    tools.snapshots.observe(a, Buffer.from(lines(40, 'row')), 'techne', SESSION, {from: 1, to: 40});
    const manager = new ContextManager(f.options({
      folded: identity => tools.forgetFileViews(identity.sessionId, identity.ownerId),
      restored: (identity, files) => tools.noteRestoredReads(identity.sessionId, identity.ownerId, files)}));
    await round(f, 'techne', 'r1', [{path: a}]);
    await open(f, 'techne');
    await fold(f, 'techne', manager);
    const snapshot = Buffer.from(lines(40, 'row'));
    assert.deepEqual(tools.snapshots.views.unseenIn(a, snapshot, 'techne', SESSION), [], 'the view is the snapshot: nothing unseen');
    await writeFile(a, lines(40, 'row').replace('row 7 ', 'ROW 7 '));
    assert.deepEqual(tools.snapshots.views.unseenIn(a, await import('node:fs/promises').then(fs => fs.readFile(a)), 'techne', SESSION), [{from: 7, to: 7}],
      'an outside change after the snapshot is unseen, so Edit refuses to overwrite it blind');
    // Without the restore callback the fold leaves no view at all (today's rules), which is why the guard is registered.
    const bare = new Tools(f.directory, undefined, new PermissionEngine(f.directory, 'creative'), {home: f.directory, dataDir: join(f.directory, 'data2')});
    bare.snapshots.observe(a, Buffer.from(lines(40, 'row')), 'techne', SESSION, {from: 1, to: 40});
    bare.forgetFileViews(SESSION, 'techne');
    assert.deepEqual(bare.snapshots.views.unseenIn(a, await import('node:fs/promises').then(fs => fs.readFile(a)), 'techne', SESSION), []);
  } finally {await f.cleanup();}
});

test('the cliff compaction restores files too, once it is applied', async () => {
  const f = await workspace(8000, 2);
  try {
    f.clock.now = T0;
    const a = await file(f, 'a.ts', lines(10, 'a')), b = await file(f, 'b.ts', lines(10, 'b')), c = await file(f, 'c.ts', lines(10, 'c'));
    await round(f, 'logox', 'r1', [{path: a}], T0 - 5000, 600);
    await round(f, 'logox', 'r2', [{path: b}], T0 - 4000, 600);
    await round(f, 'logox', 'r3', [{path: a}, {path: c}], T0 - 3000, 600); // c is read in a round the overview covers as well
    await round(f, 'logox', 'r4', [{path: c}], T0 - 2000, 600); // and again in a kept round
    await round(f, 'logox', 'r5', [], T0 - 1000, 600);
    await open(f, 'logox');
    const identity = identityOf('logox');
    const plan = (await f.manager.cliffPlan(identity, await requestOf(f, 'logox')))!;
    assert.ok(plan, 'a plan exists');
    assert.ok(await f.manager.stageFold(identity, plan, 'Goals: ship it. Constraints: none. Open work: docs.', await requestOf(f, 'logox'), T0));
    f.clock.now = T0 + LIFETIME;
    const request = await requestOf(f, 'logox');
    assert.ok(request.messages.some(message => message.text.startsWith('[Historical working overview')), 'the fold was applied');
    assert.deepEqual(sections(restoredText(request)), [a, b], 'a was touched last in r3 and b in r2; c is in view in the kept round r4');
    assert.deepEqual(f.reads, [[a, b]]);
    assert.ok(estimateText(restoredText(request)!) <= 4000 * RESTORE_LOW_FRACTION);
    // Restoring the full context puts the earlier saved view back, and with it no snapshot.
    assert.match(await f.manager.restoreFullContext(identity), /^Restored the full context/);
    assert.equal(restoredText(await requestOf(f, 'logox')), undefined);
  } finally {await f.cleanup();}
});
