import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {summarize} from './utils.mjs';

const script = fileURLToPath(import.meta.url);
const identity = {sessionId: 'long', ownerId: 'logox'};

export function longSessionFailures(metrics) {
  const failures = [];
  function check(metric, field, threshold) {
    const value = metrics['long:' + metric]?.[field];
    if (!Number.isFinite(value) || value >= threshold) failures.push(metric + ' ' + field + '=' + value + ', expected < ' + threshold);
  }
  check('tool-step', 'p95', 15);
  check('script-step', 'p95', 15);
  check('hover', 'p95', 5);
  check('plan', 'p95', 25);
  check('team-plans', 'p95', 10);
  check('plan-heap', 'max', 10);
  check('stream', 'p95', 5);
  check('warm-prep', 'max', 30);
  check('rss', 'max', 50);
  return failures;
}

// Measure retained heap in a disposable process so GC and application globals stay local.
export function runLongSessionBench() {
  return JSON.parse(execFileSync(process.execPath, ['--expose-gc', script], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']}));
}

function timeline() {
  const messages = [], activities = [], folds = [];
  let scripts = 0;
  for (let round = 0; round <= 150; round++) {
    const active = round === 150;
    const activityId = 'work-' + round;
    const startedAt = 1_800_000_000_000 + round * 60000;
    activities.push({...identity, activityId, kind: 'director', title: 'Check files', stage: 'Inspecting',
      detail: '', version: 1, status: active ? 'running' : 'completed', startedAt, ...(!active && {finishedAt: startedAt + 50000})});
    for (let i = 0; i < (active ? 250 : 25); i++) {
      const id = 'm' + messages.length;
      const base = {...identity, activityId, id, time: startedAt + i * 100};
      const tool = (name, args, extra = {}, ownerId = 'logox') => {
        const call = {id, name, arguments: JSON.stringify(args)};
        messages.push({...base, ownerId, role: 'notice', kind: 'tool', text: name + '\nChecked ' + id,
          step: {title: name, call, callId: id, state: 'completed', elapsedMs: 50, ...extra}});
      };
      if (!i) messages.push({...base, role: 'user', inputKind: 'human', text: 'Review module ' + round});
      else if (round === 0 && i === 1) tool('Plan', {op: 'create', title: 'Review'}, {planOutline: 'Plan p1 "Review" [active] 0/20 accepted'});
      else if (round < 20 && i === 2) tool('Plan', {op: 'update', id: '1', note: id});
      else if (round < 50 && i === 3) tool('SendMessage', {type: 'ask', to: 'techne', message: 'Check ' + id});
      else if (round < 50 && i === 4) tool('SendMessage', {type: 'reply', to: 'logox', message: 'Checked ' + id}, {}, 'techne');
      else if ((!active && (i === 5 || (i === 15 && round !== 149))) || (active && i === 248)) {
        const children = Array.from({length: 10}, (_, j) => ({
          call: {name: j ? 'Read' : 'Shell', id: id + '-' + j, arguments: JSON.stringify(j ? {file_path: id + j + '.ts'} : {command: 'git status'})},
          wave: 0, state: 'completed', elapsedMs: 5, text: 'Line 1 of ' + id + j,
        }));
        tool('Script', {description: 'Inspect module ' + round, code: 'return files'}, {script: children});
        scripts++;
        if (!active) folds.push(id);
      } else if (i % 3 === 0 || (active && i === 249)) {
        messages.push({...base, role: 'assistant', text: 'Checked **module ' + id + '**. Next I will review the exported types and their callers.'});
      } else tool('Read', {file_path: 'src/module-' + id + '.ts'});
    }
  }
  assert.equal(messages.length, 4000);
  assert.equal(scripts, 300);
  return {snapshot: {revision: 1, messages, activities, interactions: [], pending: []}, folds};
}

async function render(metrics) {
  const {buildStageRows} = await import('../../dist/src/tui/timeline/stage.js');
  const {setLivePlans} = await import('../../dist/src/tui/timeline/live-plan.js');
  const {snapshot, folds} = timeline();
  let accepted = 0;
  const nodes = Array.from({length: 20}, (_, i) => ({id: String(i + 1), title: 'Review file ' + i, depth: 1,
    owner: 'logox', status: 'ready', blockedBy: [], acceptance: []}));
  setLivePlans({mine: () => ({id: 'p1', title: 'Review', status: 'active', nodes, progress: {accepted, total: 20}})});
  let frame = snapshot;
  const draw = (hover = null) => buildStageRows(frame, 'long', 'logox', 120, {}, hover);
  const replace = (offset, update) => {
    const messages = frame.messages.slice();
    messages[messages.length - offset] = update(messages.at(-offset));
    frame = {...frame, revision: frame.revision + 1, messages};
  };
  const measure = (name, count, prepare, verify, warm = 5) => {
    const times = [];
    for (let i = -warm; i < count; i++) {
      const hover = prepare(i);
      const start = performance.now();
      const rows = draw(hover);
      if (i >= 0) times.push(performance.now() - start);
      verify?.(rows, hover);
    }
    metrics['long:' + name] = summarize(times);
  };
  const initial = draw();
  const targets = new Set(initial.map(row => row.hover?.foldId));
  assert.ok(folds.every(id => targets.has(id)));
  const running = frame.messages.at(-2);
  // Replacing a Script with a Read changes the neighboring tool group.
  // Measure ordinary receipts separately from progress in a running Script.
  measure('tool-step', 40, i => {
    replace(2, () => ({...running, text: 'Read\nResult ' + i, step: {
      title: 'Read', state: 'completed', elapsedMs: 50,
      call: {id: 'read' + i, name: 'Read', arguments: JSON.stringify({file_path: 'src/file-' + i + '.ts'})},
    }}));
  }, rows => assert.ok(!rows.some(row => row.messageId === running.id)));
  measure('script-step', 40, i => {
    replace(2, () => ({...running, step: {...running.step, state: 'running', elapsedMs: 100 + i,
      script: running.step.script.map((child, j) => j === 9 ? {...child, state: 'running', elapsedMs: 100 + i} : child)}}));
  }, rows => assert.ok(rows.some(row => row.messageId === running.id && row.animation?.step === frame.messages.at(-2).step)));
  replace(2, () => running);
  draw();
  measure('hover', 60, i => folds[i + 5], (rows, id) => {
    assert.ok(rows.find(row => row.messageId === id)?.text.includes('▸'));
  });
  draw();
  global.gc();
  const before = process.memoryUsage().heapUsed;
  let retained;
  measure('plan', 20, i => {
    if (i === 4) {
      global.gc();
      retained = process.memoryUsage().heapUsed - before;
    }
    accepted++;
    nodes[i] = {...nodes[i], status: 'accepted'};
  }, rows => assert.ok(rows.some(row => row.messageId === 'm1' && row.text.includes(accepted === 20 ? 'all done' : accepted + ' of 20 done'))), 0);
  metrics['long:plan-heap'] = summarize([retained / 1e6], 'MB');
  measure('stream', 60, () => {
    replace(1, message => ({...message, text: message.text + ' next'}));
  }, rows => assert.ok(rows.some(row => row.sourceText === frame.messages.at(-1).text)));
  setLivePlans(undefined);
  return initial.length;
}

// Combine the runtime frame, real plan files and mounted cards. A settled
// interaction and an activity spanning two rounds must not disable tail reuse.
async function teamPlans(metrics, root) {
  const {RuntimeStore} = await import('../../dist/src/runtime/store.js');
  const {messageFrame} = await import('../../dist/src/runtime/message-frame.js');
  const {renderPlan} = await import('../../dist/src/runtime/plan-file.js');
  const {createPlans} = await import('../../dist/src/app/plans.js');
  const {buildStageDocument} = await import('../../dist/src/tui/timeline/stage.js');
  const {setLivePlans} = await import('../../dist/src/tui/timeline/live-plan.js');
  const sessionId = 'team-plans', store = new RuntimeStore();
  const dir = join(root, '.logox', 'plans');
  await mkdir(dir, {recursive: true});
  for (let n = 1; n <= 32; n++) {
    const plan = {id: 'p' + n, sessionId, title: 'Plan ' + n, status: 'closed', createdAt: n, updatedAt: n,
      nodes: [{id: '1', title: 'Inspect', owner: 'techne', after: [], links: [{activityId: 'task' + n}],
        acceptance: [], accepted: {by: 'logox', at: n}}]};
    await writeFile(join(dir, plan.id + '.md'), renderPlan(plan));
  }
  const streams = store.batch(() => {
    for (let n = 1; n <= 128; n++) {
      const activityId = 'task' + n;
      store.activities.create({sessionId, activityId, ownerId: 'logox', kind: 'director', title: 'Inspect',
        stage: '', detail: '', status: 'completed'});
      store.message(sessionId, 'logox', 'user', 'Review ' + n, {activityId, inputKind: 'human'});
      if (n <= 32) store.message(sessionId, 'logox', 'notice', 'Plan', {activityId, kind: 'tool', step: {
        title: 'Plan', state: 'completed', elapsedMs: 1, planOutline: 'Plan p' + n + ' "Inspect" [active] 0/1 accepted',
        call: {name: 'Plan', id: activityId, arguments: '{"op":"create","title":"Inspect"}'}}});
      for (let j = 0; j < 90; j++) store.message(sessionId, 'logox', 'assistant', 'Checked ' + j, {activityId});
    }
    const ticket = store.interactions.open({sessionId, ownerId: 'logox', activityId: 'task128',
      kind: 'permission', title: 'Allow?', tool: 'edit', arguments: {}, reason: 'Edit', mode: 'auto'});
    store.interactions.cancel(ticket.requestId);
    store.message(sessionId, 'logox', 'user', 'Review current work', {inputKind: 'human'});
    store.message(sessionId, 'logox', 'assistant', 'Previous report', {activityId: 'task128'});
    return ['techne', 'kalon', 'aletheia'].map(ownerId => {
      const activityId = 'live-' + ownerId;
      store.activities.create({sessionId, ownerId, activityId, kind: 'actor', inputKind: 'director',
        title: 'Review', stage: '', detail: '', status: 'running'});
      store.message(sessionId, ownerId, 'user', 'Check', {activityId, inputKind: 'director'});
      return store.message(sessionId, ownerId, 'assistant', 'Reading', {activityId});
    });
  });
  const board = createPlans({cwd: root, session: sessionId, store, notice: assert.fail});
  await board.load();
  assert.equal(board.plans().length, 32);
  setLivePlans(board);
  try {
    const draw = previous => buildStageDocument(store.getSnapshot(), sessionId, 'logox', 100, {}, null, {}, undefined, {}, previous);
    let doc = draw();
    const first = doc.blocks[0], times = [];
    for (let i = 0; i < 50; i++) {
      const start = performance.now();
      for (const id of streams) store.appendMessage(id, ' more');
      if (i % 4 === 0) store.message(sessionId, 'techne', 'notice', 'Read', {activityId: 'live-techne', kind: 'tool',
        step: {title: 'Read', state: 'completed', elapsedMs: 1, call: {id: 'read' + i, name: 'Read', arguments: '{}'}}});
      store.flush();
      board.signature();
      doc = draw(doc);
      doc.sliceRows(Math.max(0, doc.length - 30), 30);
      if (i >= 5) times.push(performance.now() - start);
      assert.equal(doc.blocks[0], first);
      assert.equal(messageFrame(store.getSnapshot()).materialized, false);
    }
    metrics['long:team-plans'] = summarize(times);
  } finally {setLivePlans(undefined);}
}

async function prep(metrics, root) {
  const {Journal} = await import('../../dist/src/store/journal.js');
  const {ContextManager} = await import('../../dist/src/context/manager.js');
  const {contextPolicySchema} = await import('../../dist/src/config/config.js');
  const {digest} = await import('../../dist/src/context/budget.js');
  const journal = new Journal(root);
  const entries = [], archives = [];
  const entry = (activityId, message) => ({version: 1, ...identity, activityId, role: message.role, text: message.text, message});
  for (let i = 0; i < 1000; i++) {
    const call = {id: 'c' + i, name: 'Read', arguments: JSON.stringify({file_path: i + '.ts'})};
    const result = {role: 'tool', text: 'File ' + i + '\n' + 'export const check = true;\n'.repeat(200), callId: call.id, name: 'Read', isError: false};
    const id = 'a' + i;
    entries.push(entry(id, {role: 'user', text: 'Inspect ' + i}), entry(id, {role: 'assistant', text: '', toolCalls: [call]}),
      entry(id, result), entry(id, {role: 'assistant', text: 'File checked.'}));
    archives.push({callIndex: i * 4 + 1, resultIndex: i * 4 + 2, hash: await journal.archive('long', 'logox', {call, result})});
  }
  const file = journal.path('long', 'logox');
  await mkdir(dirname(file), {recursive: true});
  await writeFile(file, entries.map(row => JSON.stringify(row)).join('\n') + '\n');
  const loaded = await journal.load('long', 'logox');
  // A saved overview covers the completed prefix. The 252 newest records still enter every request.
  await journal.saveContext({version: 1, ...identity, sourceLength: loaded.length, sourceHash: digest(loaded),
    folded: [], memo: {end: 3748, text: 'Reviewed the first 937 files.'}, archives});
  assert.equal((await journal.loadContext('long', 'logox', loaded))?.archives.length, 1000);
  const manager = new ContextManager({cwd: root, journal, policy: contextPolicySchema.parse({}), maxOutput: 4096,
    model: () => ({identity: 'offline', window: 1000000}), summarizer: () => {throw new Error('Unexpected summarization');}, report: () => {}});
  const prepare = () => manager.prepare({...identity, activityId: 'active'}, {system: 'Review files', tools: []}, new AbortController().signal);
  const warm = await prepare();
  assert.equal(warm.request.messages.filter(m => m.role === 'tool' && m.text.startsWith('Tool result archived:')).length, 63);
  global.gc();
  const rss = process.memoryUsage.rss();
  const times = [];
  let peak = rss;
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await journal.append(entry('active', {role: 'user', text: 'Continue ' + i}));
    const {request} = await prepare();
    times.push(performance.now() - start);
    peak = Math.max(peak, process.memoryUsage.rss());
    assert.ok(request.messages.some(message => message.text === 'Continue ' + i));
  }
  metrics['long:warm-prep'] = summarize(times);
  metrics['long:rss'] = summarize([(peak - rss) / 1e6], 'MB');
}

if (process.argv[1] === script) {
  const root = await mkdtemp(join(tmpdir(), 'logox-perf-long-'));
  try {
    const metrics = {};
    const rows = await render(metrics);
    await teamPlans(metrics, root);
    await prep(metrics, root);
    process.stdout.write(JSON.stringify({metrics, details: {rows, messages: 4000, scripts: 300, pairs: 50, archives: 1000, tail: 250}}));
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}
