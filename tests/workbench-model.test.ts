import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createTestApplication} from './runtime-fixture.js';
import {loadConfig} from '../src/config/config.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {workbenchSnapshot, takeWorkbenchRefresh} from '../src/commands/workbench-model.js';
import {workbenchActivity, capabilityLibrary} from '../src/commands/workbench-activity.js';
import {aggregateTelemetry, skillShards, workerShard} from '../src/runtime/telemetry.js';
import {usageSchema} from '../src/resources/skill-usage.js';

const ms = 86400000, now = Date.parse('2026-06-10'), today = now / ms;
const query = {sessionId: 'one', now, window: {label: '7d' as const}};

test('current public and personal libraries ignore historical lookalikes, preserving the real category and scoped activity', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-library-'));
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {await close?.(); await rm(cwd, {recursive: true, force: true});});
  const dir = join(cwd, '.logox', 'skills', 'public', 'craft');
  await mkdir(dir, {recursive: true});
  await mkdir(join(dir, 'design'));
  await writeFile(join(dir, 'design', 'SKILL.md'), '---\nname: design\nmetadata:\n  logox-origin: learned\n  logox-learned-by: kalon\n  logox-learned-at: "2026-06-01"\ndescription: Design\n---\nBody');
  await writeFile(join(dir, 'private.md'), '---\nactors: [kalon]\ndescription: Private\n---\nBody');
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 24000}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, env: {}, resourceOptions: {home: join(cwd, 'isolated-home'), boundary: cwd}, authPath: join(cwd, 'auth.json')});
  close = () => app.close();
  const revision = app.resources.snapshot().skills.find(s => s.name === 'design')!.revision!;
  const row = {name: 'design', sessionId: 'one', actorId: 'techne', time: now, revisions: [revision]};
  const project = skillShards('project', usageSchema.parse({version: 1, activations: {
    a: {...row, activityId: 'a', revisions: [revision, 'unknown']},
    b: {...row, activityId: 'b', revisions: ['b'.repeat(64)]},
    c: {...row, activityId: 'c', actorId: 'kalon', time: now - 8 * ms},
    d: {...row, activityId: 'd', actorId: undefined},
    e: {...row, activityId: 'e', time: now - 10 * ms},
    f: {...row, activityId: 'f', time: now - 98 * ms},
  }})).get('one')!;
  const user = skillShards('user', usageSchema.parse({version: 1, activations: {
    a: {...row, source: 'user', activityId: 'other'}, b: {...row, activityId: 'legacy'},
  }})).get('one')!;
  const tool = {event: 'tool', principal: 'techne', time: now, call: {name: 'Read', id: 'one', arguments: '{}'}};
  const tools = workerShard([tool, {...tool, disposition: 'timeout'}, {...tool, disposition: 'denied'},
    {...tool, event: 'script-child', principal: 'kalon', isError: true, time: now - 97 * ms}]);
  const summary = aggregateTelemetry([{sessionId: 'one', sources: [project, user, tools]}], query);
  const initial = await workbenchSnapshot({...app, cwd, homeDir: cwd, session: app.sessionId, toolRegistry: new ToolRegistry(cwd, cwd),
    memoryIndex: () => [], async telemetry(_window, _skills, refresh) {
      refresh?.(Promise.resolve(summary));
      return aggregateTelemetry([], query, [], 1);
    }});
  assert.equal(workbenchActivity(initial, 'techne', 'skill').status, 'loading');
  const team = takeWorkbenchRefresh(initial)!.project(summary);
  assert.ok(team.categories?.some(c => c.category === 'craft' && c.description));
  assert.equal(team.skills.find(s => s.scope === 'user')?.current, false);
  assert.deepEqual(capabilityLibrary(team, null, 'skill').map(s => s.assetId), ['skill:project:design']);
  assert.deepEqual(capabilityLibrary(team, 'kalon', 'skill').map(s => s.name).sort(), ['design', 'private']);
  assert.ok(!capabilityLibrary(team, null, 'tool').some(s => s.name === 'Reload'));
  const mine = workbenchActivity(team, 'techne', 'skill');
  assert.equal(mine.status, 'partial');
  assert.deepEqual(mine.daily, [{day: today - 10, count: 1}, {day: today, count: 2}]);
  assert.deepEqual([mine.used, mine.calls, mine.learned.length], [1, 2, 0]);
  assert.deepEqual(mine.crossed, [{assetId: 'skill:project:design', name: 'design', from: 'kalon', to: 'techne',
    count: 1, learnedDay: today - 9, readDay: today}]);
  assert.equal(workbenchActivity(team, null, 'skill').calls, 3);
  const kalon = workbenchActivity(team, 'kalon', 'skill', today - 8);
  assert.deepEqual([kalon.total, kalon.shared, kalon.calls, kalon.learned[0]?.category], [2, 1, 1, 'craft']);
  assert.deepEqual(kalon.crossed, mine.crossed);
  const read = workbenchActivity(team, 'techne', 'tool');
  assert.deepEqual([read.calls, read.errors, read.status], [3, 1, 'ready']);
  assert.equal(workbenchActivity(team, null, 'tool', today - 97).errors, 1);
  assert.deepEqual(summary.capabilityDays?.filter(r => r.assetId === 'skill:user:design').map(r => r.count), [1]);
});
