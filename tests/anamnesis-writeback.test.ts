// Write-back reliability of a harvest or dream: an answer that did not end normally is never applied, and each memory write is judged on its own
// (written, yielded to a newer edit, not written, could not be read back) with real fault injection, a restart read-back and a bounded re-review.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryStore, type MemoryDraft, type MemoryScope} from '../src/anamnesis/memory.js';
import type {HarvestParts, HarvestReport, HarvestSource} from '../src/anamnesis/harvest.js';
import type {ResolvedModel} from '../src/anamnesis/model.js';
import {applyOperations} from '../src/anamnesis/operations.js';
import {AnamnesisRunner, MAX_HELD_REVIEWS} from '../src/anamnesis/runner.js';
import {WatermarkStore} from '../src/anamnesis/watermark.js';
import type {ModelTurn} from '../src/runtime/messages.js';
import {Journal, type HistoryEntry} from '../src/store/journal.js';

const SESSION = 'wb', OWNER = 'techne', KEY = 'draft-policy';
let tick = 0;
const human = (text: string): HistoryEntry => ({version: 1, sessionId: SESSION, ownerId: OWNER, time: ++tick * 1000, role: 'user', text, inputKind: 'human'});
const fact = (name: string, content: string) => ({name, type: 'project' as const, description: 'About ' + name, content});
const memoryAnswer = (...records: ReturnType<typeof fact>[]) => '<memory>' + JSON.stringify(records.map(record => ({op: 'save', ...record}))) + '</memory>';
const MEMORY_ONLY: HarvestParts = {recap: false, memory: true, skills: false};

type Turn = Pick<ModelTurn, 'stop'> & {text: string};
interface Fixture {
  root: string; cwd: string; home: string; journal: Journal; memory: MemoryStore; watermarks: WatermarkStore;
  /** What the next harvest answers; `during` runs while the model "thinks" (after the snapshot, before the answer is applied). */
  answer: {turn: Turn; during?: () => Promise<void>};
  skillCalls: number;
  runner(): AnamnesisRunner;
  harvest(parts?: HarvestParts): Promise<{stage: string; detail: string; report: HarvestReport | undefined}>;
  /** A restart: fresh stores on the same folders. */
  reopened(): {memory: MemoryStore; watermarks: WatermarkStore; runner: AnamnesisRunner};
  close(): Promise<void>;
}
async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'logox-writeback-'));
  const cwd = join(root, 'project'), home = join(root, 'home'), sessions = join(root, 'sessions');
  const journal = new Journal(sessions);
  await journal.append(human('Keep drafts for review, not publication.'));
  const transcriptModel: ResolvedModel = {provider: 'p', model: 'm', inherited: true, identity: '["p","m"]', respond: {async respond() {throw new Error('unused');}}};
  const make = (memory: MemoryStore, watermarks: WatermarkStore) => new AnamnesisRunner({sessionId: SESSION, cwd, journal, owners: async () => [OWNER], memory, watermarks,
    model: async () => transcriptModel, charge() {}, today: () => '2026-12-18',
    skills: {reviewFor: async () => ({text: '', targets: new Map()}), apply: async () => {f.skillCalls++; return {changes: [], refused: []};}} as never});
  const f: Fixture = {root, cwd, home, journal, memory: new MemoryStore(cwd, home), watermarks: new WatermarkStore(join(sessions, SESSION)),
    answer: {turn: {stop: 'complete', text: ''}}, skillCalls: 0,
    runner: () => make(f.memory, f.watermarks),
    async harvest(parts = MEMORY_ONLY) {
      const source: HarvestSource = {owner: OWNER, activityId: 'fork-17', ownerName: 'Techne', model: 'mock', parts, request: {system: '', tools: [], messages: [{role: 'user', text: 'Keep drafts'}]},
        reply: {role: 'assistant', text: 'Received.'}, provider: {respond: async () => {
          await f.answer.during?.();
          return {message: {role: 'assistant', text: f.answer.turn.text}, stop: f.answer.turn.stop};
        }}};
      const outcome = await f.runner().run({runId: 'r', sessionId: SESSION, kind: 'dream', manual: false, signal: new AbortController().signal, harvest: source, report() {}});
      return {stage: outcome.stage, detail: outcome.detail, report: outcome.harvest};
    },
    reopened() {
      const memory = new MemoryStore(cwd, home), watermarks = new WatermarkStore(join(sessions, SESSION));
      return {memory, watermarks, runner: make(memory, watermarks)};
    },
    close: () => rm(root, {recursive: true, force: true})};
  return f;
}
test('learning receipts follow the fork and committed bytes only; a transcript has no fork identity', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const receipts: unknown[] = [];
  f.memory = new MemoryStore(f.cwd, f.home, undefined, async (name, before, after, source) => {
    receipts.push({name, before, after, source});
  });
  await f.memory.save(fact('later', 'Old.'));
  f.answer.during = async () => {await f.memory.save(fact('later', 'Edited by hand.'));};
  f.answer.turn.text = memoryAnswer(fact(KEY, 'Review.'), fact('later', 'Stale.'));
  await f.harvest();
  const saved = await readFile(join(f.memory.dirFor('project'), KEY + '.md'));
  assert.deepEqual(receipts, [{name: KEY, before: null, after: saved,
    source: {actor: OWNER, via: 'harvest', activityId: 'fork-17', sessionId: SESSION}}]);
  await f.journal.append(human('Delete the draft policy.'));
  const runner = new AnamnesisRunner({sessionId: SESSION, cwd: f.cwd, journal: f.journal, owners: async () => [OWNER],
    memory: f.memory, watermarks: f.watermarks, charge() {}, model: async () => ({provider: 'p', model: 'm', inherited: true,
      identity: '["p","m"]', respond: {async respond() {return {stop: 'complete', message: {role: 'assistant',
        text: JSON.stringify({operations: [{op: 'delete', name: KEY}]})}};}}})});
  await runner.run({runId: 'manual', sessionId: SESSION, kind: 'dream', manual: true, signal: new AbortController().signal, report() {}});
  assert.deepEqual(receipts.slice(1), [{name: KEY, before: saved, after: null, source: {actor: 'anamnesis', via: 'dream', sessionId: SESSION}}]);
});

const contents = async (memory: MemoryStore) => Object.fromEntries((await memory.list('project')).map(record => [record.name, record.content]));
const reviewAgain = async (runner: AnamnesisRunner) => (await runner.harvestParts({recap: false, memory: true}, OWNER)).memory;
/** Fault injection around the real `MemoryStore.save` for one record: fail before writing, or lose the receipt after a real write. */
function inject(memory: MemoryStore, mode: 'before' | 'after', name = KEY, times = Infinity) {
  const save = memory.save.bind(memory);
  let left = times;
  memory.save = async (record: MemoryDraft, scope?: MemoryScope, guard?) => {
    const hit = record.name === name && left-- > 0;
    if (hit && mode === 'before') throw Object.assign(new Error('Simulated disk failure'), {code: 'EIO'});
    const path = await save(record, scope, guard);
    if (hit) throw new Error('Simulated missing receipt');
    return path;
  };
}

for (const [label, stop, text] of [
  ['the stream failed inside <skills>', 'other', memoryAnswer(fact(KEY, 'Review only.')) + '\n<skills>[{"op":"create","name":"rev'],
  ['the output limit stopped it before <skills>', 'length', memoryAnswer(fact(KEY, 'Review only.')) + '\n'],
  ['the stream failed after complete blocks', 'other', memoryAnswer(fact(KEY, 'Review only.')) + '\n<skills>[]</skills>'],
] as const) test('a harvest answer that did not end normally applies nothing and leaves the material for the next review: ' + label, async () => {
  const f = await fixture();
  try {
    f.answer.turn = {stop, text};
    await assert.rejects(f.harvest({recap: false, memory: true, skills: true}), /incomplete harvest answer[\s\S]*nothing was applied[\s\S]*reviewed again/);
    assert.deepEqual(await contents(f.memory), {});
    assert.equal(f.skillCalls, 0, 'the skills part was not applied either');
    assert.deepEqual(await f.watermarks.read(), {version: 1, recap: {}, dream: {}});
    assert.equal(await reviewAgain(f.runner()), true);
    // The same answer, ended normally (`tools` included: the text before a tool call is finished), is applied in full.
    for (const ended of ['tools', 'complete'] as const) {
      f.answer.turn = {stop: ended, text: memoryAnswer(fact(KEY, 'Review only, ' + ended + '.')) + '\n<skills>[]</skills>'};
      assert.equal((await f.harvest({recap: false, memory: true, skills: true})).stage, 'Saved 1 memory record');
    }
    assert.deepEqual(await contents(f.memory), {[KEY]: 'Review only, complete.'});
    assert.equal(f.skillCalls, 2);
    assert.equal(await reviewAgain(f.runner()), false);
  } finally {await f.close();}
});

test('a transcript recap or dream cut short is not saved and moves no mark', async () => {
  const f = await fixture();
  try {
    let turn: ModelTurn = {stop: 'length', message: {role: 'assistant', text: 'Drafts stay in review\n\nDone: policy'}};
    const runner = new AnamnesisRunner({sessionId: SESSION, cwd: f.cwd, journal: f.journal, owners: async () => [OWNER], memory: f.memory, watermarks: f.watermarks,
      model: async () => ({provider: 'p', model: 'm', inherited: true, identity: 'x', respond: {respond: async () => turn}}), charge() {}, gitStatus: async () => 'clean'});
    const run = (kind: 'recap' | 'dream') => runner.run({runId: kind, sessionId: SESSION, kind, manual: true, signal: new AbortController().signal, report() {}});
    await assert.rejects(run('recap'), /incomplete recap answer \(output limit reached\)/);
    turn = {stop: 'other', message: {role: 'assistant', text: JSON.stringify({operations: [{op: 'save', ...fact(KEY, 'Review only.')}]})}};
    await assert.rejects(run('dream'), /incomplete dream answer \(the stream did not end normally\)/);
    assert.deepEqual(await contents(f.memory), {});
    assert.deepEqual(await f.watermarks.read(), {version: 1, recap: {}, dream: {}});
    turn = {...turn, stop: 'complete'};
    assert.equal((await run('dream')).stage, 'Saved 1 memory record');
  } finally {await f.close();}
});

test('each write of one review is judged on its own; a restart reads back the same versions and the same review state', async () => {
  const cases = {
    control: {stage: 'Saved 2 memory records', policy: 'Review only.', again: false},
    correction: {stage: 'Saved 1 memory record, kept 1 newer edit', policy: 'Human correction.', again: false},
    'write failed': {stage: 'Saved 1 memory record, 1 not saved', policy: 'Old rule.', again: true},
    'receipt lost': {stage: 'Saved 2 memory records', policy: 'Review only.', again: false},
  } as const;
  for (const [mode, expected] of Object.entries(cases)) {
    const f = await fixture();
    try {
      await f.memory.save(fact(KEY, 'Old rule.'));
      if (mode === 'write failed') inject(f.memory, 'before');
      if (mode === 'receipt lost') inject(f.memory, 'after');
      if (mode === 'correction') f.answer.during = async () => {await new MemoryStore(f.cwd, f.home).save(fact(KEY, 'Human correction.'));};
      f.answer.turn = {stop: 'complete', text: memoryAnswer(fact(KEY, 'Review only.'), fact('unrelated', 'Unrelated detail.'))};
      const {stage, detail, report} = await f.harvest();
      assert.equal(stage, expected.stage, mode);
      assert.deepEqual(report!.changes.map(change => change.name).sort(), mode === 'control' || mode === 'receipt lost' ? [KEY, 'unrelated'] : ['unrelated'], mode);
      assert.deepEqual(report!.conflicts, mode === 'correction' ? [{scope: 'project', name: KEY, op: 'save'}] : undefined, mode);
      assert.deepEqual(report!.unsaved, mode === 'write failed' ? [{scope: 'project', name: KEY, op: 'save', status: 'failed', reason: 'EIO'}] : undefined, mode);
      if (mode === 'write failed') assert.match(detail, /Not saved\n• project\/draft-policy \(save\): EIO[\s\S]*offered to the next review again/);
      if (mode === 'correction') assert.match(detail, /Kept the newer version[^\n]*\n• project\/draft-policy/);
      // A restart: fresh stores read the files and the marks back; the index agrees with the files.
      const after = f.reopened();
      assert.deepEqual(await contents(after.memory), {[KEY]: expected.policy, unrelated: 'Unrelated detail.'}, mode);
      const index = await readFile(after.memory.indexPathFor('project'), 'utf8');
      assert.ok(index.includes('[draft-policy]') && index.includes('[unrelated]'), mode + ': index rebuilt');
      assert.equal(await reviewAgain(after.runner), expected.again, mode);
      const held = (await after.watermarks.read()).held?.[OWNER];
      assert.equal(held?.attempts, expected.again ? 1 : undefined, mode);
      if (expected.again) assert.deepEqual(Object.keys(held!.targets), ['save:project/' + KEY]);
    } finally {await f.close();}
  }
});

test('the re-review lands the failed write without rewriting what already landed, and releases the hold', async () => {
  const f = await fixture();
  try {
    await f.memory.save(fact(KEY, 'Old rule.'));
    inject(f.memory, 'before', KEY, 1);
    f.answer.turn = {stop: 'complete', text: memoryAnswer(fact(KEY, 'Review only.'), fact('unrelated', 'Unrelated detail.'))};
    assert.equal((await f.harvest()).stage, 'Saved 1 memory record, 1 not saved');
    const unrelated = join(f.memory.dirFor('project'), 'unrelated.md'), landed = (await stat(unrelated)).mtimeMs, bytes = await readFile(unrelated, 'utf8');
    assert.equal(await reviewAgain(f.runner()), true);
    // The model proposes both again: the identical record is not written a second time, the failed one lands now.
    const {stage, report} = await f.harvest();
    assert.equal(stage, 'Saved 1 memory record');
    assert.deepEqual(report!.changes.map(change => [change.kind, change.name]), [['updated', KEY]]);
    assert.equal((await stat(unrelated)).mtimeMs, landed);
    assert.equal(await readFile(unrelated, 'utf8'), bytes);
    assert.deepEqual(await contents(f.memory), {[KEY]: 'Review only.', unrelated: 'Unrelated detail.'});
    assert.equal(await reviewAgain(f.runner()), false);
    assert.deepEqual(await f.watermarks.read(), {version: 1, recap: {}, dream: {[OWNER]: 1}});
  } finally {await f.close();}
});

test('a re-review after restart must not undo a concurrent correction or repeat a successful skill when another write failed', async () => {
  const f = await fixture();
  try {
    await f.memory.save(fact('corrected', 'Old value'));
    inject(f.memory, 'before', KEY, 1);
    f.answer.turn = {stop: 'complete', text: memoryAnswer(fact('corrected', 'Stale draft'), fact(KEY, 'Review only.')) + '\n<skills>[]</skills>'};
    f.answer.during = async () => {await f.memory.save(fact('corrected', 'Human correction.'));};
    await f.harvest({...MEMORY_ONLY, skills: true});
    assert.equal((await contents(f.memory)).corrected, 'Human correction.');
    delete f.answer.during;
    const {runner} = f.reopened();
    f.runner = () => runner;
    await f.harvest(await runner.harvestParts({...MEMORY_ONLY, skills: true}, OWNER));
    assert.deepEqual(await contents(f.memory), {corrected: 'Human correction.', [KEY]: 'Review only.'});
    assert.equal(f.skillCalls, 1);
  } finally {await f.close();}
});

test('parallel mark updates keep other owners and their retry limits across restart', async () => {
  const f = await fixture();
  try {
    await f.watermarks.hold({techne: 2}, {'save:project/example': null});
    const {watermarks} = f.reopened();
    await Promise.all([watermarks.merge('dream', {kalon: 3}), f.watermarks.merge('dream', {logox: 4})]);
    await f.watermarks.save('recap', {techne: 2});
    assert.deepEqual(await watermarks.marks('dream'), {kalon: 3, logox: 4});
    assert.equal((await watermarks.held(['techne']))[0]?.attempts, 1);
  } finally {await f.close();}
});

test('editing the failed target between reviews wins, and later input remains eligible', async () => {
  const f = await fixture();
  try {
    await f.memory.save(fact(KEY, 'Old rule.'));
    inject(f.memory, 'before', KEY, 1);
    f.answer.turn = {stop: 'complete', text: memoryAnswer(fact(KEY, 'Stale draft'))};
    await f.harvest();
    await f.memory.save(fact(KEY, 'Human correction.'));
    await f.journal.append(human('A separate new decision.'));
    const {report} = await f.harvest();
    assert.equal(report?.conflicts?.[0]?.name, KEY);
    assert.equal((await contents(f.memory))[KEY], 'Human correction.');
    assert.equal((await f.watermarks.marks('dream'))[OWNER], 1);
    assert.equal(await reviewAgain(f.runner()), true);
  } finally {await f.close();}
});

test('a write that keeps failing holds the mark only a bounded number of reviews, then says it gave up', async () => {
  const f = await fixture();
  try {
    inject(f.memory, 'before');
    f.answer.turn = {stop: 'complete', text: memoryAnswer(fact(KEY, 'Review only.'))};
    for (let review = 1; review <= MAX_HELD_REVIEWS; review++) {
      const {stage, detail} = await f.harvest();
      assert.equal(stage, '1 memory record not saved');
      assert.match(detail, /offered to the next review again/);
      assert.equal(await reviewAgain(f.runner()), true, 'review ' + review);
    }
    const last = await f.harvest();
    assert.equal(last.stage, '1 memory record not saved');
    assert.match(last.detail, new RegExp('Still not saved after ' + (MAX_HELD_REVIEWS + 1) + ' reviews of this part of the session; it is not offered again\\.'));
    assert.deepEqual(last.report!.unsaved, [{scope: 'project', name: KEY, op: 'save', status: 'failed', reason: 'EIO'}]);
    assert.equal(await reviewAgain(f.runner()), false);
    assert.deepEqual(await f.watermarks.read(), {version: 1, recap: {}, dream: {[OWNER]: 1}});
    // New material is reviewed as usual, with a fresh allowance.
    await f.journal.append(human('Also keep a changelog.'));
    assert.equal(await reviewAgain(f.runner()), true);
  } finally {await f.close();}
});

test('a write that cannot be read back is reported as unconfirmed, not as saved or as failed', async () => {
  const f = await fixture();
  try {
    // A real file-system fault: the record path is a folder, so neither the write nor the read-back can succeed.
    await mkdir(join(f.memory.dirFor('project'), KEY + '.md'), {recursive: true});
    f.answer.turn = {stop: 'complete', text: memoryAnswer(fact(KEY, 'Review only.'), fact('unrelated', 'Unrelated detail.'))};
    const {stage, detail, report} = await f.harvest();
    assert.equal(stage, 'Saved 1 memory record, 1 not saved');
    assert.equal(report!.unsaved?.[0]?.status, 'unconfirmed');
    assert.match(detail, /• project\/draft-policy \(save, could not be read back\): E[A-Z]+/);
    assert.equal(await reviewAgain(f.runner()), true);
  } finally {await f.close();}
});

test('deletes are judged the same way: removed, kept for a newer edit, or not removed', async () => {
  const f = await fixture();
  try {
    for (const name of ['gone', 'edited', 'stuck']) await f.memory.save(fact(name, 'Old.'));
    const snapshot = await f.memory.snapshot();
    await f.memory.save(fact('edited', 'Edited by a person.'));
    const remove = f.memory.delete.bind(f.memory);
    f.memory.delete = async (name, scope, guard) => name === 'stuck' ? false : remove(name, scope, guard);
    const result = await applyOperations(f.memory, ['gone', 'edited', 'stuck'].map(name => ({op: 'delete', name})), undefined, {snapshot});
    assert.deepEqual(result.deleted, [{scope: 'project', name: 'gone'}]);
    assert.deepEqual(result.conflicts, [{scope: 'project', name: 'edited', op: 'delete'}]);
    assert.deepEqual(result.unsaved, [{scope: 'project', name: 'stuck', op: 'delete', status: 'failed', reason: 'not removed'}]);
    assert.deepEqual(await contents(f.memory), {edited: 'Edited by a person.', stuck: 'Old.'});
  } finally {await f.close();}
});
