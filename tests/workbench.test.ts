import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {loadConfig} from '../src/config/config.js';
import {listPrograms} from '../src/resources/programs.js';
import {Resources} from '../src/resources/manager.js';
import {agentRequestBase} from '../src/kernel/agent.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {programIndex} from '../src/tools/ScriptTool/prompt.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {Tools} from '../src/tools/index.js';
import {Snapshots} from '../src/tools/snapshots.js';
import {ProgramHistory, ProgramVerifications, programDigest} from '../src/store/program-usage.js';
import {SkillUsage} from '../src/resources/skill-usage.js';
import {UsageLedger} from '../src/context/usage.js';
import {workbenchSnapshot} from '../src/commands/workbench-model.js';
import {workbenchFrame} from '../src/commands/workbench.js';
import {amount, duration, latencyBound, tokens} from '../src/commands/workbench-format.js';
import {sessionQuery} from '../src/runtime/session-query.js';
import {evalRoot, readEvalReportSummary} from '../src/store/eval-reports.js';
import type {EvalRunnerControlV1, EvalRunOptionsV1} from '../src/runtime/workbench-contracts.js';
import {programAssetId, skillAssetId, toolAssetId} from '../src/runtime/workbench-contracts.js';
import {workbenchFixture} from './workbench-fixture.js';
import {createTestApplication, projectData} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

async function project(t: test.TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-workbench-')));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const dir = join(cwd, '.logox', 'programs');
  await mkdir(join(dir, 'design'), {recursive: true});
  await writeFile(join(dir, 'design', 'render.js'), 'return "private source"');
  return {cwd, dir};
}

async function saveReport(home: string, tier: 'quick' | 'full') {
  const base = workbenchFixture().reports[0]!, runId = tier + '-demo';
  const dir = join(evalRoot(home), runId);
  const ids = tier === 'quick' ? ['t04', 't09'] : ['t02', 't04', 't06', 't09'];
  const report = {...base, runId, tier, replayStatus: 'unverified',
    fingerprint: {...base.fingerprint, taskKeys: Object.fromEntries(ids.map(id => [id, id]))},
    tasks: ids.map(id => ({...base.tasks[0], id, taskKey: id})),
    freshBaseline: tier === 'quick' ? base.freshBaseline : {source: 'paired', meanScore: 65}};
  await mkdir(dir, {recursive: true});
  await writeFile(join(dir, 'eval-summary.v1.json'), JSON.stringify(report));
}

test('Team Evals reads persisted reports and offline replay replaces only the selected status once', async t => {
  const {cwd} = await project(t), home = join(cwd, 'home');
  await saveReport(home, 'quick');
  await saveReport(home, 'full');
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 24000}}, {}, cwd, home);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home, boundary: cwd}});
  const updates = t.mock.method(app.surfaces, 'updateWorkbench');
  try {
    await app.submit('/workbench team');
    await waitFor(() => updates.mock.callCount(), n => n === 2);
    const page = app.surfaces.getSnapshot();
    assert.ok(page?.kind === 'page' && page.workbench?.snapshot);
    const text = page.tabs[3]!.lines.join('\n');
    assert.match(text, /Full[\s\S]*fresh: 65 · paired/);
    assert.match(text, /Quick[\s\S]*fresh\*: 70 · reused[\s\S]*Historical baseline: \$9\.00[\s\S]*Actual run usage: \$2\.00/);
    assert.match(text, /program:design\/render: b{64}/);
    const actions = app.surfaces.workbenchEvals!;
    await actions.replay('../quick-demo');
    assert.match(actions.snapshot().message!, /Invalid evaluation run ID/);
    assert.equal(updates.mock.callCount(), 2);
    // Deliberately absent answer files: the real offline CLI must persist a mismatch.
    await actions.replay('quick-demo');
    assert.equal(updates.mock.callCount(), 3);
    const refreshed = app.surfaces.getSnapshot();
    assert.ok(refreshed?.kind === 'page' && refreshed.workbench?.snapshot);
    assert.equal(refreshed.id, page.id);
    assert.deepEqual(Object.fromEntries(refreshed.workbench.snapshot.reports.map(r => [r.runId, r.replayStatus])),
      {'full-demo': 'unverified', 'quick-demo': 'mismatch'});
    assert.equal((await readEvalReportSummary('quick-demo', evalRoot(home))).replayStatus, 'mismatch');
  } finally {await app.close();}
});

test('paid work requires one current confirmation, follows job events and cancels on shutdown', async t => {
  const {cwd} = await project(t), home = join(cwd, 'home');
  const config = await loadConfig(cwd, {provider: {name: 'deepseek', model: 'fixture', base_url: 'http://127.0.0.1:8000/v1',
    context_window: 24000}}, {}, cwd, home);
  let changed!: (job: string) => void, estimated: EvalRunOptionsV1 | undefined;
  let status: Awaited<ReturnType<EvalRunnerControlV1['status']>> = {state: 'running', progressText: 'personal · t04'};
  const starts: string[] = [], cancelled: string[] = [];
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home, boundary: cwd}, evalRunner: notify => {
    changed = notify;
    return {
      async estimate(options) {
        estimated = options;
        return {tasks: ['t04', 't09'], estimateFingerprint: 'approved', freshMode: 'reused', reusedFreshRunId: 'prior', note: 'Only personal will run.'};
      },
      async start(options, fingerprint) {
        assert.equal(options, estimated);
        starts.push(fingerprint);
        if (starts.length === 1) throw Error('Evaluation estimate changed.');
        status = {state: 'running', progressText: 'personal · t04'};
        return {jobId: 'job-' + starts.length};
      },
      async status() {return status;},
      async cancel(id) {cancelled.push(id); status = {state: 'cancelled'};},
      async replay() {throw Error('Unexpected replay');},
    };
  }});
  try {
    const updates = t.mock.method(app.surfaces, 'updateWorkbench');
    await app.activeSession().query('workbench team');
    await app.submit('/workbench');
    updates.mock.resetCalls();
    await app.submit('/workbench team');
    await waitFor(() => updates.mock.callCount(), n => n === 2);
    assert.equal(estimated, undefined);
    const actions = app.surfaces.workbenchEvals!;
    const review = await actions.estimate('quick');
    assert.ok(review);
    assert.equal(starts.length, 0);
    assert.deepEqual(estimated, {tier: 'quick', provider: config.provider.name, model: 'fixture',
      endpoint: config.provider.base_url, projectDir: join(cwd, '.logox'), userDir: join(home, '.logox'), includePrograms: true});
    await review.confirm();
    await review.confirm();
    assert.match(actions.snapshot().message!, /Re-estimate/);
    assert.deepEqual(starts, ['approved']);
    await (await actions.estimate('quick'))!.confirm();
    assert.equal(actions.snapshot().message, 'personal · t04');
    await actions.cancel();
    assert.deepEqual(cancelled, ['job-2']);
    await (await actions.estimate('quick'))!.confirm();
    await saveReport(home, 'quick');
    const before = updates.mock.callCount();
    status = {state: 'completed'};
    changed('job-3');
    changed('job-3');
    await waitFor(actions.snapshot, p => p.state === 'idle');
    assert.equal(updates.mock.callCount(), before + 1);
    const page = app.surfaces.getSnapshot();
    assert.ok(page?.kind === 'page' && page.workbench?.snapshot?.reports[0]?.runId === 'quick-demo');
    await (await actions.estimate('quick'))!.confirm();
    app.surfaces.cancel();
    assert.deepEqual(starts, Array(4).fill('approved'));
  } finally {await app.close();}
  assert.deepEqual(cancelled, ['job-2', 'job-4']);
});

test('program discovery is bounded, skips links and ignores invalid names', async t => {
  const {cwd, dir} = await project(t);
  const elsewhere = join(cwd, 'elsewhere');
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, 'outside.js'), '');
  await symlink(elsewhere, join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(dir, 'not valid.js'), '');
  assert.deepEqual(await listPrograms(cwd), {names: ['design/render'], partial: false});
  await Promise.all(Array.from({length: 130}, (_, n) => writeFile(join(dir, 'file-' + n + '.js'), '')));
  const page = await listPrograms(cwd);
  assert.equal(page.names.length, 128);
  assert.equal(page.partial, true);
  const listing = programIndex(page, 'logox');
  assert.match(listing, /partial/);
  assert.equal(listing.match(/file-\d+/g)?.length, 12);
  assert.equal(programIndex({names: [], partial: false}, 'logox'), '');
});

function listed(system: string) {
  const match = system.match(/Project programs for Script use \(partial, Glob for more\): ([^.]+)\. Inspect/);
  assert.ok(match, 'expected a partial program index');
  assert.ok(match[1]!.length <= 320);
  return match[1]!.split(', ');
}

test('full names and separators fit the index even when early candidates are long', () => {
  const own = 'maker/' + 'a'.repeat(154), shared = 'a'.repeat(160);
  const index = (...names: string[]) => listed(programIndex({names: names.sort(), partial: false}, 'maker'));
  assert.deepEqual(index(own, shared, 'z'), [own, 'z']);
  assert.deepEqual(index(own, shared, 'b', 'c', 'd'), [own, 'b', 'c', 'd']);
  assert.deepEqual(index(own, shared, 'maker/z', 'other/q'), ['maker/z', shared, 'other/q']);
  const exact = 'b'.repeat(158);
  assert.deepEqual(index(own, exact, 'other/q'), [own, exact]);
});

test('concurrent actors share one frozen scan beyond the workbench page and reload each disclosed view', async t => {
  const {cwd, dir} = await project(t);
  const resources = new Resources(cwd, {home: cwd, boundary: cwd});
  await resources.reload();
  const registry = new ToolRegistry(cwd, cwd, undefined, true);
  const request = async (ownerId: string) => (await agentRequestBase(cwd, ownerId, [], resources,
    {prompt: 'Custom role', visibility: {actorId: ownerId}}, true, undefined, undefined, registry)).system;
  const roots = Array.from({length: 130}, (_, n) => 'base-' + String(n).padStart(3, '0'));
  const personal = Array.from({length: 13}, (_, n) => 'design/nested/' + String(n).padStart(2, '0'));
  await mkdir(join(dir, 'design', 'nested'));
  await mkdir(join(dir, 'design-alt'));
  await mkdir(join(dir, 'designer'));
  await Promise.all([...roots, ...personal, 'design-alt/a', 'designer/a'].map(name => writeFile(join(dir, name + '.js'), '')));
  assert.deepEqual((await listPrograms(cwd)).names, roots.slice(0, 128));
  const [first, second] = await Promise.all([request('design'), request('designer')]);
  assert.deepEqual(listed(first), [...personal.slice(0, 9), ...roots.slice(0, 3)]);
  assert.deepEqual(listed(second), ['designer/a', ...roots.slice(0, 11)]);
  await writeFile(join(dir, 'designer', 'b.js'), '');
  await mkdir(join(dir, 'late'));
  await writeFile(join(dir, 'late', 'x.js'), '');
  assert.equal(await request('designer'), second);
  assert.deepEqual(listed(await request('late')), roots.slice(0, 12));
  assert.equal(await registry.reloadUserConfigs(), true);
  assert.equal(await request('design'), first);
  assert.deepEqual(listed(await request('designer')), ['designer/a', 'designer/b', ...roots.slice(0, 10)]);
  assert.equal(listed(await request('late'))[0], 'late/x');
  await writeFile(join(dir, 'zzz.js'), '');
  assert.equal(await registry.reloadUserConfigs(), false, 'an undisclosed name does not change the prompt');
  await writeFile(join(cwd, '.logox', 'tools.json'), JSON.stringify({Read: {roles: ['design', 'late']}}));
  assert.equal(await registry.reloadUserConfigs(), true);
  assert.doesNotMatch(await request('designer'), /Project programs for Script use/);
  assert.equal(await request('design'), first);
});

test('only actors with Script and Read discover program names, frozen per session until reload', async t => {
  const {cwd, dir} = await project(t);
  const resources = new Resources(cwd, {home: cwd, boundary: cwd});
  await resources.reload();
  const registry = new ToolRegistry(cwd, cwd, undefined, true);
  const request = async (tools: ToolRegistry, unavailableTools: string[] = []) => (await agentRequestBase(
    cwd, 'logox', [], resources, undefined, true, undefined, undefined, tools,
    {capabilities: {toolDiscovery: 'none', runtimeInstructions: 'meta-user', caching: 'none'}, history: [], unavailableTools})).system;
  assert.doesNotMatch(await request(new ToolRegistry(cwd, cwd)), /design\/render/);
  const initial = await request(registry);
  assert.match(initial, /design\/render/);
  assert.doesNotMatch(initial, /private source/);
  for (const name of ['Script', 'Read']) assert.doesNotMatch(await request(registry, [name]), /design\/render/);
  await writeFile(join(dir, 'audit.js'), 'throw Error("must not execute")');
  assert.equal(await request(registry), initial);
  const fresh = await request(new ToolRegistry(cwd, cwd, undefined, true));
  assert.match(fresh, /audit, design\/render/);
  assert.equal(await registry.reloadUserConfigs(), true);
  assert.equal(await request(registry), fresh);
  assert.equal(await registry.reloadUserConfigs(), false);
});

test('workbench exposes only scoped metadata, leaves MCP cold and cannot replace a newer surface', async t => {
  const {cwd} = await project(t);
  const marker = join(cwd, 'started');
  const config = await loadConfig(cwd, {tools: {script: true}, provider: {model: 'fixture', context_window: 24000},
    mcp: {playwright: false, servers: {design: {command: process.execPath,
      args: ['-e', 'require("fs").writeFileSync(process.argv[1], "started")', marker, 'private argument'], env: {TOKEN: 'private value'}}}}},
    {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
  try {
    const revision = programDigest('run');
    await app.tools.programs.record('techne', 'other', true, [{name: 'design/render', revision, outcome: 'returned'}]);
    const before = app.store.getSnapshot().messages.length;
    await app.submit('/workbench me', 'techne');
    const page = app.surfaces.getSnapshot();
    assert.ok(page?.kind === 'page');
    assert.equal(page.title, 'Workbench · techne');
    assert.deepEqual(page.tabs.map(tab => tab.id), ['overview', 'programs', 'knowledge', 'growth']);
    const text = page.tabs.flatMap(tab => tab.lines).join('\n');
    assert.match(text, /design: stopped/);
    assert.match(text, /design\/render/);
    assert.match(text, /1 via Automa/);
    assert.ok(text.includes(revision.slice(0, 12)));
    assert.doesNotMatch(JSON.stringify(page), /private (argument|value|source)/);
    assert.equal(app.store.getSnapshot().messages.length, before);
    app.surfaces.cancel();
    await app.submit('/workbench me', 'logox');
    const director = app.surfaces.getSnapshot();
    assert.ok(director?.kind === 'page');
    assert.ok(!JSON.stringify(director.tabs).includes(revision.slice(0, 12)));
    app.surfaces.cancel();
    const old = app.submit('/workbench');
    await app.submit('/status');
    await old;
    const active = app.surfaces.getSnapshot();
    assert.ok(active?.kind === 'page' && active.initialTab === 'status');
    await assert.rejects(readFile(marker), {code: 'ENOENT'});
  } finally {await app.close();}
});

test('one bounded inventory feeds all actors, with summary readers and no shared writes', async t => {
  const {cwd} = await project(t);
  const config = await loadConfig(cwd, {tools: {script: true}, provider: {model: 'fixture', context_window: 24000}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
  try {
    const fixture = workbenchFixture();
    t.mock.method(app.resources, 'skillsFor', ({actorId}: {actorId: string}) => [{name: 'same', description: 'Shared',
      source: actorId === 'logox' ? 'built-in' : 'user', path: join(cwd, 'same.md'), revision: 'a'.repeat(64), level: 'core'}]);
    const calls = {scan: 0, memory: 0, telemetry: 0, evals: 0};
    const inventory = t.mock.method(app.extensions.mcp, 'inventoryByOwner');
    const history = t.mock.method(app.tools.programs, 'list');
    const resources = t.mock.method(app.resources, 'snapshot');
    const snapshot = await workbenchSnapshot({
      ...app, cwd, homeDir: cwd, session: app.sessionId, toolRegistry: new ToolRegistry(cwd, cwd, undefined, true),
      memoryIndex() {
        calls.memory++;
        return [...fixture.memory, {scope: 'project', type: 'feedback', name: 'correction', learnedBy: 'techne',
          date: new Date().toISOString(), visibleActors: ['techne']}];
      },
      async telemetry(window) {calls.telemetry++; assert.deepEqual(window, {label: '7d'}); return fixture.telemetry;},
      async evalReports() {calls.evals++; return fixture.reports;},
    }, async path => {calls.scan++; return listPrograms(path);});
    assert.deepEqual(calls, {scan: 1, memory: 1, telemetry: 1, evals: 1});
    for (const probe of [inventory, history, resources]) assert.equal(probe.mock.callCount(), 1);
    assert.equal(snapshot.actors[0]!.actorId, 'logox');
    const techne = snapshot.actors.find(a => a.actorId === 'techne')!;
    assert.equal(techne.telemetry?.usage.inputTokens, 100);
    assert.equal(techne.programs[0]!.assetId, programAssetId('design/render'));
    assert.equal(techne.programs[0]!.verification.status, 'changed_since_check');
    assert.deepEqual(techne.highlights, ['Feedback · correction', 'Changed since check · design/render', '4 calls · 20.0% cache hit']);
    assert.deepEqual(techne.changes, ['Feedback · correction', 'Changed since check · design/render']);
    assert.equal(snapshot.actors[0]!.memory.length, 1);
    assert.equal(snapshot.actors[0]!.skills.some(s => s.name === 'lighting'), false);
    assert.deepEqual(snapshot.actors[0]!.skills.map(s => s.assetId), ['skill:built-in:same']);
    assert.equal(techne.skills.find(s => s.name === 'same')?.assetId, 'skill:user:same');
    assert.equal(snapshot.actors[0]!.skills[0]!.revision, 'a'.repeat(64));
    assert.equal(snapshot.telemetry!.team.usage.inputTokens, 200);
    assert.equal(snapshot.tools.some(t => t.assetId === toolAssetId('mcp', 'demo', 'render')), true);
    assert.equal(toolAssetId('mcp__demo__render'), 'tool:mcp:demo:render');
    assert.equal(snapshot.skills.some(s => s.assetId === skillAssetId('project', 'lighting')), true);
    assert.equal(snapshot.reports[0]!.runId, 'quick-demo');
    assert.ok(Object.isFrozen(snapshot.actors) && Object.isFrozen(techne.telemetry));
    assert.equal(Object.isFrozen(fixture.telemetry), false);
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  } finally {await app.close();}
});

test('workbench formats money, tokens, elapsed time and open-ended latency buckets', () => {
  const bucket = {estimated: 0.041239999999999996, currency: 'USD', partialCount: 0, zeroCostCount: 0};
  assert.equal(amount(bucket), '$0.04');
  assert.equal(amount({...bucket, currency: 'EUR', estimated: 3}), 'EUR 3.00');
  assert.deepEqual([1_200_000, 248_000, 850].map(tokens), ['1.2M', '248k', '850']);
  assert.deepEqual([1_000_000, 3_884_441, 9_900_000, 10_000_000].map(tokens), ['1.0M', '3.9M', '9.9M', '10M']);
  assert.deepEqual([2559000, 18400, 240, 0].map(duration), ['42m39s', '18.4s', '240ms', '0s']);
  assert.deepEqual([60000, 98000].map(latencyBound), ['≥60s', '≥60s']);
});

test('the roster starts on the current actor; tool inspection preserves its owner and asset through refresh', async t => {
  const {cwd} = await project(t);
  const config = await loadConfig(cwd, {tools: {script: true}, provider: {model: 'fixture', context_window: 24000}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
  const {sessionId, store, surfaces} = app;
  const workbench = () => {const page = surfaces.getSnapshot(); return page?.kind === 'page' ? page.workbench : undefined;};
  try {
    const call = {id: 's', name: 'Script', arguments: '{}'};
    const child = {id: 'c', name: 'demo/render', arguments: '{}'};
    const step = {state: 'completed' as const, elapsedMs: 12, title: 'Read', call,
      script: [{call: child, state: 'completed' as const, elapsedMs: 8, text: 'ok'}]};
    const id = store.message(sessionId, 'techne', 'assistant', '', {kind: 'tool', step});
    const text = store.message(sessionId, 'logox', 'assistant', 'Read');
    const direct = store.message(sessionId, 'logox', 'assistant', '', {kind: 'tool',
      step: {state: 'completed', elapsedMs: 5, title: 'Read', call: {id: 'r', name: 'Read', arguments: '{}'}}});
    const before = store.getSnapshot().messages;
    assert.equal(await surfaces.inspectTool!(text), false);
    assert.equal(await surfaces.inspectTool!(id, 1), false);
    assert.equal(await surfaces.inspectTool!(id), false);
    const updates = t.mock.method(surfaces, 'updateWorkbench');
    const ready = surfaces.inspectTool!(id, 0);
    assert.equal(workbench()?.assetId, 'tool:mcp:demo:render');
    assert.equal(workbench()?.actorId, 'techne');
    assert.equal(await ready, true);
    await waitFor(() => updates.mock.callCount(), n => n === 2, {label: 'tool page refreshed'});
    assert.ok(workbench()?.snapshot);
    assert.equal(workbench()?.assetId, 'tool:mcp:demo:render');
    assert.equal(workbench()?.actorId, 'techne');
    assert.equal(await surfaces.inspectTool!(direct), false);
    surfaces.cancel();
    assert.equal(await surfaces.inspectTool!(direct), true);
    assert.equal(workbench()?.assetId, 'tool:Read');
    assert.equal(workbench()?.actorId, 'logox');
    surfaces.cancel();
    await app.submit('/workbench', 'techne');
    assert.equal(workbench()?.actorId, null);
    assert.equal(workbench()?.focusActorId, 'techne');
    assert.equal(store.getSnapshot().messages, before);
  } finally {await app.close();}
});

test('closing the first snapshot before catch-up cannot redraw it or a replacement workbench', async t => {
  const {cwd} = await project(t);
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 24000}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json')});
  const updates = t.mock.method(app.surfaces, 'updateWorkbench');
  const stop = app.surfaces.subscribe(() => {
    const open = app.surfaces.getSnapshot();
    if (open?.kind !== 'page' || !open.workbench?.snapshot) return;
    stop();
    app.surfaces.cancel();
    app.surfaces.openWorkbench(workbenchFrame(null), undefined);
  });
  try {
    await app.submit('/workbench');
    assert.equal(app.surfaces.getSnapshot()?.title, 'Workbench · Team');
  } finally {stop(); await app.close();}
  assert.equal(updates.mock.callCount(), 1);
});

test('cold workbench refreshes once in place with actor trends and independent team asset totals', async t => {
  const {cwd} = await project(t), home = join(cwd, 'home'), dataDir = await projectData(cwd, home);
  const ownerId = 'techne', folder = join(cwd, '.logox', 'skills', ownerId), file = join(folder, 'lighting', 'SKILL.md');
  await mkdir(join(folder, 'lighting'), {recursive: true});
  await writeFile(file, '---\nname: lighting\ndescription: Test lighting\nmetadata:\n  logox-origin: learned\n  logox-learned-by: kalon\n  logox-learned-at: "2026-12-17"\n---\nSteps.');
  const config = await loadConfig(cwd, {tools: {script: true}, provider: {model: 'fixture', context_window: 24000}}, {}, cwd, home);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home, boundary: cwd}, authPath: join(home, 'auth.json')});
  const {sessionId} = app;
  const open = async (command: string) => {
    await app.submit(command, ownerId);
    const page = app.surfaces.getSnapshot();
    assert.ok(page?.kind === 'page' && page.workbench?.snapshot);
    app.surfaces.cancel();
    return page;
  };
  try {
    const usage = new UsageLedger(join(dataDir, 'state', 'usage'), assert.fail);
    usage.record(sessionId, ownerId, {id: 'previous', time: Date.now() - 8 * 86400000, category: 'task', model: 'fixture',
      input: 100, output: 20, cacheRead: 50, cacheWrite: 0});
    usage.record(sessionId, ownerId, {id: 'u', time: Date.now(), category: 'task', model: 'fixture',
      input: 137, output: 12, cacheRead: 27, cacheWrite: 0});
    await usage.flush();
    const skills = new SkillUsage({cwd, home, dataDir, resources: app.resources, onError: error => assert.fail(String(error))});
    skills.read(file, {sessionId, actorId: ownerId, activityId: 'a'}, await readFile(file));
    await skills.idle();
    const name = 'design/render', revision = programDigest('previous');
    await new ProgramVerifications(dataDir).record({name, revision, passed: true, checkDigest: programDigest('check'),
      evidenceRef: 'local', verifiedAt: new Date().toISOString(), by: ownerId});
    const call = {id: 's', name: 'Script', arguments: '{}'};
    const priorTime = Date.now() - 8 * 86400000;
    for (let i = 0; i < 3; i++) {
      await app.journal.append({version: 1, sessionId, ownerId, role: 'assistant', text: '', time: priorTime + i,
        message: {role: 'assistant', text: '', toolCalls: [{...call, id: 'prior-' + i}]}});
    }
    await app.journal.append({version: 1, sessionId, ownerId, role: 'assistant', text: 'Done.',
      message: {role: 'assistant', text: 'Done.'}});
    await app.journal.append({version: 1, sessionId, ownerId, role: 'tool', text: 'ok',
      message: {role: 'tool', name: call.name, callId: call.id, text: 'ok', isError: false},
      step: {title: call.name, call, state: 'completed', elapsedMs: 20,
        script: [{call: {id: 'r', name: 'Read', arguments: '{}'}, text: 'ok', state: 'completed', elapsedMs: 10}],
        programRuns: [{name, revision, outcome: 'returned', durationMs: 10, actorId: ownerId, worker: false}]}});
    const updates = t.mock.method(app.surfaces, 'updateWorkbench');
    const list = t.mock.method(app.tools.programs, 'list');
    await app.submit('/workbench me', ownerId);
    const cold = updates.mock.calls[0]!.arguments[0];
    assert.equal(cold.workbench!.snapshot!.telemetry!.coverage.sessionsStaleOrPending, 1);
    assert.match(cold.tabs[3]!.lines[0]!, /Updating 1 session…/);
    const id = app.surfaces.getSnapshot()!.id;
    const actor = await waitFor(app.surfaces.getSnapshot, page =>
      page?.kind === 'page' && page.workbench?.snapshot?.telemetry?.coverage.sessionsIncluded === 1, {label: 'workbench background refresh'});
    assert.ok(actor?.kind === 'page' && actor.id === id);
    assert.equal(updates.mock.callCount(), 2);
    assert.equal(list.mock.callCount(), 1);
    app.surfaces.cancel();
    const refreshed = actor.workbench!.snapshot!;
    const read = refreshed.tools.find(t => t.name === 'Read');
    assert.ok(read?.description && read.visibleActors?.includes(ownerId));
    assert.deepEqual(refreshed.tools.find(t => t.name === 'Reload')?.visibleActors, ['logox']);
    const skill = refreshed.skills.find(s => s.assetId === 'skill:project:lighting');
    assert.equal(skill?.description, 'Test lighting');
    assert.deepEqual([skill?.learnedBy, skill?.learnedAt], ['kalon', '2026-12-17']);
    assert.deepEqual(skill?.visibleActors, [ownerId]);
    assert.ok(skill?.revision && refreshed.telemetry!.assets.skills[skill.assetId]?.byActorRevision?.[ownerId]?.[skill.revision] === 1);
    const growth = actor.tabs.find(tab => tab.id === 'growth')!.lines.join('\n');
    assert.match(growth, /137 in · 12 out/);
    assert.match(growth, /Tokens: 149 ↑29/);
    assert.match(growth, /Cache hit: 19.7% ↓30.3pp/);
    assert.match(growth, /Single-call streaks: 0 ↓1/);
    for (const name of ['Read', 'design/render', 'lighting']) assert.ok(growth.includes(name + ' ×1'), growth);
    assert.doesNotMatch(growth, /tool:|program:|skill:|unknown/i);
    const team = await open('/workbench team');
    const summary = team.workbench!.snapshot!.telemetry!;
    assert.equal(summary.window.label, '7d');
    assert.equal(summary.assets.programs['program:design/render']?.verification.currentRevision, programDigest('return "private source"'));
    assert.ok(summary.assets.skills['skill:project:lighting']?.visibleActors.includes(ownerId));
    const assets = team.tabs.find(tab => tab.id === 'assets')!.lines.join('\n');
    assert.match(assets, /Read · 0 direct · 1 in Script/);
    assert.match(assets, /design\/render · ! changed since check/);
    assert.match(assets, /1 returned · 0 threw · 0 blocked/);
    assert.match(assets, /Activations: 1/);
    assert.match(assets, /SHA-256: [a-f0-9]{64}/);
    assert.match(assets, /This revision: 1/);
    assert.match(growth, /lighting ×1 · project/);
    const dashboard = team.tabs.find(tab => tab.id === 'telemetry')!.lines.join('\n');
    assert.match(dashboard, /137 in · 12 out/);
    assert.match(dashboard, /0 direct · 1 in Script/);
    assert.deepEqual(team.workbench!.snapshot!.reports, []);
  } finally {await app.close();}
});

test('exact live workbench queries leave the current turn, ledger and command surface alone', async t => {
  const {cwd} = await project(t);
  let begin!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => {begin = resolve;}), resume = new Promise<void>(resolve => {finish = resolve;});
  let calls = 0;
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 24000}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json'),
    provider: {async respond() {
      calls++;
      begin();
      await resume;
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }}});
  const turn = app.ensemble.dispatch('logox', 'Wait for me.').done;
  try {
    await Promise.race([started, turn.then(() => {throw new Error('Turn finished early');})]);
    const before = app.store.getSnapshot().messages;
    const team = await app.activeSession().query('workbench team');
    assert.equal(team.title, 'Workbench · Team');
    assert.equal(team.workbench!.snapshot!.actors[0]!.state, 'Running');
    assert.match(team.tabs[2]!.lines.join(' '), /Indexing 1 session in the background…/);
    assert.match(team.tabs[3]!.lines.join(' '), /No runs recorded/);
    assert.equal(app.surfaces.getSnapshot(), null);
    const updates = t.mock.method(app.surfaces, 'updateWorkbench');
    await app.submit('/workbench team', 'techne');
    // Let the live page consume its own refresh before testing the detached query.
    await waitFor(() => updates.mock.callCount(), n => n === 2, {label: 'team workbench refresh'});
    const surface = app.surfaces.getSnapshot();
    assert.ok(surface?.kind === 'page' && surface.workbench?.actorId === null);
    const actor = await app.activeSession().query('workbench me', 'techne');
    assert.match(actor.tabs[3]!.lines.join(' '), /No highlights yet/);
    assert.equal(app.surfaces.getSnapshot(), surface);
    assert.equal(app.store.getSnapshot().messages, before);
    assert.equal(calls, 1);
    assert.equal(sessionQuery('/workbench team start'), undefined);
    assert.equal(sessionQuery('/workbench archive'), undefined);
    assert.equal(sessionQuery('/workbench team'), 'workbench team');
    assert.equal(sessionQuery('/workbench me'), 'workbench me');
    assert.equal(sessionQuery('/workbench me extra'), undefined);
  } finally {finish(); await turn; await app.close();}
});

test('a program edit can be undone through the session and never reverts a later external edit', async t => {
  const {cwd, dir} = await project(t);
  const path = join(dir, 'design', 'render.js');
  const config = await loadConfig(cwd, {tools: {script: true}, permissions: {mode: 'creative'}, provider: {model: 'fixture', context_window: 24000}}, {}, cwd, cwd);
  let turn = 0;
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: cwd, boundary: cwd}, authPath: join(cwd, 'auth.json'),
    provider: {async respond() {
      if (++turn % 2 === 1) return {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'edit-' + turn, name: 'Script',
        arguments: JSON.stringify({description: 'Update program', code: 'const file_path = ".logox/programs/design/render.js"; await tools.Read({file_path}); return tools.Write({file_path,content:"return 42"})'})}]}};
      return {stop: 'complete', message: {role: 'assistant', text: 'Done.'}};
    }}});
  try {
    for (const external of [false, true]) {
      await app.ensemble.dispatch('logox', 'Edit the program.').done;
      assert.equal(await readFile(path, 'utf8'), 'return 42');
      if (external) await writeFile(path, 'return 77');
      if (external) await assert.rejects(app.submit('/undo'), /later modifications/);
      else await app.submit('/undo');
      assert.equal(await readFile(path, 'utf8'), external ? 'return 77' : 'return "private source"');
      app.surfaces.cancel();
    }
  } finally {await app.close();}
});

test('the rewind exception is limited to named programs of the current project and session', async t => {
  const {cwd} = await project(t);
  const snapshots = new Snapshots(join(cwd, 'snapshots'), cwd);
  const unscoped = join(cwd, 'no-session.txt');
  await snapshots.apply(unscoped, null, Buffer.from('unscoped'), 'same-id', new AbortController().signal);
  assert.deepEqual(await snapshots.undo(['same-id'], 'a'), []);
  assert.equal(await readFile(unscoped, 'utf8'), 'unscoped');
  for (const file of ['.logox/config.toml', '.logox/programs/oops.json', '.logox/programs/Bad.js', 'other/.logox/programs/file.js']) {
    const path = join(cwd, file);
    await snapshots.apply(path, null, Buffer.from('new'), file, new AbortController().signal, 'logox', 'a');
    assert.deepEqual(await snapshots.undo([file], 'b'), []);
    await assert.rejects(snapshots.undo([file], 'a'), /Invalid rewind path/);
    assert.equal(await readFile(path, 'utf8'), 'new');
  }
});

test('simultaneous program reports share project writes without dropping results or retaining failed queues', async t => {
  const {cwd} = await project(t);
  const reporters = Array.from({length: 8}, () => new ProgramHistory(cwd));
  const run = {name: 'design/render', revision: programDigest('return 42'), outcome: 'returned' as const};
  const emit = (i: number) => reporters[i % 8]!.record('techne', 'session-' + i, true, [run, run]);
  await Promise.all(Array.from({length: 150}, (_, i) => emit(i)));
  const [item] = await reporters[0]!.list();
  assert.deepEqual([item?.returned, item?.workers, item?.acrossSessions], [150, 150, true]);
  const path = join(cwd, 'state', 'program-usage.json');
  await writeFile(path, 'malformed');
  await assert.rejects(emit(0));
  assert.equal(await readFile(path, 'utf8'), 'malformed');
  await writeFile(path, '[]');
  await emit(1);
  assert.equal((await reporters[0]!.list())[0]?.returned, 1);
});

test('first memory search sees empty roots without creating them or hiding other path errors', async t => {
  const {cwd} = await project(t), home = join(cwd, 'home');
  await mkdir(home);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home});
  const search = (path: string, name = 'Grep') => tools.execute({id: 'search', name, arguments: JSON.stringify(name === 'Grep'
    ? {pattern: 'architect', path, glob: '*.md', output_mode: 'content', type: '', '-n': true, head_limit: 10}
    : {path, pattern: '*.md'})}, {sessionId: 's', ownerId: 'logox', activityId: 'a', history: [], signal: new AbortController().signal,
      report() {}, say() {}, async record() {}, async ask() {throw Error('Unexpected question');}, async permission() {return false;}});
  for (const base of [cwd, home]) {
    const path = join(base, '.logox', 'memory');
    const empty = await search(path);
    assert.equal(empty.isError, false, empty.text);
    assert.deepEqual(empty.scriptData, {rows: [], limited: false});
    assert.deepEqual((await search(path, 'Glob')).scriptData, {paths: [], limited: false});
    await assert.rejects(readFile(path), {code: 'ENOENT'});
    assert.equal((await search(join(path, 'missing.md'))).isError, true);
    assert.equal((await search(path + '-other')).isError, true);
    await mkdir(path, {recursive: true});
    await writeFile(join(path, 'role.md'), 'architect');
    assert.match((await search(path)).text, /architect/);
  }
});
