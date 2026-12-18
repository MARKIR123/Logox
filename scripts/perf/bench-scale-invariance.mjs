import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {summarize} from './utils.mjs';

const script = fileURLToPath(import.meta.url);
const scales = [500, 5000, 20000];
const limits = {stream: 5, tool: 15, hover: 5, wheel: 3, resize: 15, theme: 15,
  'actor-think': 3, 'actor-draft': 5, 'actor-phase': 5, 'director-tool-concurrent': 10};
const metric = (size, name) => 'scale:' + size + '-' + name;

export function scaleInvarianceFailures(metrics) {
  const failures = [];
  for (const n of scales) {
    for (const name of ['cold', ...Object.keys(limits), 'heap', 'blocks']) {
      const sample = metrics[metric(n, name)];
      if (!Number.isFinite(sample?.p95) || !Number.isFinite(sample.max) || !sample.count)
        failures.push(metric(n, name) + ' missing or invalid');
    }
    const blocks = metrics[metric(n, 'blocks')]?.max;
    if (blocks > 400) failures.push(metric(n, 'blocks') + ' = ' + blocks + ', expected <= 400');
  }
  // Opening a new document indexes all descriptors once. Only hot operations
  // have a scale ratio. A 1ms floor keeps sub-millisecond jitter out of it.
  for (const [name, limit] of Object.entries(limits)) {
    const p95 = metrics[metric(20000, name)]?.p95;
    const ratio = p95 / Math.max(1, metrics[metric(500, name)]?.p95);
    if (p95 >= limit) failures.push(name + ' p95=' + p95 + 'ms, expected < ' + limit + 'ms');
    if (ratio > 4) failures.push(name + ' 20k/500 ratio=' + ratio.toFixed(2) + ', expected <= 4');
  }
  return failures;
}

// Isolate the module caches and collect retained heap at each scale.
export function runScaleInvarianceBench() {
  const metrics = {};
  for (const n of scales) {
    const result = execFileSync(process.execPath, ['--expose-gc', script, String(n)], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']});
    Object.assign(metrics, JSON.parse(result));
  }
  return {metrics, details: {scales, pairs: 50, viewport: 28, cadenceMs: 50, draftingMs: 250, ratioLimit: 4}};
}

async function measure(n) {
  const {RuntimeStore, STREAM_COALESCE_MS} = await import('../../dist/src/runtime/store.js');
  const {messageFrame} = await import('../../dist/src/runtime/message-frame.js');
  const {TeamStream} = await import('../../dist/src/runtime/team-events.js');
  const {Steps} = await import('../../dist/src/runtime/steps.js');
  const {cast} = await import('../../dist/src/actors/ensemble.js');
  const {stageFacts} = await import('../../dist/src/tui/theater/facts.js');
  const {actorStyleResolver} = await import('../../dist/src/tui/appearance/actor-style.js');
  const {buildStageDocument} = await import('../../dist/src/tui/timeline/stage.js');
  const {viewport} = await import('../../dist/src/tui/timeline/viewport.js');
  const {stickyIndex} = await import('../../dist/src/tui/timeline/timeline-overlay.js');
  const {activeTheme, applyTheme, palette, setActiveTheme} = await import('../../dist/src/config/theme-palette.js');
  const {applyThemePreset} = await import('../../dist/src/config/theme-presets.js');
  const sessionId = 'scale-' + n, owner = 'logox', height = 28;
  const store = new RuntimeStore();
  assert.equal(STREAM_COALESCE_MS, 50);
  const call = (name, id, args, state = 'completed') => ({title: name, state, elapsedMs: 1,
    call: {id, name, arguments: JSON.stringify(args)}});
  const step = call('Read', 'live', {file_path: 'active.ts'}, 'running');
  let tool, stream, fold, pairs = 0;
  store.batch(() => {
    for (let i = 0; i < n; i++) {
      const slot = i % 10, activityId = 'r' + Math.floor(i / 10);
      const time = 1800000000000 + i * 100;
      const meta = {time, activityId};
      if (!slot) {
        const active = i === n - 10;
        store.activities.create({sessionId, ownerId: owner, activityId, kind: 'director', inputKind: 'human', stage: 'Review', detail: '',
          title: 'Review files', status: active ? 'running' : 'completed', startedAt: time, ...(!active && {finishedAt: time + 950})});
        store.message(sessionId, owner, 'user', 'Review module ' + activityId, {...meta, inputKind: 'human'});
      } else if (i === n - 1) stream = store.message(sessionId, owner, 'assistant', 'Streaming', meta);
      else if (i === n - 2) tool = store.message(sessionId, owner, 'notice', 'Read', {...meta, kind: 'tool', step});
      else if (i < 250 && slot <= 4) {
        const ask = slot % 2 === 1;
        if (ask) pairs++;
        const args = {type: ask ? 'ask' : 'reply', to: ask ? 'techne' : owner, message: (ask ? 'Review ' : 'Checked ') + pairs};
        store.message(sessionId, ask ? owner : 'techne', 'notice', 'Sent', {...meta, kind: 'tool', step: call('SendMessage', 'pair' + i, args)});
      } else if (slot === 6) {
        const id = store.message(sessionId, owner, 'notice', 'Script\nReview complete', {...meta, kind: 'tool', step: call('Script', 's' + i, {description: 'Inspect files', code: 'return 1'})});
        fold ??= id;
      } else store.message(sessionId, owner, 'assistant', 'Checked **module ' + activityId + '** and reviewed the exported functions.', meta);
    }
  });
  assert.equal(pairs, 50);
  assert.equal(messageFrame(store.getSnapshot()).length, n);
  const team = new TeamStream();
  const updateTeam = () => team.get({snapshot: store.getSnapshot(), sessionId});
  updateTeam();
  const metrics = {};
  let doc, width = 108;
  const draw = (hover = null) => buildStageDocument(store.getSnapshot(), sessionId, owner, width, {}, hover, {}, undefined, {}, doc);
  const tail = () => viewport(doc, height, null);
  global.gc();
  const baseline = process.memoryUsage().heapUsed;
  const open = performance.now();
  doc = draw();
  doc.materializeWindow(doc.length, 0, height + 80);
  metrics[metric(n, 'cold')] = summarize([performance.now() - open]);
  const first = doc.blocks[0];
  const samples = [];
  function bench(name, run) {
    const times = [];
    for (let i = 0; i < 70; i++) {
      const now = performance.now();
      run(i);
      if (i >= 10) times.push(performance.now() - now);
      assert.equal(doc.blocks[0], first);
      samples.push(doc.materializedCount);
    }
    metrics[metric(n, name)] = summarize(times);
  }
  // Flush one cadence's worth of chunks explicitly. Timer sleep is not CPU work.
  bench('stream', () => {
    store.appendMessage(stream, ' a');
    store.appendMessage(stream, 'b');
    store.flush();
    updateTeam();
    doc = draw();
    tail();
  });
  assert.equal(messageFrame(store.getSnapshot()).materialized, false);
  bench('tool', i => {
    store.updateMessage(tool, {step: {...step, elapsedMs: 10 + i}});
    updateTeam();
    doc = draw();
    tail();
  });
  const index = doc.blockFor(fold);
  assert.notEqual(index, undefined);
  const anchor = {messageId: fold, line: 0};
  viewport(doc, height, anchor);
  bench('hover', i => {
    doc = draw(i % 2 ? null : fold);
    viewport(doc, height, anchor);
  });
  bench('wheel', i => {
    const {start} = viewport(doc, height, {messageId: '__top__', line: 4 * i});
    stickyIndex(doc, start);
    doc.sliceRows(start, height);
  });
  bench('resize', i => {
    width = i % 2 ? 108 : 92;
    doc = draw();
    const {start} = tail();
    doc.sliceRows(start, height);
  });
  const previousPalette = {...palette};
  const previousTheme = activeTheme();
  try {
    bench('theme', i => {
      applyThemePreset(i % 2 ? 'logox-dark' : 'tokyo-night');
      doc = draw();
      const {start} = tail();
      doc.sliceRows(start, height);
    });
  } finally {
    applyTheme(previousPalette);
    setActiveTheme(previousTheme);
  }
  // Keep the existing history and run overlapping requests. Five 50 ms
  // publications per drafting update, with no timer sleeps in CPU samples.
  const identity = {sessionId, ownerId: 'techne', activityId: 'companion'};
  const director = 'r' + (n / 10 - 1);
  const steps = new Steps(store, identity);
  const thought = store.batch(() => {
    const task = {kind: 'actor', rootActivityId: director, parentActivityId: director, inputKind: 'director',
      title: 'Review exports', stage: 'Review', detail: ''};
    store.activities.create({...task, ...identity, status: 'running'});
    store.activities.create({...task, sessionId, activityId: 'reviewer', ownerId: 'kalon', status: 'completed'});
    store.message(sessionId, 'kalon', 'user', 'Check names', {activityId: 'reviewer', inputKind: 'director'});
    store.message(sessionId, 'techne', 'user', 'Check exports', {activityId: identity.activityId, inputKind: 'director'});
    store.message(sessionId, owner, 'notice', 'Sent', {activityId: director, kind: 'tool',
      step: call('SendMessage', 'active-ask', {type: 'ask', to: 'techne', message: 'Which exports changed?'})});
    store.message(sessionId, owner, 'user', '[Report from kalon · Names]\nNames checked.', {
      activityId: director, inputKind: 'collaboration', source: 'kalon', reportOf: 'reviewer'});
    return steps.thinking();
  });
  const styles = actorStyleResolver();
  const definitions = Object.entries(cast).map(([id, role]) => ({id, ...role}));
  const renderConcurrent = () => {
    const snapshot = store.getSnapshot();
    const roles = styles(definitions, snapshot.activities);
    stageFacts(snapshot, sessionId, updateTeam(), roles);
    doc = buildStageDocument(snapshot, sessionId, owner, width, {}, null, {}, roles, {}, doc);
    tail();
  };
  renderConcurrent();
  const settled = doc.blocks[0];
  assert.notEqual(doc.blockFor(identity.activityId), undefined);
  const concurrent = new Map();
  const tick = (name, i, update) => {
    const now = performance.now();
    update();
    renderConcurrent();
    const elapsed = performance.now() - now;
    if (!concurrent.has(name)) concurrent.set(name, []);
    if (i >= 10) concurrent.get(name).push(elapsed);
    assert.equal(doc.blocks[0], settled);
    samples.push(doc.materializedCount);
  };
  for (let i = 0; i < 70; i++) {
    for (let chunk = 0; chunk < 5; chunk++) tick('actor-think', i, () => {
      store.appendMessage(thought, ' checking');
      store.flush();
    });
    tick('actor-draft', i, () => steps.drafting(thought, {tool: 'Edit', target: 'active.ts', chars: 500 + i}));
    const projections = team.computed;
    tick('actor-phase', i, () => steps.phase(i % 2 ? 'model' : 'tool'));
    assert.equal(team.computed, projections, 'phase-only changes must reuse team events');
    tick('director-tool-concurrent', i, () => store.message(sessionId, owner, 'notice', 'Read', {
      activityId: director, kind: 'tool', step: call('Read', 'read-' + i, {file_path: 'module-' + i + '.ts'})}));
  }
  for (const [name, times] of concurrent) metrics[metric(n, name)] = summarize(times);
  assert.equal(messageFrame(store.getSnapshot()).materialized, false);
  for (let i = 0; i < doc.blocks.length; i += 37) {
    doc.materializeWindow(doc.bit.prefixSum(i), height, 0);
    samples.push(doc.materializedCount);
  }
  metrics[metric(n, 'blocks')] = summarize(samples, 'blocks');
  global.gc();
  metrics[metric(n, 'heap')] = summarize([(process.memoryUsage().heapUsed - baseline) / 1e6], 'MB');
  assert.ok(doc.materializedCount > 0);
  return metrics;
}

if (process.argv[1] === script) process.stdout.write(JSON.stringify(await measure(Number(process.argv[2]))));
