import assert from 'node:assert/strict';
import test from 'node:test';
import {contextPolicySchema} from '../src/config/config.js';

const {replay, strategies} = await import(new URL('../../scripts/perf/context-replay.mjs', import.meta.url).href);
const {alignTrace} = await import(new URL('../../scripts/perf/context-trace.mjs', import.meta.url).href);
const policy = contextPolicySchema.parse({});
const profile = {maxTokens: 4000, output: {}, context: {effective: 100000}, cache: {ms: 3000}, prices: {currency: 'EUR', input: 4, output: 9, cache_read: 1, cache_write: 5}};
const frame = (round: number, time: number, tokens = 100) => ({round, time, start: true, key: 'a', base: 1000, output: 100, chunks: [{round, tokens, user: true}]});

test('replay counts an append once, invalidates on TTL or catalog change, and never charges a hypothetical price as metered usage', () => {
  const frames = [frame(1, 0), frame(2, 1000), frame(3, 4000), {...frame(4, 5000), key: 'b'}];
  for (const s of strategies) {
    const r = replay(frames, profile, policy, s);
    assert.equal(r.cached, 1100);
    assert.equal(r.input, 5000);
    assert.equal(r.uncached, 3900);
    assert.ok(Math.abs(r.estimatedCost.amount - (3900*4 + 1100 + 400*9)/1e6) < 1e-12);
    assert.equal(replay(frames, profile, policy, s, {ttl: 0}).cached, 0);
    assert.equal(replay(frames, {...profile, prices: undefined}, policy, s).estimatedCost, undefined);
    assert.ok(Math.abs(replay(frames, profile, policy, s, {write: 'short'}).estimatedCost.amount - (3900*5 + 1100 + 400*9)/1e6) < 1e-12);
  }
});

test('replay refuses unsafe prompts or impossible historical outputs; a price cliff never changes the safety watermark', () => {
  for (const s of strategies) {
    assert.equal(replay([frame(1, 0, 110000)], profile, policy, s).reason, 'input');
    assert.equal(replay([{...frame(1, 0), output: 4001}], profile, policy, s).reason, 'output');
  }
  const target = {...profile, prices: {...profile.prices, tiers: [{above: 20000, input: 8, output: 10, cache_read: 2}]}};
  const sample = [frame(1, 0, 18000), frame(2, 100), frame(3, 200), frame(4, 300, 3000)];
  assert.deepEqual(strategies, ['baseline', 'unified']);
  for (const s of strategies) {
    const r = replay(sample, target, policy, s, {restore: 0});
    assert.equal(r.high, 80000); assert.equal(r.routine, 0);
    assert.equal(replay([{...frame(1, 0, 78700), output: 20173}], {...target, maxTokens: 30000}, policy, s).reason, 'output');
  }
});

test('only the baseline rewrites a warm prefix before high; expiry and key changes break a repeat streak', () => {
  const hot = [16000, 16000, 15000, 11000, 11000, 11000].map((n, i) => frame(i + 1, i * 100, n));
  const run = (sample: typeof hot) => replay(sample, profile, policy, 'baseline', {restore: 0});
  const b = run(hot);
  assert.equal(b.hotRewrites, 3); assert.equal(b.repeatLarge, 2);
  assert.deepEqual(b.rewrites.filter((e: {repeat: boolean}) => e.repeat).map((e: {request: number}) => e.request), [5, 6]);
  const unified = (ttl: number) => replay(hot.slice(0, 5), profile, policy, 'unified', {restore: 0, ttl});
  assert.equal(unified(3000).hotRewrites, 0);
  assert.equal(unified(0).routine, 2);
  const spaced = (count: number) => run([...hot.slice(0, 4), ...Array.from({length: count}, () => ({...frame(4, 300, 0), start: false})), hot[4]!]);
  assert.equal(spaced(4).repeatLarge, 1);
  assert.equal(spaced(5).repeatLarge, 0);
  for (const reset of [hot.map((f, i) => i < 4 ? f : {...f, time: f.time + 3000}), hot.map((f, i) => i < 4 ? f : {...f, key: 'b'})]) {
    const c = run(reset);
    assert.equal(c.hotRewrites, 2); assert.equal(c.repeatLarge, 0);
    assert.equal(c.invalidated, 84000);
  }
});

test('pressure folds closed history first and archives protected results only as a last resort', () => {
  const run = (old: number, tokens: number) => replay([frame(1, 0, old), frame(2, 100), frame(3, 200),
    {...frame(4, 300), chunks: Array.from({length: 3}, () => ({round: 4, tokens, result: true}))}], profile, policy, 'unified', {restore: 0});
  assert.equal(run(50000, 12000).retainedResults, 3);
  assert.equal(run(30000, 18000).retainedResults, 2);
  assert.equal(run(30000, 26000).retainedResults, 0);
});

test('trace checks metering and pairs and never re-appends a rewritten prefix', () => {
  const usage = {input: 3000, output: 50, cacheRead: 1000, provider: 'p', model: 'm'};
  const req = {activityId: 'a', time: 1, system: [], sizes: {tools: 100, system: 10}, messages: [['abc', 2000, 'user']], result: {usage}};
  const data = [req, {...req, time: 2, messages: [['rewritten', 5000, 'assistant']]}];
  const entry = {role: 'assistant', activityId: 'a', usage, message: {role: 'assistant', text: 'ok', toolCalls: [{id: '1', name: 'Read', arguments: '{}'}]}};
  const tool = {message: {role: 'tool', name: 'Read', callId: '1', text: 'private value'}};
  const entries = [{message: {role: 'user', text: 'Go'}}, entry, tool, entry];
  const trace = alignTrace(data, entries);
  assert.deepEqual(trace.counts, {requests: 2, rounds: 1, batches: 1, results: 1});
  assert.equal(trace.frames[1].chunks.length, 2);
  assert.equal(trace.actual.uncached, 4000);
  assert.doesNotMatch(JSON.stringify(trace), /private value/);
  assert.throws(() => alignTrace(data, [entry, entry]), /Incomplete tool batch/);
  assert.throws(() => alignTrace(data, [entry, tool, {...entry, activityId: 'b'}]), /mismatch/);
});
