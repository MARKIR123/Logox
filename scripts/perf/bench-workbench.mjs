// Offline. Build first. Measure atomic usage bursts, independent writers and a full workbench.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {ProgramHistory, programDigest} from '../../dist/src/store/program-usage.js';
import {readTelemetrySummary, refreshTelemetrySummary} from '../../dist/src/store/telemetry-cache.js';
import {createIsolatedEnv, summarize} from './utils.mjs';

const run = {name: 'design/measure', revision: programDigest('return 42'), outcome: 'returned'};
async function burst(dir, size) {
  const windows = Array.from({length: 8}, () => new ProgramHistory(dir));
  const start = performance.now();
  await Promise.all(Array.from({length: size}, (_, i) =>
    windows[i % windows.length].record('techne', 'session-' + i, true, [run])));
  return Math.round(performance.now() - start);
}

if (process.argv[2] === '--child') {
  await burst(process.argv[3], 64);
} else {
  const iso = await createIsolatedEnv('logox-workbench-', '', {seedProfiles: false});
  try {
    const dir = join(iso.home, 'bench-data');
    const history = new ProgramHistory(dir);
    const telemetry = {dataDir: dir, home: iso.home, sessionId: 'bench'};
    const session = join(dir, 'state', 'sessions', telemetry.sessionId);
    await mkdir(session, {recursive: true});
    const record = JSON.stringify({version: 1, sessionId: telemetry.sessionId, ownerId: 'logox', time: 1, role: 'user', text: 'fixture'}) + '\n';
    const opens = [];
    for (const rows of [1, 20000]) {
      await writeFile(join(session, 'director.jsonl'), record.repeat(rows));
      const view = await refreshTelemetrySummary(telemetry);
      assert.equal(view.coverage.sessionsIncluded, 1);
      const samples = [];
      for (let batch = 0; batch < 7; batch++) {
        const start = performance.now();
        for (let n = 0; n < 500; n++) assert.equal(readTelemetrySummary(telemetry), view);
        samples.push((performance.now() - start) * 2);
      }
      opens.push(samples.sort((a, b) => a - b)[3]);
      await refreshTelemetrySummary(telemetry);
    }
    console.log(JSON.stringify({telemetryRows: [1, 20000], medianOpenUs: opens}));
    assert.ok(opens[1] <= opens[0] * 4 + 5, 'Telemetry open time grew with history');
    let count = 0;
    for (const size of [1, 8, 32, 64]) {
      const ms = await burst(dir, size);
      count += size;
      assert.equal((await history.list())[0].returned, count);
      console.log(JSON.stringify({windows: 8, size, ms, count}));
    }
    const children = await Promise.allSettled(Array.from({length: 4}, () =>
      promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--child', dir], {windowsHide: true})));
    for (const child of children) if (child.status === 'rejected') throw child.reason;
    const saved = (await history.list())[0];
    assert.equal(saved.returned, count + 4 * 64);
    assert.equal(saved.workers, saved.returned);
    console.log(JSON.stringify({processes: 4, additional: 256, total: saved.returned}));

    const {loadConfig} = await import('../../dist/src/config/config.js');
    const {createApplication} = await import('../../dist/src/application.js');
    const {ToolRegistry} = await import('../../dist/src/tools/registry.js');
    const cwd = iso.project, home = iso.home;
    const programs = join(cwd, '.logox', 'programs');
    await mkdir(programs, {recursive: true});
    for (let i = 0; i < 128; i += 8) {
      await Promise.all(Array.from({length: 8}, (_, n) => writeFile(join(programs, 'p' + (i + n) + '.js'), 'return 42')));
    }
    const registry = new ToolRegistry(cwd, home, undefined, true);
    const pool = registry.resolveForActor('logox');
    const first = performance.now();
    const index = await registry.projectPrograms('logox', pool);
    const coldMs = performance.now() - first;
    assert.match(index, /partial/);
    const start = performance.now();
    for (let i = 0; i < 10000; i++) await registry.projectPrograms('logox', pool);
    console.log(JSON.stringify({programs: 128, indexChars: index.length, coldMs, cachedMeanUs: (performance.now() - start) / 10}));
    const config = await loadConfig(cwd, {tools: {script: true}, provider: {model: 'fixture', context_window: 8192}}, {}, cwd, home);
    const app = await createApplication({cwd, config, resourceOptions: {home, boundary: cwd}, env: {}, authPath: join(home, 'auth.json')});
    try {
      for (let i = 0; i < 2; i++) {
        await app.tools.programs.record('techne', 's', true, Array.from({length: 128}, (_, n) =>
          ({...run, name: 'p' + n, revision: programDigest('v' + i)})));
      }
      async function measure(command) {
        const samples = [], delay = monitorEventLoopDelay({resolution: 1});
        delay.enable();
        for (let i = 0; i < 40; i++) {
          const start = performance.now();
          await app.submit(command, 'techne');
          samples.push(performance.now() - start);
          const page = app.surfaces.getSnapshot();
          assert.equal(page?.kind, 'page');
          assert.equal(page.workbench.snapshot.programs.length, 128);
          assert.equal(page.workbench.snapshot.actors.find(a => a.actorId === 'techne').runs.length, 256);
          if (command === '/workbench me') assert.ok(page.tabs[1].lines.length > 128 + 256 * 2);
          app.surfaces.cancel();
        }
        delay.disable();
        const opens = summarize(samples);
        console.log(JSON.stringify({command, messages: app.store.getSnapshot().messages.length, files: 128, versions: 256,
          opens, eventLoopP99ms: delay.percentile(99) / 1e6}));
        return opens.p50;
      }
      const commands = ['/workbench me', '/workbench'], baseline = [];
      for (const command of commands) baseline.push(await measure(command));
      app.store.batch(() => {
        for (let i = 0; i < 100000; i++) app.store.message(app.sessionId, 'techne', 'assistant', 'Synthetic history ' + i);
      });
      for (const [i, command] of commands.entries()) {
        const loaded = await measure(command);
        assert.ok(loaded <= baseline[i] * 2 + 2, command + ' median grew with transcript length');
      }
    } finally {await app.close();}
  } finally {await iso.cleanup();}
}
