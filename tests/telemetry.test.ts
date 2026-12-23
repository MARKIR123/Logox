import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {parseMemoryFile, serializeMemoryFile} from '../src/anamnesis/memory.js';
import type {UsageRecord} from '../src/context/budget.js';
import {DIRECTOR_ID} from '../src/runtime/director-id.js';
import {usageSchema} from '../src/resources/skill-usage.js';
import {aggregateTelemetry, skillShards, eventShard, journalShard, mergeLatency, summarizeDailyActivity, taskShard, usageShard, verificationFor,
  workerShard, type TelemetryShard} from '../src/runtime/telemetry.js';
import {programAssetId, skillAssetId, toolAssetId} from '../src/runtime/workbench-contracts.js';
import type {HistoryEntry} from '../src/store/journal.js';
import {programDigest, programRunSchema} from '../src/store/program-usage.js';

const now = Date.parse('2026-06-10T00:00:00Z'), sessionId = 'one', ownerId = 'techne';
const query = {sessionId, now};

test('shared tools keep actor outcomes, Script children, evidence and estimates separate', () => {
  const direct = {...result(37), activityId: 'activity'};
  const script = {name: 'Script', id: 'parent', arguments: '{}'};
  const parent: HistoryEntry = {...entry, role: 'tool', text: 'outer',
    message: {role: 'tool', name: 'Script', callId: 'parent', text: 'outer', isError: false},
    step: {title: 'Script', state: 'completed', call: script, elapsedMs: 50, script: [
      {call, toolRevision: 'a'.repeat(64), text: 'only a preview', elapsedMs: 17, state: 'failed', disposition: 'timeout'},
    ]}};
  const team = summarize(journalShard([direct, parent]), workerShard([
    {principal: 'kalon', time: now - 1, event: 'tool', call, text: 'abcd', isError: true},
    {principal: 'kalon', time: now, event: 'tool', call, text: 'abcdefgh', isError: false},
    {principal: 'kalon', time: now, event: 'script-child', call, toolRevision: 'b'.repeat(64), disposition: 'denied'},
  ]));
  const a = team.actors.techne!, b = team.actors.kalon!;
  const mine = a.tools?.['tool:Read']!, theirs = b.tools?.['tool:Read']!, all = team.assets.tools['tool:Read']!;
  assert.deepEqual([mine.outcomes.failed, mine.outcomes.timeout, theirs.outcomes.failed, theirs.outcomes.timeout], [0, 1, 1, 0]);
  assert.deepEqual([mine.scriptSubCalls, mine.topLevelNonScriptCalls, a.scriptBlocks, all.byActor], [1, 1, 1, {techne: 2, kalon: 3}]);
  assert.deepEqual(mine.resultTokens, {samples: 1, total: 0, mean: 0});
  assert.equal(theirs.resultTokens?.samples, 2);
  assert.equal(all.resultTokens?.mean, theirs.resultTokens!.total / 3);
  assert.equal(mine.recent?.find(t => t.child)?.callId, 'parent');
  assert.equal(mine.recent?.find(t => t.child)?.revision, 'a'.repeat(64));
  assert.equal(mine.recent?.find(t => !t.child)?.revision, undefined);
  assert.equal(theirs.recent?.find(t => t.child)?.revision, 'b'.repeat(64));
  assert.equal(mine.recent?.find(t => !t.child)?.activityId, 'activity');
  assert.equal(theirs.recent?.every(t => t.worker && !t.callId), true);
  assert.equal(theirs.daily?.at(-1)?.samples, 1);
  assert.equal(all.daily?.at(-1)?.samples, 3);
  assert.equal(a.daily?.at(-1)?.calls, 2);
  assert.equal(b.daily?.at(-1)?.calls, 2);
  assert.equal(all.latency.sampleCount, 2);
  assert.doesNotMatch(JSON.stringify(team), /preview|outer|abcd|file_path/);
});

test('skill activity stays with its source; revisions overlap without inflating totals', () => {
  const current = 'a'.repeat(64), previous = 'b'.repeat(64);
  const row = {name: 'shared', sessionId, time: now, actorId: ownerId};
  const user = skillShards('user', usageSchema.parse({version: 1, activations: {
    a: {...row, activityId: 'a', source: 'built-in', revisions: [previous, current]},
    b: {...row, activityId: 'b', source: 'built-in', revisions: [previous]},
    c: {...row, activityId: 'c'},
  }})).get(sessionId)!;
  const project = skillShards('project', usageSchema.parse({version: 1, activations: {
    d: {...row, activityId: 'd', source: 'project', revisions: [current, 'unknown', 'unknown']},
  }})).get(sessionId)!;
  const summary = aggregateTelemetry([{sessionId, sources: [user, project]}], query);
  const assets = summary.assets.skills;
  assert.equal(assets['skill:user:shared']?.activations, 1);
  assert.equal(assets['skill:project:shared']?.activations, 1);
  assert.deepEqual(assets['skill:project:shared']?.byActorRevision, {[ownerId]: {unknown: 1, [current]: 1}});
  assert.equal(assets['skill:built-in:shared']?.activations, 2);
  assert.deepEqual(assets['skill:built-in:shared']?.byRevision, {[previous]: 2, [current]: 1});
  assert.equal(assets['skill:user:shared']?.byRevision, undefined);
  assert.equal(assets['skill:user:shared']?.unknownRevision, 1);
  assert.deepEqual(assets['skill:user:shared']?.byActorRevision, {[ownerId]: {unknown: 1}});
  assert.equal(summary.actors[ownerId]?.topSkills.length, 3);
  assert.equal(assets['skill:built-in:shared']?.repeatSessions, undefined);
  const extra = skillShards('user', usageSchema.parse({version: 1, activations: {
    e: {...row, sessionId: 'two', activityId: 'e', source: 'built-in', actorId: 'kalon', revisions: [previous]},
    f: {...row, sessionId: 'two', activityId: 'f', source: 'built-in', revisions: ['c'.repeat(64)]},
    g: {...row, sessionId: 'two', activityId: 'g', source: 'user', revisions: [current]},
    h: {...row, sessionId: 'three', activityId: 'h', source: 'built-in', revisions: [previous, current]},
  }}));
  const reuse = (ids: string[]) => aggregateTelemetry([{sessionId, sources: [user, project]},
    ...ids.map(id => ({sessionId: id, sources: [extra.get(id)!]}))], {...query, window: {label: '7d'}}).assets.skills;
  assert.equal(reuse(['two'])['skill:built-in:shared']?.repeatSessions, undefined);
  assert.deepEqual(reuse(['two', 'three'])['skill:built-in:shared']?.byActorRevision, {
    [ownerId]: {[previous]: 3, [current]: 2, ['c'.repeat(64)]: 1}, kalon: {[previous]: 1},
  });
  assert.deepEqual({...reuse(['two', 'three'])['skill:built-in:shared']?.repeatSessions}, {[ownerId]: 2});
  assert.equal(reuse(['two', 'three'])['skill:user:shared']?.repeatSessions, undefined);
});
const summarize = (...sources: TelemetryShard[]) => aggregateTelemetry([{sessionId, sources}], query);
const row: UsageRecord = {id: '1', model: 'local/test', category: 'task', input: 100, output: 10, cacheRead: 80, cacheWrite: 0, time: now};
const config = {models: {'local/test': {prices: {currency: 'USD', input: 1, output: 2}}, 'local/free': {prices: {currency: 'EUR', input: 0, output: 0, cache_read: 0}}}};
const entry = {version: 1 as const, sessionId, ownerId, time: now, text: ''};
const call = {name: 'Read', id: 'c', arguments: '{"file_path":"a.ts"}'};
const result = (ms: number): HistoryEntry => ({...entry, role: 'tool', message: {role: 'tool', name: 'Read', callId: 'c', text: '', isError: false},
  step: {title: 'Read', state: 'completed', call, elapsedMs: ms}});

test('daily points count each source once, distinct sessions and no duplicate cache or reasoning tokens', () => {
  const day = Math.floor(now / 86_400_000);
  const {time, ...unknown} = result(40);
  const sources = [journalShard([result(40), unknown, {...result(40), time: now - 1}]),
    usageShard(ownerId, [{...row, reasoning: 5}], config),
    workerShard([{event: 'script-child', principal: ownerId, time: now, call}])];
  const sessions = [{sessionId, sources}, {sessionId: 'second', sources: [journalShard([result(30)])]}];
  const session = aggregateTelemetry(sessions, query);
  assert.deepEqual(session.daily, [{day: day - 1, calls: 1, tokens: 0, sessions: 1}, {day, calls: 2, tokens: 110, sessions: 1}]);
  const all = aggregateTelemetry(sessions, {...query, window: {label: 'all'}});
  assert.deepEqual(all.daily?.at(-1), {day, calls: 3, tokens: 110, sessions: 2});
  assert.equal(all.team.totalTopLevelNonScriptCalls, 4, 'undated results still count in all-time KPIs');
  assert.ok(all.coverage.missingFields.includes('time'));
  assert.ok(Object.isFrozen(all.daily) && Object.isFrozen(all.daily?.[0]));
});

test('UTC streaks ignore empty and future days and break at gaps, call-count ties favour the latest day', () => {
  const daily = [1, 2, 3, 4, 7, 8, 9].map((day, i) => ({day, calls: [2, 5, 1, 0, 5, 0, 99][i]!, sessions: 1, tokens: day === 8 ? 10 : 0}));
  assert.deepEqual(summarizeDailyActivity(daily, 8), {activeDays: 5, longestStreak: 3, currentStreak: 2, busiestDay: daily[4]});
  assert.equal(summarizeDailyActivity(daily, 6).currentStreak, 0);
  assert.deepEqual(summarizeDailyActivity([], 8), {activeDays: 0, longestStreak: 0, currentStreak: 0, busiestDay: undefined});
});

test('weighted cache rates, replay reset, partial, free and unpriced calls use only metered requests', () => {
  const usage = usageShard(ownerId, [{...row, reasoning: 20}, {...row, id: '2', input: 900, cacheRead: 20, model: 'local/free'},
    {...row, id: '3', input: 0, cacheRead: 0, model: 'unknown/not-priced'}], config);
  const summary = summarize(usage);
  assert.equal(summary.team.usage.cacheHitRate, .1);
  assert.equal(summary.team.usage.reasoningTokens, 20);
  assert.equal(summary.team.usage.unpricedCalls, 1);
  assert.deepEqual(summary.team.usage.costs, [
    {currency: 'USD', estimated: .00012, partialCount: 1, zeroCostCount: 0},
    {currency: 'EUR', estimated: 0, partialCount: 0, zeroCostCount: 1},
  ]);
  assert.equal(summary.actors.techne?.replayedReasoningTokens, 20);
  const absent = summarize(usageShard(ownerId, [{...row, input: 0, cacheRead: 0}], config));
  assert.equal(absent.team.usage.cacheHitRate, undefined);
  assert.equal(absent.team.usage.reasoningTokens, undefined);
  assert.equal(absent.actors.techne?.replayedReasoningTokens, undefined);
  assert.equal(absent.actors.techne?.compactions, undefined);
  assert.equal(absent.actors.techne?.singleCallStreakCount, undefined);
  assert.equal(absent.team.dispatchFailed, undefined);
});

test('streaks, waits, outcomes and tool time survive arbitrary cursor boundaries', () => {
  const entries: HistoryEntry[] = [{...entry, role: 'user'}];
  for (let i = 0; i < 4; i++) {
    entries.push({...entry, time: now + i * 50 + 10, role: 'assistant', message: {role: 'assistant', text: '', toolCalls: [call]}},
      {...result(40), time: now + (i + 1) * 50});
  }
  const shard = journalShard(entries.slice(3), journalShard(entries.slice(0, 3)));
  assert.deepEqual(shard, journalShard(entries));
  const a = summarize(shard).actors.techne!;
  assert.deepEqual([a.singleCallStreakCount, a.longestSingleCallStreak, a.modelWaitMs, a.toolMs, a.rapidSameFileRereads], [1, 4, 40, 160, 3]);
  const worker = workerShard((['denied', 'timeout', 'skipped', 'error'] as const).map(disposition => ({
    principal: ownerId, event: 'tool', time: now, call, isError: true, disposition,
  })));
  const unexecuted = workerShard([{principal: ownerId, event: 'tool', time: now, call, unexecuted: true}]);
  assert.deepEqual(summarize(shard, worker, unexecuted).assets.tools['tool:Read']?.outcomes,
    {succeeded: 4, failed: 1, denied: 1, skipped: 1, unexecuted: 1, timeout: 1});
});

test('histograms use a single pooled rank, never an average of session p95s', () => {
  const a = journalShard(Array.from({length: 99}, () => result(51))), b = journalShard([result(55_000)]);
  const full = aggregateTelemetry([{sessionId, sources: [a]}, {sessionId: 'two', sources: [b]}], {...query, window: {label: 'all'}});
  const latency = full.assets.tools['tool:Read']!.latency;
  assert.equal(latency.p95Ms, 100);
  assert.equal(latency.p50Ms, 100);
  assert.deepEqual(latency.counts, [0, 99, 0, 0, 0, 0, 0, 0, 1, 0]);
  assert.deepEqual(mergeLatency([a, b].map(s => summarize(s).assets.tools['tool:Read']!.latency)), latency);
  assert.throws(() => mergeLatency([{...latency, boundsVersion: 2 as 1}]));
});

test('direct, aliased and Script MCP calls share one asset without changing program or file identities', () => {
  const remote = {...call, name: 'mcp', arguments: '{"action":"call","server":"demo-api","tool":"fetch_item"}'};
  const short = {...call, name: 'demo-api/fetch_item', arguments: '{}'};
  const script = {...call, name: 'Script'};
  const ledger = journalShard([{...entry, role: 'tool', message: {role: 'tool', text: '', callId: 'c', name: 'Script', isError: false},
    step: {title: 'Script', call: script, state: 'completed', elapsedMs: 10,
      script: [short, remote].map(call => ({call, state: 'completed' as const, elapsedMs: 5, text: ''}))}}]);
  const worker = workerShard([remote, {...call, name: 'mcp__demo-api__fetch_item'}].map(call =>
    ({principal: ownerId, event: 'tool', time: now, call})));
  const summary = summarize(ledger, worker);
  const id = 'tool:mcp:demo-api:fetch_item';
  assert.deepEqual(Object.keys(summary.assets.tools), [id]);
  const asset = summary.assets.tools[id]!;
  assert.deepEqual([asset.topLevelNonScriptCalls, asset.scriptSubCalls, asset.outcomes.succeeded], [2, 2, 4]);
  assert.deepEqual(summary.actors[ownerId]!.topTools.map(r => [r.assetId, r.count]), [[id, 4]]);
  assert.equal(toolAssetId('ops/build'), 'tool:ops/build');
  assert.equal(programAssetId('ops/build'), 'program:ops/build');
  const file = workerShard([{principal: ownerId, event: 'script-child', time: now, call: {...call, name: 'src/main.ts'}}]);
  assert.deepEqual(Object.keys(summarize(file).assets.tools), ['tool:src/main.ts']);
});

test('Script parent excluded, MCP identified by server and method, program sessions unique across sources and revisions', () => {
  const name = 'ops/build', revision = programDigest('1'), checkDigest = programDigest('check');
  const run = programRunSchema.parse({name, revision, actorId: ownerId, outcome: 'returned', worker: false, durationMs: 249});
  const script = {...call, name: 'Script'};
  const remote = {...call, name: 'mcp', arguments: '{"server":"a","tool":"check","action":"call"}'};
  const ledger = journalShard([result(10), {...entry, role: 'tool', message: {role: 'tool', text: '', callId: 'x', name: 'Script', isError: false},
    step: {title: 'Script', call: script, state: 'completed', elapsedMs: 500, programRuns: [run],
      script: [{call: remote, text: '', state: 'completed', elapsedMs: 40}]}}]);
  const workers = workerShard([{event: 'tool', call: script, principal: ownerId, time: now, programRuns: [{...run, worker: true, outcome: 'blocked'}]},
    {event: 'script-child', principal: ownerId, time: now, call: {...remote, arguments: '{"server":"b","tool":"check"}'}}]);
  const check = {name, revision, passed: true, checkDigest, evidenceRef: 'ref', verifiedAt: new Date(now).toISOString(), by: DIRECTOR_ID};
  const summary = aggregateTelemetry([{sessionId, sources: [ledger, workers]}, {sessionId: 'two', sources: [workerShard([
    {event: 'tool', call: script, principal: ownerId, time: now, programRuns: [{...run, revision: programDigest('2'), outcome: 'threw'}]}])]}],
    {...query, window: {label: 'all'}, currentRevisions: {[name]: programDigest('2')}}, [check]);
  const a = summary.actors.techne!, p = summary.assets.programs[programAssetId(name)]!;
  assert.equal(a.scriptCoverageRate, 2 / 3);
  assert.equal(a.scriptBlocks, 3);
  assert.deepEqual(Object.keys(summary.assets.tools).sort(), ['tool:Read', 'tool:mcp:a:check', 'tool:mcp:b:check']);
  assert.ok(a.topTools.every(r => summary.assets.tools[r.assetId]));
  assert.equal(a.topPrograms[0]?.assetId, p.assetId);
  assert.deepEqual([p.sessionCount, p.returned, p.threw, p.blocked, p.viaAutoma, p.revisions.length], [2, 1, 1, 1, 1, 2]);
  assert.equal(p.verification.status, 'changed_since_check');
  assert.equal(verificationFor(check, revision).status, 'verified');
  assert.equal(verificationFor(check).status, 'unknown');
  assert.equal(verificationFor({...check, passed: false}, revision).status, 'unverified');
  assert.equal(verificationFor().status, 'unknown');
  assert.equal(toolAssetId('mcp__a__check'), toolAssetId('mcp', 'a', 'check'));
  assert.throws(() => toolAssetId('mcp'));
  assert.notEqual(skillAssetId('project', name), skillAssetId('user', name));
});

test('explicit actions, dispatch terminals and UTC windows only count recorded evidence', () => {
  const tasks = taskShard([{activityId: 'a', ownerId, time: now, prompt: 'undo compaction rework', source: 'test', status: 'completed',
    actorDispatch: {dispatcher: DIRECTOR_ID, order: 1}}]);
  const events = eventShard((['compaction', 'offload', 'undo', 'rework', 'feedback'] as const).map((action, i) =>
    ({...entry, action, id: randomUUID(), kind: 'task_notice', time: now - i * 8 * 86_400_000})));
  const sessions = [{sessionId, sources: [tasks, events]}];
  assert.equal(summarize(tasks).actors.techne?.undoCount, undefined);
  const seven = aggregateTelemetry(sessions, {...query, window: {label: '7d'}});
  assert.equal(seven.actors.techne?.compactions, 1);
  assert.equal(seven.actors.techne?.offloads, undefined);
  assert.equal(seven.team.dispatchSucceeded, 1);
  const month = aggregateTelemetry(sessions, {...query, window: {label: '30d'}});
  assert.equal(month.actors.techne?.reworkCount, 1);
  assert.equal(month.actors.techne?.undoCount, 1);
  assert.equal(aggregateTelemetry(sessions, {...query, window: {label: 'custom', to: '2026-06-01'}}).actors.techne?.compactions, undefined);
});

test('decision metadata round-trips independently of authorship', () => {
  const fields = {description: 'test', content: 'decision', type: 'feedback' as const, learnedBy: ownerId,
    reason: 'explicit preference', provenance: 'review/123', recordedAt: new Date(now).toISOString(), visibleScope: 'team'};
  assert.deepEqual(parseMemoryFile(serializeMemoryFile({name: 'choice', ...fields})), fields);
});
