import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {cacheLifetime, LONG_CACHE_MS, SHORT_CACHE_MS} from '../src/providers/cache.js';
import {cacheWait, settledForHarvest} from '../src/actors/facts.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {CacheClock} from '../src/context/cache-clock.js';
import {CacheKeeper, warmCosts, type KeepAliveReason, type KeepAliveWho} from '../src/kernel/cache-keepalive.js';
import {kernelPreferenceSchema, loadConfig} from '../src/config/config.js';
import type {CacheProfile, ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const MINUTE = 60_000;
const who: KeepAliveWho = {sessionId: 's', ownerId: 'logox', activityId: 'a', rootActivityId: 'a'};
const MODEL = JSON.stringify(['anthropic', 'claude-test']);
const dearRead = {models: {'anthropic/claude-test': {prices: {currency: 'USD', input: 3, output: 15, cache_read: 0.3, cache_write: 3.75}}}};
const request = (): ModelRequest => ({system: 'rules', tools: [], messages: [{role: 'user', text: 'hello'}], cacheKey: 'k'});

function fixture(options: {ttlMs: number; certain?: KeepAliveReason | false; store?: RuntimeStore}) {
  const calls: ModelRequest[] = [], times: number[] = [];
  const profile: CacheProfile = {ttlMs: options.ttlMs, replayable: true};
  const usage: ModelTurn['usage'] = {input: 100_000, output: 1, cacheRead: 100_000};
  const provider: Provider = {
    async cacheProfile() {return profile;},
    async respond(req) {calls.push(req); times.push(Date.now()); return {message: {role: 'assistant', text: ''}, stop: 'length', usage};},
  };
  const state = {certain: options.certain ?? 'peer' as KeepAliveReason | false};
  const clock = new CacheClock(() => ({ms: options.ttlMs, confidence: 'known'}));
  const asks = {isParked: () => false, awaited: () => []};
  const keeper = new CacheKeeper({clock, enabled: () => true, pricing: dearRead, charge: () => {},
    certain: actor => options.store ? cacheWait(options.store.getSnapshot(), [], actor, asks) : state.certain});
  const arm = (actor = who) => keeper.arm(actor, {request: request(), provider, model: MODEL, startedAt: Date.now(), usage: {input: 100_000, output: 5, cacheRead: 100_000}});
  return {calls, times, clock, keeper, state, arm};
}
const settle = async () => {for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));};
async function advance(ms: number) {mock.timers.tick(ms); await settle();}
/** Runs the clock forward in steps no longer than the warm delay, so every warm-up fires at its own time. */
async function run(ms: number, step = 30_000) {for (let elapsed = 0; elapsed < ms; elapsed += step) await advance(step);}
const withClock = (body: () => Promise<void>) => async () => {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  try {await body();} finally {mock.timers.reset();}
};

test('lifetime confidence: configured and Anthropic lifetimes are known, GPT lifetimes are conservative estimates, the rest is unknown', () => {
  const anthropic = {kind: 'anthropic' as const, model: 'claude-test', baseUrl: 'https://api.anthropic.com/v1'};
  assert.deepEqual(cacheLifetime(anthropic, {cacheRetention: {role: 'long'}}), {ms: LONG_CACHE_MS, confidence: 'known'});
  assert.deepEqual(cacheLifetime(anthropic, {cacheRetention: {role: 'short'}}), {ms: SHORT_CACHE_MS, confidence: 'known'});
  assert.deepEqual(cacheLifetime({kind: 'openai_compat', model: 'gpt-4.1', cacheTtlMs: 120_000}, {}), {ms: 120_000, confidence: 'known'}, 'the user setting wins');
  assert.deepEqual(cacheLifetime({kind: 'openai_compat', model: 'gpt-5.6'}, {}), {ms: 30 * MINUTE, confidence: 'estimated'});
  assert.deepEqual(cacheLifetime({kind: 'openai_compat', model: 'gpt-6.1-sol', cacheRetention: 'long'}, {}), {ms: 12 * 60 * MINUTE, confidence: 'estimated'});
  assert.deepEqual(cacheLifetime({kind: 'openai_compat', model: 'gpt-5.4'}, {}), {ms: 5 * MINUTE, confidence: 'estimated'});
  assert.deepEqual(cacheLifetime({kind: 'openai_compat', model: 'gpt-4o', cacheRetention: 'long'}, {}), {ms: 24 * 60 * MINUTE, confidence: 'estimated'});
  assert.equal(cacheLifetime({kind: 'openai_compat', model: 'deepseek-chat'}, {}), undefined);
});

test('a miss costs the 1h write price for a long lifetime, so a long cache may be warmed more often', () => {
  const short = warmCosts(100_000, MODEL, dearRead)!, long = warmCosts(100_000, MODEL, dearRead, true)!;
  assert.ok(long.miss > short.miss);
  assert.equal(long.warm, short.warm);
  assert.equal(warmCosts(100_000, JSON.stringify(['nobody', 'unknown']), dearRead), undefined, 'unknown prices never warm');
});

test('peer wait: a 1h cache is warmed too, with no time cap, until the warm-ups would cost one miss', withClock(async () => {
  const f = fixture({ttlMs: LONG_CACHE_MS, certain: 'peer'});
  await f.arm();
  await run(53 * MINUTE);
  assert.equal(f.calls.length, 0, 'not before 54 minutes');
  await run(2 * MINUTE);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.keeper.state(who)?.reason, 'peer');
  await run(20 * 60 * MINUTE, 60_000);
  const count = f.calls.length;
  assert.equal(count, 18, 'about eighteen 1h warm-ups equal one 1h miss, far beyond the old 60-minute cap');
  await run(3 * 60 * MINUTE, 60_000);
  assert.equal(f.calls.length, count, 'nothing after the cost limit');
  assert.equal(f.keeper.state(who), undefined);
}));

test('peer wait of a 5m cache stops at the cumulative cost, not at an hour', withClock(async () => {
  const f = fixture({ttlMs: 5 * MINUTE, certain: 'peer'});
  await f.arm();
  await run(90 * MINUTE);
  assert.equal(f.calls.length, 11);
  assert.equal(f.times.at(-1)! - 1_000_000, 11 * 270_000, 'the count is set by cost, not by the clock');
}));

for (const ownerId of ['logox', 'techne']) for (const kind of ['question', 'permission'] as const) {
  test(ownerId + ' warms only its own pending ' + kind + ' and stops once resolved', withClock(async () => {
    const store = new RuntimeStore(), actor = {...who, ownerId};
    const id = {sessionId: actor.sessionId, activityId: actor.activityId, ownerId};
    store.activities.create({...id, kind: ownerId === 'logox' ? 'director' : 'actor', title: 'task', status: 'waiting_input', stage: '', detail: ''});
    const f = fixture({ttlMs: SHORT_CACHE_MS, store});
    await f.arm(actor);
    assert.equal(f.keeper.state(actor), undefined, 'waiting_input alone cannot identify a human wait');
    const ticket = store.interactions.open({...id, kind, title: 'Input needed', ...(kind === 'question'
      ? {questions: [{id: 'q', header: 'Name', question: 'Which name?'}]}
      : {tool: 'Write', arguments: {}, reason: 'Confirm this write'})});
    const asks = {isParked: () => false, awaited: () => []};
    assert.equal(settledForHarvest(store.getSnapshot(), [], actor, asks), false);
    assert.equal(cacheWait(store.getSnapshot(), [], {...actor, activityId: 'another'}, asks), false);
    assert.equal(cacheWait(store.getSnapshot(), [], {...actor, ownerId: 'kalon'}, asks), false);
    assert.equal(f.keeper.state(actor)?.reason, 'answer');
    await run(5 * MINUTE);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]?.purpose, 'keepalive');
    store.interactions.cancel(ticket.requestId);
    assert.equal(f.keeper.state(actor), undefined);
    await run(5 * MINUTE);
    assert.equal(f.calls.length, 1);
  }));
}

test('a finished Director never pings when idle', withClock(async () => {
  const store = new RuntimeStore();
  store.activities.create({...who, kind: 'director', title: 'task', status: 'completed', stage: '', detail: ''});
  const f = fixture({ttlMs: SHORT_CACHE_MS, store});
  await f.arm();
  await run(10 * MINUTE);
  assert.equal(f.calls.length, 0);
}));

test('the same one-miss cost cap applies during an answer wait', withClock(async () => {
  const f = fixture({ttlMs: SHORT_CACHE_MS, certain: 'answer'});
  await f.arm(); await run(120 * MINUTE);
  assert.equal(f.calls.length, 11);
  assert.equal(f.keeper.state(who), undefined);
}));

test('a real request ends the stretch and starts a fresh cost count', withClock(async () => {
  const f = fixture({ttlMs: 5 * MINUTE, certain: 'answer'});
  await f.arm(); await run(4.6 * MINUTE);
  assert.equal(f.calls.length, 1);
  f.keeper.wake(who);
  assert.equal(f.keeper.state(who), undefined);
  await run(10 * MINUTE);
  assert.equal(f.calls.length, 1);
  await f.arm();
  assert.equal(f.keeper.state(who)?.spent, 0);
  assert.equal(f.clock.lastRefresh(who), Date.now(), 'the keeper remembers when the cache was last refreshed');
}));

test('invalid saved kernel settings leave the configured master switch in effect', async () => {
  const home = await mkdtemp(join(tmpdir(), 'logox-away-')), cwd = await mkdtemp(join(tmpdir(), 'logox-away-cwd-'));
  try {
    const warnings: string[] = [], quiet = (message: string) => {warnings.push(message);};
    await mkdir(join(home, '.logox'), {recursive: true});
    await writeFile(join(home, '.logox', 'config.toml'), '[kernel]\naway_keepalive_minutes = 90\ncache_keepalive = true\n');
    const loaded = await loadConfig(cwd, {}, {}, home, undefined, quiet);
    assert.equal('away_keepalive_minutes' in loaded.kernel, false);
    assert.equal(loaded.kernel.cache_keepalive, true);
    await writeFile(join(home, '.logox', 'kernel-preferences.json'), JSON.stringify({version: 1, away_keepalive_minutes: 15, cache_keepalive: false}));
    const saved = (await loadConfig(cwd, {}, {}, home, undefined, quiet)).kernel;
    assert.equal('away_keepalive_minutes' in saved, false);
    assert.equal(saved.cache_keepalive, true);
    assert.ok(warnings.some(message => message.includes('kernel settings')));
    assert.equal(kernelPreferenceSchema.safeParse({version: 1, away_keepalive_minutes: -5}).success, false);
    assert.equal(kernelPreferenceSchema.safeParse({version: 1, unknown: 1}).success, false);
  } finally {await rm(home, {recursive: true, force: true}); await rm(cwd, {recursive: true, force: true});}
});
