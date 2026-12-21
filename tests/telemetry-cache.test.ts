import assert from 'node:assert/strict';
import {appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import type {ActorContext} from '../src/actors/ensemble.js';
import {PermissionGuard, type PersistedRecord} from '../src/permissions/guard.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {loadConfig} from '../src/config/config.js';
import {createTestApplication, projectData, waitForSnapshot} from './runtime-fixture.js';
import {UsageLedger, usageFileName} from '../src/context/usage.js';
import {workbenchFrame} from '../src/commands/workbench.js';
import {workbenchFixture} from './workbench-fixture.js';
import {SkillUsage} from '../src/resources/skill-usage.js';
import {DIRECTOR_ID as ownerId} from '../src/runtime/director-id.js';
import {programDigest, ProgramVerifications} from '../src/store/program-usage.js';
import {previousWeekSummary, readTelemetrySummary, refreshTelemetrySummary, type TelemetryOptions} from '../src/store/telemetry-cache.js';

const sessionId = 's1', time = Date.parse('2026-06-01T02:00:00Z');
const call = {id: 'x', name: 'Read', arguments: '{"file_path":"secret.txt"}'};
const usage = {model: 'fixture', input: 130, output: 9, cacheRead: 40, cacheWrite: 0};
const entry = {version: 1, ownerId, sessionId, time, text: 'private text'};
const assistant = {...entry, role: 'assistant', usage: {...usage, provider: 'local'}, message: {role: 'assistant', text: entry.text, toolCalls: [call]}};
const tool = {...entry, role: 'tool', message: {role: 'tool', name: 'Read', callId: call.id, text: entry.text, isError: false},
  step: {call, elapsedMs: 100, state: 'completed', title: 'Read'}};
const line = (item: unknown) => JSON.stringify(item) + '\n';

async function project(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'logox-telemetry-')), dataDir = join(home, 'project-data');
  const options: TelemetryOptions = {home, dataDir, sessionId, now: time};
  const state = join(dataDir, 'state'), sessions = join(state, 'sessions'), dir = join(sessions, sessionId);
  await mkdir(join(dir, 'subagents'), {recursive: true});
  t.after(async () => {await refreshTelemetrySummary(options); await rm(home, {recursive: true, force: true});});
  return {home, dataDir, state, sessions, dir, options, ledger: join(dir, 'director.jsonl'), cache: join(dir, 'telemetry.json')};
}

test('windowed actor tools compare complete UTC weeks and bound trace metadata without persisting receipts', async t => {
  const {options, ledger, cache} = await project(t);
  const week = {...options, window: {label: '7d' as const}};
  const day = 86_400_000;
  const old = {...tool, time: time - 7 * day, step: {...tool.step, state: 'failed', disposition: 'timeout'}};
  await writeFile(ledger, line(old) + Array.from({length: 12}, (_, i) => line({...tool, time: time - i})).join(''));
  const now = await refreshTelemetrySummary(week);
  const current = now.actors[ownerId]!.tools!['tool:Read']!;
  const prior = previousWeekSummary(now)!;
  assert.equal(current.topLevelNonScriptCalls, 12);
  assert.deepEqual(current.recent?.map(t => t.time), [0, 1, 2, 3, 4, 5].map(i => time - i));
  assert.equal(current.outcomes.timeout, 0);
  assert.equal(prior.actors[ownerId]?.tools?.['tool:Read']?.outcomes.timeout, 1);
  assert.equal(prior.assets.tools['tool:Read']?.resultTokens?.samples, 1);
  assert.equal(current.daily?.length, 1);
  assert.equal(now.actors[ownerId]?.daily?.length, 1);
  assert.equal(now.daily?.length, 2);
  const raw = await readFile(cache, 'utf8');
  assert.doesNotMatch(raw, /private text|secret.txt|file_path/);
  const loaded = await refreshTelemetrySummary(week);
  assert.deepEqual(loaded, now);
  assert.deepEqual(previousWeekSummary(loaded), prior);
  assert.equal(previousWeekSummary(await refreshTelemetrySummary(options)), undefined);
  await appendFile(ledger, line({...tool, time: undefined}));
  const unknown = await refreshTelemetrySummary(week);
  assert.equal(previousWeekSummary(unknown), undefined);
  assert.ok(unknown.coverage.missingFields.includes('time'));
});

test('telemetry snapshot eviction retains recently used entries', async t => {
  const {options} = await project(t), jobs = new Set<Promise<unknown>>();
  const read = (i: number) => readTelemetrySummary({...options, sessionId: 'lru-' + i}, jobs);
  const first = read(0), second = read(1);
  for (let i = 2; i < 64; i++) read(i);
  assert.equal(read(0), first);
  read(64);
  assert.equal(read(0), first);
  assert.notEqual(read(1), second);
  await Promise.all(jobs);
});

test('switching KPI windows reuses all cached UTC days without writing the calendar or replacing shards', async t => {
  const {options, dir, ledger, sessions, cache} = await project(t);
  const ms = 86_400_000, today = Math.floor(time / ms);
  await writeFile(ledger, line(tool) + line({...tool, time: time - 120 * ms}));
  const other = join(sessions, 's2');
  await mkdir(other);
  await writeFile(join(other, 'director.jsonl'), line({...tool, sessionId: 's2', time: time - 12 * ms}));
  const snapshot = async () => Promise.all([dir, other].map(async root => {
    const file = join(root, 'telemetry.json');
    return [await readdir(root), (await stat(file, {bigint: true})).mtimeNs, await readFile(file, 'utf8')];
  }));
  const all = await refreshTelemetrySummary({...options, window: {label: 'all'}});
  assert.deepEqual(all.daily, [120, 12, 0].map(offset => ({day: today - offset, calls: 1, tokens: 0, sessions: 1})));
  const saved = await snapshot(), raw = await readFile(cache, 'utf8');
  assert.equal(JSON.parse(raw).schemaVersion, 3);
  assert.doesNotMatch(raw, /"daily"/);
  for (const label of ['7d', '30d', 'all'] as const) {
    const view = await refreshTelemetrySummary({...options, window: {label}});
    assert.equal(view.team.totalTopLevelNonScriptCalls, label === '7d' ? 1 : label === '30d' ? 2 : 3);
    assert.deepEqual(view.daily, all.daily);
  }
  assert.deepEqual((await refreshTelemetrySummary(options)).daily, [all.daily![0], all.daily![2]]);
  assert.deepEqual(await snapshot(), saved);
});

test('cold snapshot does not wait, complete-line cursor survives a crash, and incremental equals rebuild', async t => {
  const {options, ledger, cache} = await project(t);
  const raw = Buffer.from(line(assistant) + line(tool) + line(assistant));
  await writeFile(ledger, raw.subarray(0, raw.length - 3));
  assert.equal(readTelemetrySummary(options).coverage.sessionsStaleOrPending, 1);
  const first = await refreshTelemetrySummary(options);
  assert.equal(first.team.totalTopLevelNonScriptCalls, 1);
  assert.equal(first.coverage.sessionsStaleOrPending, 1);
  const before = await readFile(cache, 'utf8');
  assert.doesNotMatch(before, /private text|secret.txt/);
  assert.equal(JSON.parse(before).sources['director.jsonl'].cursor.lines, 2);
  await appendFile(ledger, raw.subarray(raw.length - 3));
  await appendFile(ledger, line(tool) + line(assistant) + line(tool));
  const next = await refreshTelemetrySummary(options);
  assert.equal(next.coverage.sessionsStaleOrPending, 0);
  assert.equal(next.team.totalTopLevelNonScriptCalls, 3);
  assert.equal(next.actors[ownerId]?.singleCallStreakCount, 1);
  for (const torn of [before, '{', before.replace('"boundsVersion":1', '"boundsVersion":2')]) {
    await writeFile(cache, torn);
    assert.deepEqual(await refreshTelemetrySummary(options), next);
  }
  await rm(cache);
  assert.deepEqual(await refreshTelemetrySummary(options), next);
  assert.deepEqual(await refreshTelemetrySummary(options), next);
});

test('authoritative whole-file usage replaces its shard without counting ledger, auxiliary or Automa tokens', async t => {
  const {options, dir, state, ledger, cache} = await project(t);
  await writeFile(ledger, line(assistant) + line({...tool, step: {...tool.step, state: 'failed', disposition: 'denied'}}));
  await writeFile(join(dir, 'usage.jsonl'), line({ownerId, usage}));
  await writeFile(join(dir, 'subagents', 'automa.jsonl'), line({event: 'message', principal: ownerId, time, usage}));
  await writeFile(join(dir, 'permissions.jsonl'), ['paused', 'deny'].map(decision => line({owner: ownerId, callId: 'x', decision})).join(''));
  const root = join(state, 'usage');
  const usageLedger = new UsageLedger(root, assert.fail);
  const record = {...usage, id: 'a', time, category: 'task' as const};
  usageLedger.record(sessionId, ownerId, record);
  await usageLedger.flush();
  const snap = await refreshTelemetrySummary(options);
  assert.equal(snap.team.usage.inputTokens, 130);
  assert.equal(snap.assets.tools['tool:Read']?.outcomes.denied, 1);
  const file = join(root, usageFileName(sessionId, ownerId));
  await writeFile(file, JSON.stringify([{...record, input: 180}]));
  assert.equal((await refreshTelemetrySummary(options)).team.usage.inputTokens, 180);
  await writeFile(file, '[');
  const stale = await refreshTelemetrySummary(options);
  assert.equal(stale.coverage.sessionsStaleOrPending, 1);
  assert.equal(stale.team.usage.inputTokens, 180);
  await rm(file);
  assert.equal((await refreshTelemetrySummary(options)).team.usage.inputTokens, 0);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(cache, 'utf8')).sources).sort(), ['director.jsonl', 'subagents/automa.jsonl']);
});

test('a corrupt journal settles independently of usage and healthy sessions and recovers on the next refresh', async t => {
  const {options, ledger, sessions, state} = await project(t);
  const all = {...options, window: {label: 'all' as const}};
  await writeFile(ledger, '{broken\n');
  const second = join(sessions, 's2');
  await mkdir(second);
  await writeFile(join(second, 'director.jsonl'), line({...tool, sessionId: 's2'}));
  const meter = new UsageLedger(join(state, 'usage'), assert.fail);
  meter.record(sessionId, ownerId, {...usage, id: 'a', time, category: 'task'});
  await meter.flush();
  const partial = await refreshTelemetrySummary(all);
  assert.equal(partial.coverage.sessionsStaleOrPending, 0);
  assert.ok(partial.coverage.missingFields.includes('journal'));
  assert.equal(partial.team.totalTopLevelNonScriptCalls, 1);
  assert.equal(partial.team.usage.inputTokens, 130);
  assert.equal(partial.coverage.sessionsIncluded, 2);
  await writeFile(ledger, '{broken');
  const truncated = await refreshTelemetrySummary(all);
  for (const telemetry of [partial, truncated]) {
    const page = workbenchFrame(null, {...workbenchFixture(), telemetry});
    const dashboard = page.tabs[2]!.lines.join('\n');
    assert.match(dashboard, /Partial session history/);
    assert.doesNotMatch(dashboard, /Updating|Indexing/);
  }
  await writeFile(ledger, line(tool));
  const repaired = await refreshTelemetrySummary(all);
  assert.equal(repaired.coverage.sessionsStaleOrPending, 0);
  assert.ok(!repaired.coverage.missingFields.includes('journal'));
  assert.equal(repaired.team.totalTopLevelNonScriptCalls, 2);
  assert.equal(repaired.team.usage.inputTokens, 130);
});

test('truncation, replacement, deleted sources and deleted sessions invalidate only their contributions', async t => {
  const {options, ledger, sessions} = await project(t);
  const all = {...options, window: {label: 'all' as const}};
  const second = join(sessions, 's2');
  await mkdir(second);
  await writeFile(join(second, 'director.jsonl'), line({...tool, sessionId: 's2'}));
  await writeFile(ledger, line(tool).repeat(4));
  assert.equal((await refreshTelemetrySummary(all)).team.totalTopLevelNonScriptCalls, 5);
  await writeFile(ledger, line(tool));
  assert.equal((await refreshTelemetrySummary(all)).team.totalTopLevelNonScriptCalls, 2);
  await writeFile(ledger + '.new', line(assistant));
  await rename(ledger + '.new', ledger);
  const replaced = await refreshTelemetrySummary(all);
  assert.equal(replaced.team.totalTopLevelNonScriptCalls, 1);
  assert.equal(replaced.coverage.sessionsIncluded, 2);
  await rm(ledger);
  assert.equal((await refreshTelemetrySummary(all)).coverage.sessionsIncluded, 1);
  await rm(second, {recursive: true});
  assert.equal((await refreshTelemetrySummary(all)).team.totalTopLevelNonScriptCalls, 0);
});

test('SkillUsage deduplicates tagged activations across reloads, without inferring an actor from visibility', async t => {
  const {home, dataDir, options} = await project(t);
  const cwd = join(home, 'project'), dir = join(cwd, '.logox', 'skills');
  await mkdir(dir, {recursive: true});
  const read = async (name: string, actorId?: string) => {
    const file = join(dir, name + '.md');
    await writeFile(file, 'test');
    const meter = new SkillUsage({home, dataDir, cwd, resources: {skillAt: () => undefined}, now: () => time});
    meter.read(file, {sessionId, activityId: 'a', ...(actorId ? {actorId} : {})});
    await meter.idle();
  };
  await read('alpha', ownerId);
  await read('alpha', ownerId);
  await read('alpha', 'techne');
  await read('beta');
  const result = await refreshTelemetrySummary({...options, skills: [{name: 'beta', scope: 'project', visibleActors: ['techne'], stale: true}]});
  assert.equal(result.assets.skills['skill:project:alpha']?.activations, 2);
  assert.deepEqual(result.assets.skills['skill:project:alpha']?.byActor, {[ownerId]: 1, techne: 1});
  assert.equal(result.actors.techne?.topSkills[0]?.assetId, 'skill:project:alpha');
  assert.equal(result.assets.skills['skill:project:beta']?.byActor, undefined);
  assert.equal(result.assets.skills['skill:project:beta']?.stale, true);
});

test('permission records correlate by call id and only a new explicit denial note emits feedback', async t => {
  const {home} = await project(t);
  const records: PersistedRecord[] = [];
  let notes = 0;
  const guard = new PermissionGuard(new PermissionEngine(home, 'default'), {
    persist: (_, record) => records.push(record), onFeedback: () => {notes++;},
  });
  const context: ActorContext = {ownerId, sessionId, callId: 'first', activityId: 'a', history: [], signal: new AbortController().signal,
    say() {}, report() {}, async record() {}, async permission() {return false;},
    async ask() {return {status: 'cancelled', reason: 'fixture'};}, async askPermission() {return {decision: 'deny', note: 'Use a local fixture.'};}};
  const target = {tool: 'unknown', paths: [], risky: true};
  assert.equal(await guard.authorize(target, {}, context), false);
  assert.equal(await guard.authorize(target, {}, {...context, callId: 'repeat'}), false);
  assert.equal(notes, 1);
  assert.deepEqual(records.map(record => record.callId), ['first', 'repeat']);
});

test('independent verification facts are validated and compared with live revisions', async t => {
  const {dataDir, options} = await project(t);
  const checks = new ProgramVerifications(dataDir);
  const fact = {name: 'check', revision: programDigest('v1'), checkDigest: programDigest('test'), passed: true,
    evidenceRef: 'local-check', verifiedAt: new Date(time).toISOString(), by: ownerId};
  await assert.rejects(checks.record({...fact, revision: 'bad'}));
  await checks.record(fact);
  const result = await refreshTelemetrySummary({...options, currentRevisions: {check: programDigest('v2')}});
  assert.equal(result.assets.programs['program:check']?.verification.status, 'changed_since_check');
});

test('sub-day custom intervals clip both file formats without replacing complete UTC buckets', async t => {
  const {options, state, ledger, cache} = await project(t);
  await writeFile(ledger, line(tool) + line({...tool, time: time + 1000}) + line({...tool, time: 1}) + line({...tool, time: undefined}));
  const meter = new UsageLedger(join(state, 'usage'), assert.fail);
  for (let i = 0; i < 2; i++) meter.record(sessionId, ownerId, {...usage, id: String(i), time: time + i * 1000, category: 'task'});
  await meter.flush();
  const full = await refreshTelemetrySummary(options);
  const original = await readFile(cache, 'utf8');
  const clipped = await refreshTelemetrySummary({...options, window: {label: 'custom', from: new Date(time + 1).toISOString()}});
  assert.equal(clipped.team.totalTopLevelNonScriptCalls, 1);
  assert.equal(clipped.team.usage.inputTokens, 130);
  assert.deepEqual(clipped.daily, full.daily);
  assert.ok(clipped.coverage.missingFields.includes('time'));
  assert.equal(await readFile(cache, 'utf8'), original);
  assert.deepEqual(await refreshTelemetrySummary(options), full);
});

test('a real Script settlement persists a revision and only a successful undo produces an action', async t => {
  const {home} = await project(t);
  const cwd = join(home, 'workspace'), dir = join(cwd, '.logox', 'programs');
  await mkdir(dir, {recursive: true});
  await writeFile(join(dir, 'trial.js'), 'return 42');
  const config = await loadConfig(cwd, {tools: {script: true}, permissions: {mode: 'creative'}, provider: {model: 'fixture', context_window: 24000}}, {}, cwd, home);
  let turn = 0;
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home, boundary: cwd}, authPath: join(home, 'auth.json'),
    provider: {async respond() {
      if (turn++ === 0) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'id', name: 'Script',
        arguments: JSON.stringify({description: 'Check', code: 'await use("trial"); await tools.Write({file_path:"trial.txt",content:"ok"}); return "y".repeat(20000)'})}]}};
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }}});
  try {
    await app.submit('Run the check.');
    await waitForSnapshot(app.store, snapshot => snapshot.activities.at(-1)?.status === 'completed');
    await new Promise<void>(resolve => setImmediate(resolve));
    await app.submit('/undo');
    app.surfaces.cancel();
    await app.submit('/undo');
  } finally {await app.close();}
  const view = await refreshTelemetrySummary({sessionId: app.sessionId, home, dataDir: await projectData(cwd, home)});
  assert.equal(view.assets.programs['program:trial']?.returned, 1);
  assert.equal(view.assets.programs['program:trial']?.revisions[0]?.revision, programDigest('return 42'));
  assert.equal(view.actors[ownerId]?.undoCount, 1);
  assert.equal(view.actors[ownerId]?.offloads, 1);
});

test('opening reads one snapshot regardless of history length and shares a single catch-up', async t => {
  const {options, ledger} = await project(t);
  for (const n of [1, 5000]) {
    await writeFile(ledger, line(tool).repeat(n));
    const snapshot = await refreshTelemetrySummary(options);
    assert.equal(snapshot.team.totalTopLevelNonScriptCalls, n);
    assert.ok(Object.isFrozen(snapshot.assets.tools));
    const job = refreshTelemetrySummary(options);
    for (let i = 0; i < 1000; i++) assert.equal(readTelemetrySummary(options), snapshot);
    assert.equal(refreshTelemetrySummary(options), job);
    await job;
  }
});
