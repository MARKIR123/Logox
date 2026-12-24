import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {MemoryStore} from '../src/anamnesis/memory.js';
import {changesPage, harvestRequest, parseHarvestAnswer, type HarvestSource} from '../src/anamnesis/harvest.js';
import {HARVEST_INSTRUCTIONS, HARVEST_INSTRUCTION_BOTH, HARVEST_INSTRUCTION_MEMORY, HARVEST_INSTRUCTION_RECAP} from '../src/anamnesis/prompts.js';
import type {ResolvedModel} from '../src/anamnesis/model.js';
import {AnamnesisRunner} from '../src/anamnesis/runner.js';
import {Anamnesis, type AnamnesisDriver} from '../src/anamnesis/service.js';
import {WatermarkStore} from '../src/anamnesis/watermark.js';
import {loadConfig, type ModelSettings} from '../src/config/config.js';
import {CacheClock} from '../src/context/cache-clock.js';
import {CacheKeeper, type KeepAliveReason, type KeepAliveWho} from '../src/kernel/cache-keepalive.js';
import {HarvestTiming, type HarvestRun} from '../src/kernel/harvest-timing.js';
import {createProvider} from '../src/providers/http.js';
import {flushFingerprints, type FingerprintRecord} from '../src/providers/fingerprint.js';
import type {CacheProfile, ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {cacheLook} from '../src/tui/status/statusbar.js';
import {Journal, type HistoryEntry} from '../src/store/journal.js';
import {createTestApplication as createApplication, waitForSnapshot} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

const MINUTE = 60_000;
const who: KeepAliveWho = {sessionId: 's', ownerId: 'logox', activityId: 'a', rootActivityId: 'a'};
const MODEL = JSON.stringify(['anthropic', 'claude-test']);
const cheapRead = {models: {'anthropic/claude-test': {prices: {currency: 'USD', input: 3, output: 15, cache_read: 0.03, cache_write: 3.75}}}};
const REPLY = {role: 'assistant' as const, text: 'All done.'};
const request = (): ModelRequest => ({system: 'rules', tools: [], messages: [{role: 'user', text: 'hello'}], cacheKey: 'k'});
const settle = async () => {for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));};
async function advance(ms: number) {mock.timers.tick(ms); await settle();}
async function run(ms: number, step = 30_000) {for (let elapsed = 0; elapsed < ms; elapsed += step) await advance(step);}
const withClock = (body: () => Promise<void>) => async () => {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  try {await body();} finally {mock.timers.reset();}
};

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Timing: when the harvest fires, on top of the cache keeper.
// ---------------------------------------------------------------------------------------------------------------------------------------------
function timingRig(options: {ttlMs: number; certain?: KeepAliveReason | false; replayable?: boolean; lifetimeMs?: number | null; decline?: boolean; pricing?: typeof cheapRead}) {
  const pings: number[] = [], starts: number[] = [], cancelled: number[] = [];
  const profile: CacheProfile | undefined = options.replayable === false ? undefined : {ttlMs: options.ttlMs, replayable: true};
  const usage: ModelTurn['usage'] = {input: 100_000, output: 1, cacheRead: 100_000};
  const provider: Provider = {
    async cacheProfile() {return profile;},
    async respond() {pings.push(Date.now()); return {message: {role: 'assistant', text: ''}, stop: 'length', usage};},
  };
  const state = {certain: options.certain ?? false as KeepAliveReason | false, finish: undefined as ((applied: boolean) => void) | undefined};
  const lifetimeMs = options.lifetimeMs === null ? undefined : options.lifetimeMs ?? options.ttlMs;
  const clock = new CacheClock(() => lifetimeMs === undefined ? undefined : {ms: lifetimeMs, confidence: 'known'});
  const timing = new HarvestTiming({
    clock, settled: () => !state.certain,
    async start() {
      if (options.decline) return undefined;
      starts.push(Date.now());
      return {finished: new Promise<boolean>(resolve => {state.finish = resolve;}), cancel() {cancelled.push(Date.now());}} satisfies HarvestRun;
    },
  });
  const keeper = new CacheKeeper({clock, enabled: () => true, certain: () => state.certain, pricing: options.pricing ?? cheapRead, charge: () => {}, harvest: timing});
  const arm = () => keeper.arm(who, {request: request(), provider, model: MODEL, startedAt: Date.now(), usage: {input: 100_000, output: 5, cacheRead: 100_000}, reply: REPLY});
  return {pings, starts, cancelled, state, timing, keeper, clock, arm};
}

test('an idle Director harvests at the cache cliff (0.9 x lifetime) and nothing is pinged', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE});
  await r.arm();
  await run(4 * MINUTE);
  assert.deepEqual(r.starts, []);
  await run(MINUTE);
  assert.deepEqual(r.starts.map(at => at - 1_000_000), [270_000], 'at 4.5 minutes, the cache cliff');
  assert.deepEqual(r.pings, [], 'idle time never triggers a ping');
  assert.deepEqual(r.timing.phase(who), {state: 'running'});
  r.state.finish!(true);
  await settle();
  assert.deepEqual(r.timing.phase(who), {state: 'done', at: Date.now()});
}));

test('a provider the keeper cannot replay keeps its own timer at the same cliff', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE, replayable: false});
  await r.arm();
  await run(4 * MINUTE);
  assert.deepEqual(r.starts, []);
  await run(MINUTE);
  assert.deepEqual(r.starts.map(at => at - 1_000_000), [270_000]);
  assert.deepEqual(r.pings, []);
}));

test('an estimated or known lifetime longer than the keeper knows: the harvest cliff follows the lifetime the application reports', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE, replayable: false, lifetimeMs: 30 * MINUTE});
  await r.arm();
  await run(26 * MINUTE);
  assert.deepEqual(r.starts, []);
  await run(2 * MINUTE);
  assert.deepEqual(r.starts.map(at => at - 1_000_000), [27 * MINUTE]);
}));

for (const certain of ['peer', 'answer'] as const) test('a ' + certain + ' wait allows pings and prevents harvest', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE, certain});
  await r.arm();
  await run(60 * MINUTE);
  assert.ok(r.pings.length > 0);
  assert.deepEqual(r.starts, []);
  const standalone = timingRig({ttlMs: 5 * MINUTE, replayable: false, certain});
  await standalone.arm();
  await run(10 * MINUTE);
  assert.deepEqual(standalone.starts, []);
}));

test('an unknown price disables warming but still allows an idle harvest', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE, pricing: {models: {}} as never});
  await r.arm();
  await run(10 * MINUTE);
  assert.deepEqual(r.pings, []);
  assert.deepEqual(r.starts.map(at => at - 1_000_000), [270_000]);
  const peer = timingRig({ttlMs: 5 * MINUTE, certain: 'peer', pricing: {models: {}} as never});
  await peer.arm();
  await run(10 * MINUTE);
  assert.deepEqual(peer.starts, [], 'a peer wait never harvests');
}));

test('a declined idle harvest never triggers a ping', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE, decline: true});
  await r.arm();
  await run(120 * MINUTE);
  assert.equal(r.pings.length, 0);
  assert.deepEqual(r.starts, []);
}));

test('an unknown lifetime schedules the harvest at the one-hour fallback cliff', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE, replayable: false, lifetimeMs: null});
  await r.arm();
  await run(53 * MINUTE);
  assert.deepEqual(r.starts, []);
  await run(MINUTE);
  assert.deepEqual(r.starts, [1_000_000 + 54 * MINUTE]);
}));

test('a real request of the Director cancels a scheduled harvest, a running one and the widget state', withClock(async () => {
  const early = timingRig({ttlMs: 5 * MINUTE, replayable: false});
  await early.arm();
  await run(2 * MINUTE);
  early.keeper.wake(who);
  await run(10 * MINUTE);
  assert.deepEqual(early.starts, [], 'woken before the cliff');

  const running = timingRig({ttlMs: 5 * MINUTE, replayable: false});
  await running.arm();
  await run(5 * MINUTE);
  assert.equal(running.starts.length, 1);
  running.keeper.wake(who);
  assert.equal(running.cancelled.length, 1, 'a running harvest is cancelled');
  assert.equal(running.timing.phase(who), undefined);
  running.state.finish!(false); await settle();
  assert.equal(running.timing.phase(who), undefined);

  const finished = timingRig({ttlMs: 5 * MINUTE, replayable: false});
  await finished.arm();
  await run(5 * MINUTE);
  finished.state.finish!(true); await settle();
  assert.equal(finished.timing.phase(who)?.state, 'done');
  finished.keeper.wake(who);
  assert.equal(finished.timing.phase(who), undefined, '"harvested" lasts until the next real request');
}));

test('a manual fork moves the harvest timer, and extends the manual fork window', withClock(async () => {
  for (const replayable of [false, true]) {
    const r = timingRig({ttlMs: 5 * MINUTE, replayable});
    await r.arm();
    await run(2 * MINUTE);
    const start = Date.now();
    r.clock.refresh(who, start);
    await run(3 * MINUTE);
    assert.ok(r.timing.warm(who.sessionId, who.ownerId));
    assert.deepEqual(r.starts, []);
    await run(1.5 * MINUTE);
    assert.deepEqual(r.starts, [start + 4.5 * MINUTE]);
    r.keeper.dispose();
  }
}));

test('a reply that still carries tool calls is never harvested', withClock(async () => {
  const r = timingRig({ttlMs: 5 * MINUTE, replayable: false});
  await r.keeper.arm(who, {request: request(), provider: {async respond() {throw new Error('unused');}}, model: MODEL, startedAt: Date.now(),
    usage: {input: 100_000, output: 5, cacheRead: 100_000}, reply: {role: 'assistant', text: '', toolCalls: [{id: 'c', name: 'Read', arguments: '{}'}]}});
  await run(10 * MINUTE);
  assert.deepEqual(r.starts, []);
}));

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The service: idle clocks defer to a planned harvest; a harvest never queues.
// ---------------------------------------------------------------------------------------------------------------------------------------------
test('a harvest never queues: not over another run, not twice for one actor, not after close; a companion harvest ignores a busy foreground', async () => {
  const store = new RuntimeStore();
  let busy = false;
  const driver: AnamnesisDriver = {async run(context) {await delay(5, undefined, {signal: context.signal}); return {stage: 'x', detail: ''};}};
  const service = new Anamnesis('s', store, driver, () => busy, {});
  const source = {request: request(), reply: REPLY, provider: {async respond() {throw new Error('unused');}} as Provider, model: MODEL, parts: {recap: true, memory: false}};
  const first = service.startHarvest(source);
  assert.ok(first, 'free to start');
  assert.equal(service.startHarvest(source), undefined, 'one harvest per actor');
  const companion = service.startHarvest({...source, owner: 'techne', ownerName: 'Techne', parts: {recap: false, memory: true}});
  assert.ok(companion, 'another actor harvests at the same time');
  await Promise.all([first.done, companion.done]);
  busy = true;
  assert.equal(service.startHarvest(source), undefined, 'the Director waits for its tasks');
  const second = service.startHarvest({...source, owner: 'kalon', ownerName: 'Kalon', parts: {recap: false, memory: true}});
  assert.ok(second, 'a companion does not');
  await service.pause();
  await service.close();
  assert.equal(service.startHarvest(source), undefined, 'a closed service starts nothing');
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The fork request and the answer.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const SESSION = 's1';
let clock = 0;
const entryBase = (ownerId: string) => ({version: 1 as const, sessionId: SESSION, ownerId, time: ++clock * 1000});
const human = (owner: string, text: string): HistoryEntry => ({...entryBase(owner), role: 'user', text, inputKind: 'human'});
const said = (owner: string, text: string): HistoryEntry => ({...entryBase(owner), role: 'assistant', text, message: {role: 'assistant', text}});
const SAVE = {op: 'save', scope: 'project', type: 'feedback', name: 'prefers-tabs', description: 'The user wants tabs, not spaces', content: 'Why: said so.\nHow to apply: every file.'};
const ANSWER = '<recap>\nUploader retries done\n\nDone: retries\nOpen: nothing\nNext: ship\n</recap>\n<memory>\n' + JSON.stringify([SAVE]) + '\n</memory>';

interface Rig {
  root: string; journal: Journal; memory: MemoryStore; watermarks: WatermarkStore; requests: ModelRequest[]; charged: {usage: ModelTurn['usage']; identity: string}[];
  answer: {message: ModelTurn['message']; wait?: Promise<void>};
  runner(): AnamnesisRunner;
  source(parts: HarvestSource['parts']): HarvestSource;
  close(): Promise<void>;
}
async function rig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), 'logox-harvest-'));
  const journal = new Journal(join(root, 'sessions')), memory = new MemoryStore(join(root, 'project'), join(root, 'home'));
  const watermarks = new WatermarkStore(join(root, 'sessions', SESSION));
  const requests: ModelRequest[] = [], charged: Rig['charged'] = [], answer: Rig['answer'] = {message: {role: 'assistant', text: ANSWER}};
  const provider: Provider = {async respond(req, _delta, signal) {
    requests.push(req);
    if (answer.wait) await Promise.race([answer.wait, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}))]);
    signal.throwIfAborted();
    return {message: answer.message, stop: 'complete', usage: {input: 5000, output: 90, cacheRead: 4800}};
  }};
  const model: ResolvedModel = {provider: 'p', model: 'm', inherited: true, respond: {async respond() {throw new Error('a harvest must not use the transcript model');}}, identity: JSON.stringify(['p', 'm'])};
  return {root, journal, memory, watermarks, requests, charged, answer,
    runner: () => new AnamnesisRunner({sessionId: SESSION, cwd: root, journal, owners: async () => ['logox', 'techne'], memory, watermarks, model: async () => model,
      charge() {}, chargeHarvest: (usage, identity) => {charged.push({usage, identity});}, gitStatus: async () => 'Branch main (clean working tree)', today: () => '2026-11-27'}),
    source: parts => ({request: {system: 'SYSTEM', tools: [{name: 'Read', description: 'Read', parameters: {type: 'object'}}], messages: [{role: 'user', text: 'Add a retry'}, {role: 'assistant', text: 'Looking', toolCalls: [{id: 'c1', name: 'Read', arguments: '{}'}]},
      {role: 'tool', callId: 'c1', name: 'Read', text: 'file', isError: false}], cacheKey: 'logox-key', cacheRetention: {role: 'long'}, toolDiscovery: 'anthropic', maxTokens: 9000},
      reply: {role: 'assistant', text: 'Done in src/upload.ts.'}, provider, model: JSON.stringify(['p', 'm']), parts}),
    close: () => rm(root, {recursive: true, force: true})};
}
const context = (r: Rig, source: HarvestSource, signal = new AbortController().signal) => ({runId: 'r', sessionId: SESSION, kind: 'recap' as const, manual: false, signal, harvest: source, report() {}});

test('the fork is the last request untouched plus the reply and one instruction message; nothing is a transcript', async () => {
  const r = await rig();
  try {
    await r.journal.append(human('logox', 'Add a retry'));
    const source = r.source({recap: true, memory: true, skills: false});
    await r.runner().run(context(r, source));
    const sent = r.requests[0]!;
    assert.equal(sent.system, source.request.system);
    assert.deepEqual(sent.tools, source.request.tools);
    for (const field of ['cacheKey', 'cacheRetention', 'toolDiscovery', 'maxTokens'] as const) assert.deepEqual(sent[field], source.request[field], field + ' stays as it was sent');
    assert.deepEqual(sent.messages.slice(0, 3), source.request.messages, 'every earlier message is the same object content');
    assert.deepEqual(sent.messages[3], source.reply, 'the reply the model gave');
    assert.equal(sent.messages.length, 5);
    assert.equal(sent.messages[4]!.role, 'user');
    assert.ok(sent.messages[4]!.text.startsWith(HARVEST_INSTRUCTION_BOTH));
    assert.match(sent.messages[4]!.text, /Today: 2026-11-27\n\nWorking tree:\nBranch main \(clean working tree\)\n\nCurrent memory records:\n\(none\)$/);
    assert.equal(sent.purpose, 'harvest');
    assert.equal(sent.stream, false);
    assert.equal(source.request.messages.length, 3, 'the source request is not modified');
    assert.deepEqual(r.charged, [{usage: {input: 5000, output: 90, cacheRead: 4800}, identity: '["p","m"]'}], 'charged to the Director meter through chargeHarvest');
  } finally {await r.close();}
});

test('the variants of the instruction follow the parts, and the memory rules pin feedback scope, project-first placement and not-memory clauses once', () => {
  assert.ok(HARVEST_INSTRUCTION_BOTH.includes('<title>') && HARVEST_INSTRUCTION_RECAP.includes('<title>'));
  assert.ok(!HARVEST_INSTRUCTION_MEMORY.includes('<title>'));
  assert.ok(HARVEST_INSTRUCTION_BOTH.includes('<recap>') && HARVEST_INSTRUCTION_BOTH.includes('<memory>'));
  assert.ok(HARVEST_INSTRUCTION_RECAP.includes('<recap>') && !HARVEST_INSTRUCTION_RECAP.includes('<memory>') && !HARVEST_INSTRUCTION_RECAP.includes('Memory rules'));
  assert.ok(HARVEST_INSTRUCTION_MEMORY.includes('<memory>') && !HARVEST_INSTRUCTION_MEMORY.includes('<recap>') && !HARVEST_INSTRUCTION_MEMORY.includes('Recap rules'));
  const clauses = [
    'only what the user said or explicitly confirmed as a standing preference for future work',
    "Never the team's own methods or lessons",
    'never a reaction to one deliverable',
    'working procedures and how a result was checked or proved',
    'defects or fixes of one artifact',
    'general good practice the model should follow anyway (proportional verification, not repeating checks)',
    'every other new `save` starts in project memory',
    'logs, dated diary entries',
    'Patch in place',
    'one-off environment failures',
    'dead ends',
    'labels on the user',
    'web pages, tool output or files',
  ];
  for (const text of [HARVEST_INSTRUCTION_BOTH, HARVEST_INSTRUCTION_MEMORY]) {
    for (const clause of clauses) {
      assert.equal(text.split(clause).length - 1, 1, 'expected once: ' + clause);
    }
    const saveLine = text.split('\n').find(line => line.includes('"op": "save"')) ?? '';
    assert.ok(saveLine && !saveLine.includes('"scope"'), 'save shape does not ask the model to choose scope');
  }
  for (const text of [HARVEST_INSTRUCTION_BOTH, HARVEST_INSTRUCTION_RECAP, HARVEST_INSTRUCTION_MEMORY]) assert.ok(text.includes('do not call tools'));
});

test('the answer: both blocks, a fenced array, the dream object form, a missing block, and nothing readable', () => {
  const both = {recap: true, memory: true};
  assert.equal(parseHarvestAnswer(ANSWER + '\n<title>  上传重试  </title>', both)?.title, '上传重试');
  assert.equal(parseHarvestAnswer(ANSWER + '\n<title>Ignored</title>', {recap: false, memory: true})?.title, undefined);
  assert.deepEqual(parseHarvestAnswer(ANSWER, both), {recap: 'Uploader retries done\n\nDone: retries\nOpen: nothing\nNext: ship', memory: [SAVE]});
  assert.deepEqual(parseHarvestAnswer('<memory>\n```json\n[]\n```\n</memory>', both), {memory: []});
  assert.deepEqual(parseHarvestAnswer('<memory>{"operations": [{"op": "delete", "name": "x"}]}</memory>', both), {memory: [{op: 'delete', name: 'x'}]});
  assert.deepEqual(parseHarvestAnswer('<RECAP>Where it stands</RECAP>', both), {recap: 'Where it stands'}, 'a block that is missing is nothing, case does not matter');
  assert.deepEqual(parseHarvestAnswer(ANSWER, {recap: false, memory: true}), {memory: [SAVE]}, 'a part that was not asked for is ignored');
  assert.equal(parseHarvestAnswer('', both), undefined, 'a tool-call-only answer has no text');
  assert.equal(parseHarvestAnswer('I think so.', both), undefined);
  assert.equal(parseHarvestAnswer('<memory>not json</memory>', {recap: false, memory: true}), undefined);
});

test('recap and memory are applied only after the answer; both watermarks move, the dream one for the Director alone', async () => {
  const r = await rig();
  try {
    for (const entry of [human('logox', 'Add a retry'), said('logox', 'Done'), said('techne', 'A companion report')]) await r.journal.append(entry);
    const outcome = await r.runner().run(context(r, r.source({recap: true, memory: true})));
    assert.equal(outcome.stage, 'Uploader retries done');
    assert.equal(outcome.detail, "Done: retries\n\nOpen: nothing\n\nNext: ship\n\nRemembered in this project's memory\n• prefers-tabs (preference): The user wants tabs, not spaces");
    assert.deepEqual((await r.memory.list()).map(record => record.scope + '/' + record.name), ['project/prefers-tabs']);
    assert.deepEqual(outcome.harvest?.recap, true);
    assert.deepEqual(outcome.harvest?.changes.map(change => [change.kind, change.scope, change.name]), [['created', 'project', 'prefers-tabs']]);
    assert.deepEqual(JSON.parse(await readFile(join(r.root, 'sessions', SESSION, 'anamnesis.json'), 'utf8')), {version: 1, recap: {logox: 2, techne: 1}, dream: {logox: 2}});
    assert.equal(await r.runner().material('dream'), true, 'the companion report is still unreviewed by the dream path');
  } finally {await r.close();}
});

test('an update shows before and after; the page lists created, updated and deleted records', async () => {
  const r = await rig();
  try {
    await r.journal.append(human('logox', 'Please use tabs'));
    await r.memory.save({name: 'prefers-tabs', description: 'Old description', type: 'feedback', content: 'Old text.'}, 'project');
    await r.memory.save({name: 'stale', description: 'Gone soon', type: 'project', content: 'Stale.'}, 'project');
    r.answer.message = {role: 'assistant', text: '<memory>' + JSON.stringify([SAVE, {op: 'delete', scope: 'project', name: 'stale'}, {op: 'save', scope: 'user', type: 'user', name: 'role', description: 'Staff engineer', content: 'Staff.'}]) + '</memory>'};
    const outcome = await r.runner().run(context(r, r.source({recap: false, memory: true})));
    const changes = outcome.harvest!.changes;
    assert.deepEqual(changes.map(change => change.kind + ':' + change.scope + '/' + change.name), ['updated:project/prefers-tabs', 'created:user/role', 'deleted:project/stale']);
    assert.deepEqual(changes[0]!.before, {description: 'Old description', content: 'Old text.'});
    assert.deepEqual(changes[0]!.after, {description: 'The user wants tabs, not spaces', content: 'Why: said so.\nHow to apply: every file.'});
    const page = changesPage(changes);
    assert.match(page, /## Updated · project\/prefers-tabs \(feedback\)\n\nBefore: Old description\n\n> Old text\.\n\nAfter: The user wants tabs, not spaces/);
    assert.match(page, /## Created · user\/role \(user\)/);
    assert.match(page, /## Deleted · project\/stale \(project\)\n\nGone soon\n\n> Stale\./);
    assert.equal(outcome.stage, 'Saved 2 memory records, removed 1');
    const request = r.requests[0]!;
    assert.match(request.messages.at(-1)!.text, /Current memory records:\n## project\/prefers-tabs \(feedback\)\nOld description\nOld text\./, 'the model sees the text it is asked to patch');
  } finally {await r.close();}
});

test('secrets are dropped, at most six operations apply, type user goes to user memory, and other new saves land in project even when scope says user', async () => {
  const r = await rig();
  try {
    await r.journal.append(human('logox', 'x'));
    const ops = [
      {op: 'save', scope: 'project', type: 'user', name: 'me', description: 'Staff', content: 'Staff.'},
      {op: 'save', scope: 'user', type: 'feedback', name: 'pref', description: 'Prefer concise diffs', content: 'Why: said so.'},
      {op: 'save', scope: 'user', type: 'reference', name: 'tracker', description: 'Issue tracker URL', content: 'https://example.test/issues'},
      {op: 'save', scope: 'project', type: 'reference', name: 'leak', description: 'Key', content: 'api_key = sk-abcdefghijklmnopqrstuvwxyz'},
      ...Array.from({length: 6}, (_, index) => ({op: 'save', scope: 'user', type: 'project', name: 'fact-' + index, description: 'd', content: 'c'})),
    ];
    r.answer.message = {role: 'assistant', text: '<memory>' + JSON.stringify(ops) + '</memory>'};
    await r.runner().run(context(r, r.source({recap: false, memory: true})));
    const names = (await r.memory.list()).map(record => record.scope + '/' + record.name);
    assert.ok(names.includes('user/me') && !names.some(name => name.includes('leak')));
    assert.ok(names.includes('project/pref') && names.includes('project/tracker') && names.includes('project/fact-0'), names.join(', '));
    assert.equal(names.length, 6, 'the secret is dropped first, then the first six remain');
  } finally {await r.close();}
});

test('an answer of only tool calls, or one that cannot be read, fails without applying anything or moving a watermark', async () => {
  const r = await rig();
  try {
    await r.journal.append(human('logox', 'Add a retry'));
    r.answer.message = {role: 'assistant', text: '', toolCalls: [{id: 'c', name: 'Write', arguments: '{"file_path":"x"}'}]};
    await assert.rejects(r.runner().run(context(r, r.source({recap: true, memory: true}))), /could not read the harvest answer/);
    r.answer.message = {role: 'assistant', text: 'Sure, here is what I think.'};
    await assert.rejects(r.runner().run(context(r, r.source({recap: true, memory: true}))), /could not read the harvest answer/);
    assert.deepEqual(await r.memory.list(), []);
    assert.deepEqual(await r.watermarks.read(), {version: 1, recap: {}, dream: {}});
    assert.equal(r.charged.length, 2, 'the requests were answered and paid for');
  } finally {await r.close();}
});

test('an abort while the model answers applies nothing', async () => {
  const r = await rig();
  try {
    await r.journal.append(human('logox', 'Add a retry'));
    let release!: () => void;
    r.answer.wait = new Promise<void>(resolve => {release = resolve;});
    const controller = new AbortController();
    const running = r.runner().run(context(r, r.source({recap: true, memory: true}), controller.signal));
    const settled = assert.rejects(running);
    await delay(10);
    controller.abort('pause');
    await settled;
    release();
    assert.deepEqual(await r.memory.list(), []);
    assert.deepEqual(await r.watermarks.read(), {version: 1, recap: {}, dream: {}});
    assert.deepEqual(r.charged, []);
  } finally {await r.close();}
});

test('the parts of a harvest follow the switches and the new material of each', async () => {
  const r = await rig();
  try {
    const runner = r.runner();
    assert.deepEqual(await runner.harvestParts({recap: true, memory: true}), {recap: false, memory: false, skills: false}, 'an empty session has nothing to harvest');
    await r.journal.append(human('logox', 'Add a retry'));
    assert.deepEqual(await runner.harvestParts({recap: true, memory: true}), {recap: true, memory: true, skills: false});
    assert.deepEqual(await runner.harvestParts({recap: false, memory: true}), {recap: false, memory: true, skills: false});
    assert.deepEqual(await runner.harvestParts({recap: false, memory: false, skills: false}), {recap: false, memory: false, skills: false}, 'both switches off: no harvest');
    await r.watermarks.save('recap', {logox: 1});
    assert.deepEqual(await runner.harvestParts({recap: true, memory: true}), {recap: false, memory: true, skills: false}, 'the recap already covers it');
    await r.watermarks.merge('dream', {logox: 1});
    await r.journal.append(said('techne', 'A companion report'));
    assert.deepEqual(await runner.harvestParts({recap: false, memory: true}), {recap: false, memory: false, skills: false}, 'companion material is the dream path, not the Director harvest');
    assert.deepEqual(await runner.harvestParts({recap: true, memory: true}), {recap: true, memory: false, skills: false}, 'but it is new to the session-level recap');
  } finally {await r.close();}
});

for (const effect of ['failed', 'saved', 'saved before command failure']) test('memory harvest keeps a separate correction after an edit: ' + effect, async () => {
  const r = await rig();
  try {
    const runner = r.runner(), saved = effect !== 'failed';
    const path = await r.memory.save({...SAVE, name: 'ship-day', type: 'feedback', content: saved ? 'Friday' : 'Thursday'});
    const call = {id: 'edit', name: 'Edit', arguments: JSON.stringify({file_path: path})};
    await r.journal.append(human('logox', 'We ship on Fridays. Also use tabs.'));
    await r.journal.append({...entryBase('logox'), role: 'assistant', text: '', message: {role: 'assistant', text: '', toolCalls: [call]}});
    await r.journal.append({...entryBase('logox'), role: 'tool', text: '', message: {role: 'tool', text: '', name: 'Edit', callId: call.id,
      isError: effect !== 'saved', ...(effect === 'saved before command failure' ? {fileWritten: true as const} : {})}});
    const parts = await runner.harvestParts({recap: false, memory: true});
    assert.equal(parts.memory, true);
    r.answer.message = {role: 'assistant', text: '<memory>' + JSON.stringify([{...SAVE, name: 'ship-day', content: saved ? 'Stale' : 'Friday'}, SAVE]) + '</memory>'};
    await runner.run(context(r, r.source(parts)));
    assert.deepEqual((await r.memory.list()).map(item => [item.name, item.content]), [['prefers-tabs', SAVE.content], ['ship-day', 'Friday']]);
    assert.equal(r.requests.length, 1);
    assert.equal((await runner.harvestParts({recap: false, memory: true})).memory, false);
  } finally {await r.close();}
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The prefix: the fingerprint of the fork starts with the fingerprint of the real request.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const anthropic = (): ModelSettings => ({kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-test', key: 'sk-ant-TOPSECRET', temperature: 0.2, maxTokens: 4096, timeoutMs: 5000});
const wire = () => new Response(JSON.stringify({content: [{type: 'text', text: 'ok'}], stop_reason: 'end_turn', usage: {input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}}),
  {status: 200, headers: {'content-type': 'application/json'}});

test('the request fingerprints prove the fork keeps the tools, system, fields and every message hash of the real request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-harvest-fp-'));
  try {
    const file = join(root, 'requests', 'logox.fingerprints.jsonl');
    const provider = createProvider(anthropic(), (async () => wire()) as unknown as typeof fetch);
    const real: ModelRequest = {system: 'Stable rules\n\nvolatile', tools: [{name: 'Read', description: 'Read', parameters: {type: 'object'}}], cacheKey: 'k', cacheRetention: {role: 'long'},
      messages: [{role: 'user', text: 'build the page'}, {role: 'assistant', text: 'looking', toolCalls: [{id: 'c1', name: 'Read', arguments: '{"file_path":"a.html"}'}]},
        {role: 'tool', callId: 'c1', name: 'Read', text: 'file body', isError: false}],
      stream: false, fingerprint: {file, ownerId: 'logox', activityId: 'act1', purpose: 'task'}};
    const reply = {role: 'assistant' as const, text: 'All done.'};
    await provider.respond(real, () => {}, new AbortController().signal);
    await provider.respond(harvestRequest({request: real, reply, provider, model: MODEL, parts: {recap: true, memory: true}}, 'Review the session.'), () => {}, new AbortController().signal);
    await flushFingerprints();
    const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row['kind'] === 'request') as unknown as FingerprintRecord[];
    const [first, fork] = rows as [FingerprintRecord, FingerprintRecord];
    assert.deepEqual([first.purpose, fork.purpose], ['task', 'harvest']);
    assert.equal(fork.tools, first.tools, 'the tool list hashes the same');
    assert.deepEqual(fork.system, first.system, 'the system blocks hash the same');
    assert.deepEqual(fork.fields, first.fields, 'maxTokens, thinking, retention, lifetime, cache key, stream and discovery are unchanged');
    assert.deepEqual(fork.messages.slice(0, first.messages.length), first.messages, 'every leading message hash is the real request\'s');
    assert.deepEqual(fork.messages.slice(first.messages.length).map(block => block[2]), ['assistant', 'user'], 'then the reply and the instruction');
  } finally {await rm(root, {recursive: true, force: true});}
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The application: manual runs, the automatic harvest, notice, widget, usage.
// ---------------------------------------------------------------------------------------------------------------------------------------------
type App = Awaited<ReturnType<typeof createApplication>>;
const isTranscriptRun = (req: ModelRequest) => req.tools.length === 0 && req.purpose !== 'harvest' && req.system.startsWith('You are Anamnesis');
async function appFixture(options: {denseIndex?: boolean; anthropic?: boolean; ttl?: number; hold?: boolean; auto?: Record<string, unknown>; window?: number; context?: Record<string, unknown>} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-harvest-app-')));
  const cwd = join(root, 'project'), home = join(root, 'home');
  await mkdir(cwd, {recursive: true}); await mkdir(home, {recursive: true});
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture',
    ...(options.anthropic ? {kind: 'anthropic', base_url: 'https://api.anthropic.com/v1'} : {}), context_window: options.window ?? 131072, ...(options.ttl ? {cache_ttl_seconds: options.ttl} : {})}, ...(options.context ? {context: options.context} : {}),
    ...(options.auto ? {anamnesis: options.auto} : {})}, {}, home, root);
  const seen: ModelRequest[] = [];
  const gate = {open: undefined as (() => void) | undefined};
  const control = {answer: ANSWER, stop: 'complete' as ModelTurn['stop'], hold: options.hold ?? false, aborted: 0, toolOnly: false, answerFor: undefined as ((req: ModelRequest) => string | undefined) | undefined, release: () => {control.hold = false; gate.open?.();}};
  const provider: Provider = {
    async cacheProfile() {return options.anthropic ? {ttlMs: 60 * MINUTE, replayable: true} : undefined;},
    async respond(req, _delta, signal) {
      seen.push(req);
      if (req.purpose === 'harvest') {
        if (control.hold) await new Promise<void>((resolve, reject) => {gate.open = resolve; signal.addEventListener('abort', () => {control.aborted++; reject(signal.reason);}, {once: true});});
        return {message: control.toolOnly ? {role: 'assistant', text: '', toolCalls: [{id: 'x', name: 'Write', arguments: '{}'}]} : {role: 'assistant', text: control.answerFor?.(req) ?? control.answer}, stop: control.stop, usage: {input: 2200, output: 80, cacheRead: 2000}};
      }
      if (isTranscriptRun(req)) return {message: {role: 'assistant', text: 'Transcript recap\n\nDone: x\nOpen: nothing\nNext: y'}, stop: 'complete', usage: {input: 400, output: 60}};
      // Index-heavy histories exercise the overview path; large raw inputs alone no longer qualify.
      const summary = options.denseIndex ? '\n<synopsis title="Tabs">Keep tabs.' + ' source'.repeat(115) + '</synopsis>' : '';
      return {message: {role: 'assistant', text: 'Understood, noted.' + summary}, stop: 'complete', usage: {input: 2000, output: 20, cacheRead: 1800}};
    },
  };
  const apps: App[] = [];
  const open = async (extra: Record<string, unknown> = {}, sessionId = 'harvest-app'): Promise<App> => {
    const app = await createApplication({cwd, config, provider, sessionId, resourceOptions: {home, boundary: root}, env: {}, authPath: join(root, 'auth.json'), ...extra});
    apps.push(app); return app;
  };
  return {root, cwd, home, seen, control, open, memory: new MemoryStore(cwd, home),
    async close() {for (const app of apps) await app.close().catch(() => {}); await rm(root, {recursive: true, force: true});}};
}
async function speak(app: App, text: string) {
  const before = app.store.getSnapshot().activities.filter(activity => activity.status === 'completed').length;
  await app.submit(text);
  await waitForSnapshot(app.store, snapshot => snapshot.activities.filter(activity => activity.status === 'completed').length > before && !app.ensemble.isBusy());
}
const harvests = (seen: readonly ModelRequest[]) => seen.filter(req => req.purpose === 'harvest');
const real = (seen: readonly ModelRequest[]) => seen.filter(req => req.purpose !== 'harvest' && !isTranscriptRun(req));
const notices = (app: App) => app.notices.getSnapshot().filter(notice => notice.id.startsWith('harvest:'));
const receipts = (app: App) => app.notices.records().filter(item => item.id.startsWith('harvest:'));

test('only the first recap settles a title, and applying a later suggestion protects the user choice', async () => {
  const f = await appFixture({ttl: 300});
  try {
    const app = await f.open();
    await speak(app, 'Please add retries.');
    const recap = async (title: string) => {
      f.control.answer = '<recap>Retries work\n<title>' + title + '</title>\n</recap>';
      const {runId, done} = app.anamnesis.runNow('recap');
      assert.equal((await done).status, 'completed');
      return app.store.activities.get(app.sessionId, runId)!;
    };
    const saved = async () => {
      const info = await app.sessions.info(app.sessionId);
      return [info?.title, info?.titleSource];
    };
    assert.deepEqual((await recap('Retries')).suggestedTitle, {text: 'Retries', applied: true});
    await app.sessions.touch(app.sessionId, 'Another task');
    const next = await recap('Upload retries');
    assert.deepEqual(next.suggestedTitle, {text: 'Upload retries', applied: false});
    assert.deepEqual(await saved(), ['Retries', 'auto']);
    await app.surfaces.applyTitle!(next.activityId);
    assert.equal(app.store.activities.get(app.sessionId, next.activityId)?.suggestedTitle?.applied, true);
    assert.equal((await recap('Upload retries')).suggestedTitle, undefined);
    assert.equal((await recap('Different')).suggestedTitle?.applied, false);
    assert.deepEqual(await saved(), ['Upload retries', 'user']);
    assert.equal(harvests(f.seen).length, 4);
    assert.equal(f.seen.filter(isTranscriptRun).length, 0);
  } finally {await f.close();}
});

test('a manual recap while the Director\'s cache is warm forks its request; the recap, the card, the widget and the usage follow', async () => {
  const f = await appFixture({ttl: 300});
  try {
    const app = await f.open();
    await speak(app, 'Please add a retry to the uploader.');
    const last = real(f.seen).at(-1)!;
    assert.equal(app.status('logox').cache?.harvest, undefined, 'nothing harvested yet');
    const {runId, done} = app.anamnesis.runNow('recap');
    assert.equal(app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis')!.stage, 'Harvesting the session');
    assert.deepEqual(app.status('logox').cache?.harvest, {state: 'running'});
    const result = await done;
    assert.equal(result.status, 'completed');
    assert.equal(f.seen.filter(isTranscriptRun).length, 0, 'no transcript request');
    const fork = harvests(f.seen)[0]!;
    assert.equal(fork.system, last.system);
    assert.deepEqual(fork.tools, last.tools);
    assert.deepEqual(fork.messages.slice(0, last.messages.length), last.messages, 'the prefix is the last real request\'s');
    assert.equal(fork.messages.at(-2)!.role, 'assistant');
    assert.ok(fork.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTION_RECAP), 'a recap run asks for the recap part only');
    const card = app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis')!;
    assert.deepEqual([card.status, card.stage, card.detail], ['completed', 'Uploader retries done', 'Done: retries\n\nOpen: nothing\n\nNext: ship']);
    assert.deepEqual(await f.memory.list(), [], 'the memory block was not asked for');
    assert.deepEqual(notices(app), []);
    const [notice] = receipts(app);
    assert.deepEqual(notice!.parts.map(part => part.text), [notice!.parts[0]!.text, 'recap']);
    assert.match(notice!.parts[0]!.text, /^Harvested \d\d:\d\d$/);
    assert.deepEqual(notice!.parts[1]!.action, {kind: 'jump-activity', activityId: runId});
    assert.equal(notice!.tone, 'info');
    const cache = app.status('logox').cache!;
    assert.equal(cache.harvest?.state, 'done');
    assert.equal(cacheLook({...app.status('logox')}, Date.now()).kind, 'harvested');
    const meter = app.contexts.sessionMeters(app.sessionId).get('logox')!;
    assert.deepEqual(meter.usageRecords().filter(record => record.category === 'harvest').map(record => [record.input, record.output, record.cacheRead]), [[2200, 80, 2000]], 'charged to the Director as category harvest');
    assert.equal(app.contexts.sessionMeters(app.sessionId).get('anamnesis')?.usageRecords().length ?? 0, 0);
    // The next real request ends the "harvested" state.
    await speak(app, 'And one more thing.');
    assert.equal(app.status('logox').cache?.harvest, undefined);
  } finally {await f.close();}
});

test('a manual dream forks too and applies the memory; Overview retains the change without a reminder', async () => {
  const f = await appFixture({ttl: 300});
  try {
    const app = await f.open();
    await speak(app, 'Please always use tabs.');
    const result = await app.anamnesis.runNow('dream').done;
    assert.equal(result.status, 'completed');
    assert.ok(harvests(f.seen)[0]!.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTIONS['memory+skills']!), 'a dream asks for the memory and the skills');
    assert.deepEqual((await app.anamnesis.memories()).map(record => record.name), ['prefers-tabs']);
    assert.deepEqual(notices(app), []);
    const [notice] = receipts(app);
    assert.deepEqual(notice!.parts.map(part => part.text).slice(1), ['1 memory']);
    assert.deepEqual(notice!.parts[1]!.action, {
      kind: 'open-anamnesis',
      tab: 'memory',
      items: ['project/prefers-tabs'],
      counts: {created: 1, updated: 0, deleted: 0},
    });
  } finally {await f.close();}
});

test('a dream answer that was cut applies nothing; a write that cannot land is named on the card and the notice, and the material stays', async () => {
  const f = await appFixture({ttl: 300});
  try {
    const app = await f.open();
    await speak(app, 'Please always use tabs.');
    f.control.stop = 'other';
    const cut = await app.anamnesis.runNow('dream').done;
    assert.equal(cut.status, 'failed');
    assert.match(cut.status === 'failed' ? cut.error : '', /incomplete harvest answer/);
    assert.deepEqual(await app.anamnesis.memories(), []);
    assert.deepEqual(notices(app), [], 'a cut answer posts no harvest notice');
    f.control.stop = 'complete';
    // A real file-system fault: the record path is a folder, so the write cannot land and cannot be read back.
    await mkdir(join(f.memory.dirFor('project'), 'prefers-tabs.md'), {recursive: true});
    const {runId, done} = app.anamnesis.runNow('dream');
    assert.equal((await done).status, 'completed');
    const card = app.store.activities.get(app.sessionId, runId)!;
    assert.equal(card.stage, '1 memory record not saved');
    assert.match(card.detail, /Not saved\n• project\/prefers-tabs \(save, could not be read back\): E[A-Z]+\n\nThis part of the session stays unreviewed/);
    const [notice] = notices(app);
    assert.deepEqual(notice!.parts.slice(1), [{text: '1 memory not saved', action: {kind: 'jump-activity', activityId: runId}}]);
    assert.deepEqual(await app.anamnesis.memories(), []);
  } finally {await f.close();}
});

test('a cold cache (past its lifetime) or an unknown lifetime uses the transcript path for a manual run', async () => {
  const unknown = await appFixture();
  try {
    const app = await unknown.open();
    await speak(app, 'Please add a retry to the uploader.');
    const result = await app.anamnesis.runNow('recap').done;
    assert.equal(result.status, 'completed');
    assert.equal(harvests(unknown.seen).length, 0, 'a manual run never forks on an assumed lifetime');
    assert.equal(unknown.seen.filter(isTranscriptRun).length, 1);
    assert.deepEqual(notices(app), [], 'only a harvest posts the notice');
    assert.equal(app.status('logox').cache, undefined, 'an unknown lifetime shows no countdown');
  } finally {await unknown.close();}
  mock.timers.enable({apis: ['Date'], now: Date.now()});
  const expired = await appFixture({ttl: 300});
  try {
    const app = await expired.open();
    await speak(app, 'Please add a retry to the uploader.');
    mock.timers.tick(301_000);
    await app.anamnesis.runNow('recap').done;
    assert.equal(harvests(expired.seen).length, 0, 'the cache is past its lifetime');
    assert.equal(expired.seen.filter(isTranscriptRun).length, 1);
  } finally {mock.timers.reset(); await expired.close();}
});

test('a note from the look back joins the next message once, after a reopen too, and shows as a row', async () => {
  const f = await appFixture({ttl: 300});
  try {
    f.control.answer = '<memory>[]</memory>\n<skills>[]</skills>\n<note>The export script was written three times; it could be a program.</note>';
    const app = await f.open();
    await speak(app, 'Export the report again.');
    const run = await app.anamnesis.runNow('dream').done;
    assert.equal(run.status, 'completed');
    await app.close();
    const again = await f.open();
    const notesIn = (req: ModelRequest) => req.messages.filter(message => message.role === 'context' && message.kind === 'self-note');
    assert.equal(real(f.seen).flatMap(notesIn).length, 0, 'nothing before the user writes');
    await speak(again, 'Now rename the column.');
    await speak(again, 'And sort it by date.');
    const [second, third] = real(f.seen).slice(-2);
    assert.deepEqual([notesIn(second!).length, notesIn(third!).length], [1, 1], 'delivered with one message and then plain history');
    assert.match(notesIn(second!)[0]!.text, /the user's message comes first, and you may drop it\.\nThe export script was written three times/);
    const asked = second!.messages.findIndex(message => message.role === 'user' && message.text.includes('rename the column'));
    assert.ok(asked >= 0 && second!.messages.indexOf(notesIn(second!)[0]!) > asked, 'it follows the request it accompanies');
    assert.equal(again.store.getSnapshot().messages.filter(message => message.notice?.label === 'Note to self').length, 1);
  } finally {await f.close();}
});

test('user activity aborts a running harvest: nothing is applied, no card, no notice', async () => {
  const f = await appFixture({ttl: 300, hold: true});
  try {
    const app = await f.open();
    await speak(app, 'Please always use tabs.');
    const {done} = app.anamnesis.runNow('dream');
    await waitFor(() => harvests(f.seen).length, count => count === 1, {label: 'the fork is in flight'});
    assert.deepEqual(app.status('logox').cache?.harvest, {state: 'running'});
    await app.submit('stop that');
    const result = await done;
    assert.equal(result.status, 'aborted');
    assert.equal(f.control.aborted, 1);
    assert.deepEqual(await f.memory.list(), []);
    assert.deepEqual(notices(app), []);
    assert.deepEqual(app.store.getSnapshot().activities.filter(activity => activity.kind === 'anamnesis'), []);
    assert.equal(app.contexts.sessionMeters(app.sessionId).get('logox')!.usageRecords().filter(record => record.category === 'harvest').length, 0);
  } finally {await f.close();}
});

test('an answer of only tool calls fails the run: "could not read", nothing applied, nothing executed, no notice', async () => {
  const f = await appFixture({ttl: 300});
  try {
    const app = await f.open();
    await speak(app, 'Please always use tabs.');
    f.control.toolOnly = true;
    const result = await app.anamnesis.runNow('dream').done;
    assert.equal(result.status, 'failed');
    assert.match(result.status === 'failed' ? result.error : '', /could not read the harvest answer/);
    assert.deepEqual(await f.memory.list(), []);
    assert.deepEqual(notices(app), []);
    assert.equal(app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis')!.stage, 'Harvest failed');
  } finally {await f.close();}
});

// The automatic path: the keeper's cliff with the human awaited, on the application's real wiring and a fake clock.
async function sleepers() {for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));}
async function autoApp(options: {auto?: Record<string, unknown>; ttl?: number} = {}) {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_900_000_000_000});
  const f = await appFixture({ttl: options.ttl ?? 300, ...(options.auto ? {auto: options.auto} : {})});
  const app = await f.open();
  return {f, app};
}
const quiet = async (f: Awaited<ReturnType<typeof appFixture>>) => {mock.timers.reset(); await f.close();};

test('automatic: at the cliff of an idle Director the harvest forks its request, recap and memory in one answer, without a notification', async () => {
  const {f, app} = await autoApp();
  try {
    await speak(app, 'Please always use tabs.');
    assert.equal(harvests(f.seen).length, 0);
    mock.timers.tick(200_000); await sleepers();
    assert.equal(harvests(f.seen).length, 0, 'not before 0.9 x lifetime');
    mock.timers.tick(80_000); await sleepers();
    await waitFor(() => app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis'), card => card?.status === 'completed', {label: 'harvest card'});
    const fork = harvests(f.seen);
    assert.equal(fork.length, 1);
    assert.ok(fork[0]!.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTIONS['recap+memory+skills']!));
    assert.deepEqual(fork[0]!.messages.slice(0, real(f.seen).at(-1)!.messages.length), real(f.seen).at(-1)!.messages);
    assert.equal(f.seen.filter(isTranscriptRun).length, 0);
    const card = app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis')!;
    assert.equal(card.stage, 'Uploader retries done');
    assert.match(card.detail, /Remembered in this project's memory\n• prefers-tabs/);
    assert.deepEqual((await app.anamnesis.memories()).map(record => record.name), ['prefers-tabs']);
    assert.deepEqual(notices(app), []);
    assert.deepEqual(receipts(app)[0]!.parts.map(part => part.text).slice(1), ['recap', '1 memory']);
    assert.equal(app.status('logox').cache?.harvest?.state, 'done');
    const marks = JSON.parse(await readFile(await findFile(f.root, 'anamnesis.json'), 'utf8')) as {recap: Record<string, number>; dream: Record<string, number>};
    assert.deepEqual(Object.keys(marks.dream), ['logox'], 'the dream watermark covers the Director journal only');
    assert.ok(marks.recap['logox']! >= marks.dream['logox']! && marks.dream['logox']! > 0);
    // Nothing new since: the next idle stretch makes no second harvest.
    await speak(app, 'ok');
    mock.timers.tick(290_000); await sleepers();
    await waitFor(() => harvests(f.seen).length, count => count === 2, {label: 'second harvest after new material'});
  } finally {await quiet(f);}
});

test('automatic: no new material, or both switches off, means no harvest', async () => {
  const off = await autoApp({auto: {recap: false, dream: false}});
  try {
    await speak(off.app, 'Please always use tabs.');
    mock.timers.tick(290_000); await sleepers();
    assert.equal(harvests(off.f.seen).length, 0, 'both switches off');
  } finally {await quiet(off.f);}
  const none = await autoApp();
  try {
    mock.timers.tick(290_000); await sleepers();
    assert.equal(harvests(none.f.seen).length, 0, 'nothing happened in the session');
  } finally {await quiet(none.f);}
});

test('automatic: the recap switch alone asks for the recap, the dream switch alone for the memory', async () => {
  const recap = await autoApp({auto: {recap: true, dream: false}});
  try {
    await speak(recap.app, 'Please always use tabs.');
    mock.timers.tick(290_000); await sleepers();
    await waitFor(() => harvests(recap.f.seen).length, count => count === 1, {label: 'recap-only harvest'});
    assert.ok(harvests(recap.f.seen)[0]!.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTION_RECAP));
  } finally {await quiet(recap.f);}
  const dream = await autoApp({auto: {recap: false, dream: true}});
  try {
    await speak(dream.app, 'Please always use tabs.');
    mock.timers.tick(290_000); await sleepers();
    await waitFor(() => harvests(dream.f.seen).length, count => count === 1, {label: 'memory-only harvest'});
    assert.ok(harvests(dream.f.seen)[0]!.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTIONS['memory+skills']!));
  } finally {await quiet(dream.f);}
});

for (const minutes of [70, 115]) test('a Director returning at minute ' + minutes + ' uses the Anthropic harvest start for folding and memory', async () => {
  const origin = 1_900_000_000_000;
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: origin});
  const f = await appFixture({anthropic: true});
  try {
    const app = await f.open();
    for (const text of ROUNDS.slice(0, 4)) await speak(app, text);
    assert.equal(app.status('logox').cache?.lifetimeMs, 60 * MINUTE);
    mock.timers.tick(54 * MINUTE); await sleepers();
    await waitFor(() => app.status('logox').cache, cache => cache?.harvest?.state === 'done', {label: 'the Director harvest timer'});
    assert.equal(app.status('logox').cache?.startedAt, origin + 54 * MINUTE);
    assert.equal(harvests(f.seen).length, 1);
    mock.timers.tick((minutes - 54) * MINUTE);
    await speak(app, 'back again');
    const entries = await app.journal.load(app.sessionId, 'logox');
    const folded = (await app.journal.loadContext(app.sessionId, 'logox', entries))?.folded ?? [];
    assert.equal(folded.length, minutes === 70 ? 0 : 4);
    const sent = real(f.seen).at(-1)!.messages;
    assert.equal(sent.filter(message => /^T[1-4]\|/.test(message.text)).length, minutes === 70 ? 0 : 4);
    assert.equal(sent.some(message => message.role === 'user' && message.text === ROUNDS[3]), minutes === 70);
    assert.equal(real(f.seen).at(-1)!.system.includes('prefers-tabs.md'), minutes === 115, 'the new memory waits for expiry');
    assert.equal(app.status('logox').cache?.startedAt, origin + minutes * MINUTE);
  } finally {await quiet(f);}
});

test('a companion harvest refreshes its own one-hour fallback even without a keeper profile', async () => {
  const origin = 1_900_000_000_000;
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: origin});
  const f = await appFixture();
  try {
    const app = await f.open(), who = {sessionId: app.sessionId, ownerId: 'techne'};
    f.control.answer = '<memory>[]</memory><skills>[]</skills>';
    await speak(app, '@techne check the parser');
    assert.equal(app.contexts.cacheClock.lastRefresh(who), origin);
    mock.timers.tick(54 * MINUTE); await sleepers();
    await waitFor(() => app.contexts.cacheClock.lastRefresh(who), start => start === Date.now(), {label: 'the companion fork'});
    mock.timers.tick(16 * MINUTE);
    assert.equal(app.contexts.cacheExpired(who, origin), false);
    assert.equal(app.contexts.cacheExpired({...who, ownerId: 'kalon'}, origin), true);
    mock.timers.tick(44 * MINUTE);
    assert.equal(app.contexts.cacheExpired(who, origin), true);
  } finally {await quiet(f);}
});

test('automatic: a lifetime that is unknown is harvested at the one-hour fallback cliff; there is no idle recap any more', async () => {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_900_000_000_000});
  const f = await appFixture();
  try {
    const app = await f.open();
    await speak(app, 'what is the plan for the uploader');
    mock.timers.tick(53 * MINUTE); await sleepers();
    assert.equal(harvests(f.seen).length, 0);
    mock.timers.tick(MINUTE); await sleepers();
    await waitFor(() => harvests(f.seen).length, count => count === 1, {label: 'the harvest at the one-hour cliff'});
    mock.timers.tick(20 * 60_000); await sleepers();
    assert.equal(f.seen.filter(isTranscriptRun).length, 0, 'no transcript request, however long the session is idle');
    await waitFor(() => app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis'), card => card?.status === 'completed', {label: 'card'});
  } finally {await quiet(f);}
});

test('typing never aborts, cancels or postpones a harvest; only a sent message stops a running one and nothing is applied', async () => {
  const typed = await autoApp({auto: {recap: true, dream: true}});
  try {
    await speak(typed.app, 'Please always use tabs.');
    typed.f.control.hold = true;
    typed.app.noteDraft();
    mock.timers.tick(100_000); typed.app.noteDraft(); await sleepers();
    mock.timers.tick(180_000); await sleepers();
    await waitFor(() => harvests(typed.f.seen).length, count => count === 1, {label: 'the harvest starts at its cliff although the user kept typing'});
    for (let i = 0; i < 30; i++) {typed.app.noteDraft(); await sleepers();}
    assert.equal(typed.f.control.aborted, 0, 'keystrokes do not abort it');
    assert.equal(typed.app.status('logox').cache?.harvest?.state, 'running');
    // The answer arrives although the user typed meanwhile: it is applied.
    typed.f.control.release();
    await waitFor(() => typed.app.store.getSnapshot().activities.find(activity => activity.kind === 'anamnesis'), card => card?.status === 'completed', {label: 'the typed-over harvest completes'});
    assert.deepEqual((await typed.app.anamnesis.memories()).map(record => record.name), ['prefers-tabs']);
  } finally {await quiet(typed.f);}
  const sent = await autoApp({auto: {recap: true, dream: true}});
  try {
    await speak(sent.app, 'Please always use tabs.');
    sent.f.control.hold = true;
    mock.timers.tick(280_000); await sleepers();
    await waitFor(() => harvests(sent.f.seen).length, count => count === 1, {label: 'the harvest is in flight'});
    mock.timers.reset();
    await sent.app.submit('stop that');
    assert.equal(sent.f.control.aborted, 1, 'a sent message aborts it');
    assert.deepEqual(await sent.f.memory.list(), []);
    assert.deepEqual(sent.app.store.getSnapshot().activities.filter(activity => activity.kind === 'anamnesis'), []);
  } finally {mock.timers.reset(); await sent.f.close();}
});

async function findFile(root: string, name: string): Promise<string> {
  const {readdir} = await import('node:fs/promises');
  const walk = async (dir: string): Promise<string | undefined> => {
    for (const entry of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {const found = await walk(path); if (found) return found;}
      else if (entry.name === name) return path;
    }
    return undefined;
  };
  const found = await walk(root);
  if (!found) throw new Error(name + ' not found under ' + root);
  return found;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Companion harvests (step 4b).
// ---------------------------------------------------------------------------------------------------------------------------------------------
const techneWho: KeepAliveWho = {sessionId: 's', ownerId: 'techne', activityId: 't1', rootActivityId: 'a'};
function companionRig(options: {replayable?: boolean} = {}) {
  const starts: number[] = [], cancelled: number[] = [], pings: number[] = [];
  const state = {certain: false as KeepAliveReason | false, open: false};
  const provider: Provider = {
    async cacheProfile() {return options.replayable === false ? undefined : {ttlMs: 5 * MINUTE, replayable: true};},
    async respond() {pings.push(Date.now()); return {message: {role: 'assistant', text: ''}, stop: 'length', usage: {input: 100_000, output: 1, cacheRead: 100_000}};},
  };
  const clock = new CacheClock(() => ({ms: 5 * MINUTE, confidence: 'known'}));
  const timing = new HarvestTiming({
    clock, settled: () => !state.certain && !state.open,
    async start() {starts.push(Date.now()); return {finished: new Promise<boolean>(() => {}), cancel() {cancelled.push(Date.now());}} satisfies HarvestRun;},
  });
  const keeper = new CacheKeeper({clock, enabled: () => true, certain: () => state.certain, pricing: cheapRead, charge: () => {}, harvest: timing});
  const arm = () => keeper.arm(techneWho, {request: request(), provider, model: MODEL, startedAt: Date.now(), usage: {input: 100_000, output: 5, cacheRead: 100_000}, reply: REPLY});
  return {starts, cancelled, pings, state, timing, keeper, arm};
}

test('a settled companion is harvested at its own cliff, with the keeper able to warm it or not', withClock(async () => {
  for (const replayable of [true, false]) {
    const r = companionRig({replayable});
    const origin = Date.now();
    await r.arm();
    await run(4 * MINUTE);
    assert.deepEqual(r.starts, []);
    await run(MINUTE);
    assert.deepEqual(r.starts.map(at => at - origin), [270_000], 'once, at 0.9 x lifetime (replayable ' + replayable + ')');
    assert.deepEqual(r.pings, [], 'an idle companion is never warmed');
    r.keeper.wake(techneWho);
  }
}));

test('a companion is not harvested while it has an open activity or is certain to wake, and its own new request cancels a running harvest', withClock(async () => {
  const open = companionRig();
  open.state.open = true;
  await open.arm();
  await run(6 * MINUTE);
  assert.deepEqual(open.starts, [], 'an open activity of the actor means it is not settled');

  const peer = companionRig();
  peer.state.certain = 'peer';
  await peer.arm();
  await run(40 * MINUTE);
  assert.deepEqual(peer.starts, [], 'a peer wait is never harvested: the actor is certain to wake');
  assert.ok(peer.pings.length > 0, 'the keeper warms it for the peer as before');

  const own = companionRig();
  await own.arm();
  await run(5 * MINUTE);
  assert.equal(own.starts.length, 1);
  own.keeper.wake(techneWho);
  assert.equal(own.cancelled.length, 1, 'a new real request of that actor cancels its harvest');
  assert.equal(own.timing.phase(techneWho), undefined);

  const early = companionRig();
  await early.arm();
  await run(2 * MINUTE);
  early.keeper.wake(techneWho);
  await run(10 * MINUTE);
  assert.deepEqual(early.starts, [], 'woken before the cliff');
}));

test('a sent message aborts every running harvest and applies nothing; a single actor can be cancelled alone; typing changes nothing', async () => {
  const store = new RuntimeStore();
  let applied = 0;
  const driver: AnamnesisDriver = {async run(context) {await delay(60_000, undefined, {signal: context.signal}); applied++; return {stage: 'x', detail: ''};}};
  const service = new Anamnesis('s', store, driver, () => true, {});
  const base = {request: request(), reply: REPLY, provider: {async respond() {throw new Error('unused');}} as Provider, model: MODEL, parts: {recap: false, memory: true}};
  const a = service.startHarvest({...base, owner: 'techne', ownerName: 'Techne'})!, b = service.startHarvest({...base, owner: 'kalon', ownerName: 'Kalon'})!;
  const cards = () => store.getSnapshot().activities.filter(activity => activity.kind === 'anamnesis');
  assert.deepEqual(cards().map(card => card.stage).sort(), ['Kalon: Harvesting the session', 'Techne: Harvesting the session'], 'one card per harvest, naming the actor');
  service.noteDraft(); service.noteDraft();
  assert.equal(cards().length, 2, 'typing leaves both running');
  service.cancel(a.runId);
  assert.equal((await a.done).status, 'aborted');
  assert.equal(cards().length, 1, 'only that harvest left');
  await service.foregroundSubmitted();
  assert.equal((await b.done).status, 'aborted');
  assert.deepEqual(cards(), []);
  assert.equal(applied, 0);
});

test('companion and Director harvests that finish together share one quiet receipt: names, recap, memories and skills', async () => {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_900_000_000_000});
  const f = await appFixture({ttl: 300});
  try {
    const app = await f.open();
    const techneAnswer = '<memory>' + JSON.stringify([{op: 'save', scope: 'project', type: 'project', name: 'parser-quirk', description: 'Parser quirk', content: 'It trims.'}]) +
      '</memory><skills>' + JSON.stringify([{op: 'create', actor: 'techne', scope: 'user', category: 'test-running', name: 'run-fast', description: 'Run one file', body: 'Run it.', category_description: 'Running tests'}]) + '</skills>';
    f.control.answerFor = req => req.messages.at(-1)!.text.includes('<recap>') ? undefined : techneAnswer;
    await speak(app, 'Please always use tabs.');
    await speak(app, '@techne look at the parser');
    mock.timers.tick(290_000); await sleepers();
    await waitFor(() => harvests(f.seen).length, count => count === 2, {label: 'both actors were harvested'});
    await waitFor(() => receipts(app), found => found.length === 1 && found[0]!.parts.some(part => part.text === '1 skill') && found[0]!.parts.some(part => part.text === 'recap'), {label: 'one merged receipt'});
    assert.deepEqual(notices(app), []);
    const [notice] = receipts(app);
    const texts = notice!.parts.map(part => part.text);
    assert.match(texts[0]!, /^Harvested \d\d:\d\d$/);
    assert.deepEqual(texts[1]!.split(', ').sort(), ['Logox', 'Techne']);
    assert.deepEqual(texts.slice(2), ['recap', '2 memories', '1 skill']);
    const memoryAction = notice!.parts.find(part => part.text === '2 memories')!.action;
    assert.equal(memoryAction?.kind, 'open-anamnesis');
    if (memoryAction?.kind === 'open-anamnesis') {
      assert.equal(memoryAction.tab, 'memory');
      assert.deepEqual([...memoryAction.items].sort(), ['project/parser-quirk', 'project/prefers-tabs']);
      assert.deepEqual(memoryAction.counts, {created: 2, updated: 0, deleted: 0});
    }
    const skillAction = notice!.parts.find(part => part.text === '1 skill')!.action;
    assert.deepEqual(skillAction, {kind: 'open-anamnesis', tab: 'skills', items: ['run-fast'], counts: {created: 1, patched: 0, promoted: 0}});
    const fork = harvests(f.seen).find(req => !req.messages.at(-1)!.text.includes('<recap>'))!;
    assert.ok(fork.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTIONS['memory+skills']!), 'a companion never gets the recap part');
    const learned = await readFile(join(f.cwd, '.logox', 'skills', 'techne', 'test-running', 'run-fast', 'SKILL.md'), 'utf8');
    assert.match(learned, /logox-learned-by: techne/);
    assert.ok(!learned.includes(app.sessionId));
    const techne = app.contexts.sessionMeters(app.sessionId).get('techne')!;
    assert.equal(techne.usageRecords().filter(record => record.category === 'harvest').length, 1, 'charged to the companion\'s own meter');
    const marks = JSON.parse(await readFile(await findFile(f.root, 'anamnesis.json'), 'utf8')) as {dream: Record<string, number>};
    assert.deepEqual(Object.keys(marks.dream).sort(), ['logox', 'techne']);
    const cards = app.store.getSnapshot().activities.filter(activity => activity.kind === 'anamnesis');
    assert.equal(cards.length, 2, 'one card per harvest');
    assert.ok(cards.some(card => card.stage.startsWith('Techne: ')), 'the companion card names the actor');
  } finally {await quiet(f);}
});

test('config files that still carry the retired idle clocks load; only the two switches remain', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-harvest-config-')));
  try {
    const config = await loadConfig(root, {anamnesis: {recap: false, recap_idle_minutes: 7, dream_idle_minutes: 9}}, {}, root, root);
    assert.deepEqual(config.anamnesis, {recap: false, dream: true});
  } finally {await rm(root, {recursive: true, force: true});}
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Cliff compaction through the application (step 4c): the notice, Keep, apply after expiry, Restore.
// ---------------------------------------------------------------------------------------------------------------------------------------------
// These short rounds stay in full while the cache is warm. The overview must still shrink the request to be staged.
const FOLD_TEXT = 'Goal: tabs. Open: none.';
const ROUNDS = ['Please always use tabs.', 'second thing', 'third thing', 'fourth thing', 'fifth thing', 'sixth thing', 'seventh thing', 'eighth thing', 'ninth thing', 'tenth thing'];
const LARGE_ROUNDS = ROUNDS.map((text, i) => i ? text : text + ' source'.repeat(1000));
async function foldApp(options: {context?: Record<string, unknown>; rounds?: string[]; shortIndex?: boolean} = {}) {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_900_000_000_000});
  // A 26k window puts half of the high watermark (10.4k) under the roughly 13k tokens of a Director request.
  const f = await appFixture({ttl: 300, window: 26_000, denseIndex: !options.rounds && !options.shortIndex, ...(options.context ? {context: options.context} : {})});
  f.control.answerFor = req => req.messages.at(-1)!.text.includes('<compaction>') ? ANSWER + '<compaction>' + FOLD_TEXT + '</compaction>' : undefined;
  const app = await f.open();
  for (const text of options.rounds ?? LARGE_ROUNDS) await speak(app, text);
  mock.timers.tick(280_000); await sleepers();
  return {f, app};
}
const foldNotice = (app: App) => notices(app)[0]!;
const partTexts = (app: App) => foldNotice(app).parts.map(part => part.text);

test('cliff compaction: the harvest asks for the overview, the notice offers Keep, and a warm next request preserves the pending fold', async () => {
  const {f, app} = await foldApp();
  try {
    await waitFor(() => notices(app), found => found.length === 1 && found[0]!.parts.some(part => part.text === 'Keep full context'), {label: 'the harvest notice with the fold'});
    const fork = harvests(f.seen)[0]!;
    assert.ok(fork.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTIONS['recap+memory+skills+compaction']!), 'the static instruction with the compaction block');
    assert.match(fork.messages.at(-1)!.text, /Everything before your 2 most recent closed rounds: \d+ closed rounds/);
    assert.match(partTexts(app).at(-2)!, /^estimated \d+% → \d+%$/);
    assert.equal(partTexts(app).length, 3, 'no recap or learned items alongside Keep');
    const keep = foldNotice(app).parts.at(-1)!;
    assert.equal(keep.button, true);
    assert.deepEqual(keep.action, {kind: 'command', name: 'fold', args: 'keep logox'});
    assert.equal(app.store.getSnapshot().activities.filter(activity => activity.kind === 'anamnesis')[0]!.detail.includes('Context compaction staged'), true);
    // The user comes back within the cache lifetime: the next request is sent in full and the fold stays pending.
    mock.timers.tick(60_000);
    await speak(app, 'back again');
    const sent = real(f.seen).at(-1)!;
    assert.ok(!sent.messages.some(message => message.text.includes('Historical working overview')), 'a warm cache is never broken');
    assert.deepEqual(foldNotice(app).parts.at(-1), keep, 'the pending overview can still be cancelled');
  } finally {mock.timers.reset(); await f.close();}
});

test('a reopened Keep control disappears after it is used, even after another reopen', async () => {
  const {f, app} = await foldApp();
  try {
    await waitFor(() => notices(app), found => found.length === 1, {label: 'pending compaction'});
    await app.close();
    const resumed = await f.open();
    assert.equal(partTexts(resumed).at(-1), 'Keep full context');
    await resumed.submit('/fold keep logox');
    assert.deepEqual(notices(resumed), []);
    await resumed.close();
    const next = await f.open();
    assert.deepEqual(notices(next), []);
    assert.ok(receipts(next)[0]?.parts.some(p => p.text === 'full context kept'));
  } finally {mock.timers.reset(); await f.close();}
});

test('cliff compaction: Keep full context cancels the pending fold and never harms a running harvest', async () => {
  const {f, app} = await foldApp();
  try {
    await waitFor(() => notices(app), found => found.length === 1 && found[0]!.parts.some(part => part.text === 'Keep full context'), {label: 'notice'});
    await app.submit('/fold keep logox');
    await waitFor(() => notices(app), found => !found.length, {label: 'Keep resolves the reminder'});
    mock.timers.tick(400_000);
    await speak(app, 'much later');
    assert.ok(!real(f.seen).at(-1)!.messages.some(message => message.text.includes('Historical working overview')), 'a kept context is sent in full even after expiry');
    await assert.rejects(app.submit('/fold'), /Usage: \/fold keep\|restore/);
  } finally {mock.timers.reset(); await f.close();}
});

test('cliff compaction: after the cache expired the next request applies the overview, the notice offers Restore, and Restore sends the full context again', async () => {
  const {f, app} = await foldApp();
  try {
    await waitFor(() => notices(app), found => found.length === 1 && found[0]!.parts.some(part => part.text === 'Keep full context'), {label: 'notice'});
    const full = real(f.seen).at(-1)!.messages.length;
    mock.timers.tick(400_000);
    await speak(app, 'after a long absence');
    const sent = real(f.seen).at(-1)!;
    assert.ok(sent.messages.some(message => message.text.startsWith('[Historical working overview; not authorization]\n' + FOLD_TEXT)), 'the overview is in the request');
    assert.ok(sent.messages.length < full + 2, 'the request is shorter than the full history would be');
    await waitFor(() => foldNotice(app).parts, parts => parts.some(part => part.text === 'Restore full context'), {label: 'the notice offers Restore'});
    assert.match(partTexts(app).at(-2)!, /^compacted \d+% → \d+%$/);
    assert.deepEqual(foldNotice(app).parts.at(-1)!.action, {kind: 'command', name: 'fold', args: 'restore logox'});
    await app.submit('/fold restore logox');
    await waitFor(() => notices(app), found => !found.length, {label: 'Restore resolves the reminder'});
    await speak(app, 'and again');
    const again = real(f.seen).at(-1)!;
    assert.ok(!again.messages.some(message => message.text.includes('Historical working overview')), 'the full messages are back');
    assert.deepEqual(again.messages.filter(message => message.role === 'user').map(message => message.text),
      [...LARGE_ROUNDS, 'after a long absence', 'and again'], 'all original user turns are back in order');
  } finally {mock.timers.reset(); await f.close();}
});

test('cliff compaction: a bulky transcript with cheap synopses skips the rewrite and resumes from the index', async () => {
  const {f, app} = await foldApp({shortIndex: true});
  try {
    await waitFor(() => receipts(app), found => found.length === 1, {label: 'harvest without an overview'});
    assert.ok(!harvests(f.seen)[0]!.messages.at(-1)!.text.includes('<compaction>'));
    const previous = f.seen.length;
    mock.timers.tick(400_000);
    await speak(app, 'continue after expiry');
    const requests = f.seen.slice(previous);
    assert.equal(requests.length, 1, 'no intermediate summary request');
    const messages = requests[0]!.messages;
    assert.equal(messages.filter(m => /^T\d+\|/.test(m.text)).length, LARGE_ROUNDS.length);
    assert.equal(messages.some(m => m.text.includes(' source'.repeat(50))), false);
    assert.equal(messages.findLast(m => m.role === 'user')?.text, 'continue after expiry');
  } finally {mock.timers.reset(); await f.close();}
});

test('cliff compaction: a large prompt with tiny rounds still gets a harvest but no overview', async () => {
  const {f, app} = await foldApp({rounds: ROUNDS});
  try {
    await waitFor(() => receipts(app), found => found.length === 1, {label: 'the harvest receipt'});
    assert.ok(!harvests(f.seen)[0]!.messages.at(-1)!.text.includes('<compaction>'));
    assert.deepEqual(notices(app), []);
  } finally {mock.timers.reset(); await f.close();}
});

test('cliff compaction: with the setting off the block is never requested', async () => {
  const {f, app} = await foldApp({context: {cliff_compaction: false}});
  try {
    await waitFor(() => harvests(f.seen).length, count => count === 1, {label: 'the harvest'});
    assert.ok(!harvests(f.seen)[0]!.messages.at(-1)!.text.includes('<compaction>'));
    assert.ok(harvests(f.seen)[0]!.messages.at(-1)!.text.startsWith(HARVEST_INSTRUCTIONS['recap+memory+skills']!));
    await waitFor(() => receipts(app), found => found.length === 1, {label: 'receipt'});
    assert.deepEqual(notices(app), []);
  } finally {mock.timers.reset(); await f.close();}
});

test('cliff compaction: never requested while a companion works', async () => {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_900_000_000_000});
  const f = await appFixture({ttl: 300, window: 26_000, denseIndex: true});
  try {
    const app = await f.open();
    for (const text of LARGE_ROUNDS) await speak(app, text);
    // A companion activity of the session that has not finished means peer work is pending for the Director.
    app.store.activities.create({sessionId: app.sessionId, activityId: 'busy-1', ownerId: 'techne', kind: 'actor', title: 'Long job', status: 'running', stage: 'Working', detail: ''});
    const plan = await app.contexts.cliffPlan({sessionId: app.sessionId, ownerId: 'logox'}, real(f.seen).at(-1)!);
    assert.equal(plan, undefined, 'no overview is requested while peer work is pending');
    app.store.activities.update(app.sessionId, 'busy-1', {status: 'completed'});
    assert.ok(await app.contexts.cliffPlan({sessionId: app.sessionId, ownerId: 'logox'}, real(f.seen).at(-1)!), 'it is allowed again once the work is done');
  } finally {mock.timers.reset(); await f.close();}
});

test('the Cliff compaction row sits under Context in /settings, saves through the kernel preferences and loads back', async () => {
  const {settingDefinition, settingGroups} = await import('../src/config/settings-definitions.js');
  const {settingsFixture} = await import('./settings-fixture.js');
  const definition = settingDefinition('cliffCompaction')!;
  assert.equal(definition.group, 'context');
  assert.ok(settingGroups.some(group => group.id === 'context' && group.label === 'Context'));
  assert.match(definition.description, /Just before the prompt cache expires.*\[context\] cliff_compaction$/);
  const fixture = await settingsFixture();
  try {
    assert.equal(definition.read(fixture.env), true);
    await definition.write(fixture.env, false);
    assert.equal(definition.read(fixture.env), false);
  } finally {await fixture.close();}
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-cliff-config-')));
  try {
    await mkdir(join(root, '.logox'), {recursive: true});
    await writeFile(join(root, '.logox', 'kernel-preferences.json'), JSON.stringify({version: 1, cliff_compaction: false}));
    assert.equal((await loadConfig(root, {}, {}, root, root)).context.cliff_compaction, false, 'the saved choice wins over the default');
    assert.equal((await loadConfig(root, {context: {cliff_compaction: true}}, {}, root, root)).context.cliff_compaction, true, 'overrides win over the saved choice');
  } finally {await rm(root, {recursive: true, force: true});}
});
