// Reproducible offline streaming benchmark: large session + 1..4 concurrent streams at ~150 tok/s,
// with and without the pixel theater (halfblock and Sixel), measuring consumed throughput and event-loop delay.
// Usage after build:
//   node scripts/bench-stream.mjs
//   node scripts/bench-stream.mjs --session-dir <path-to-session-dir>
//   node scripts/bench-stream.mjs --quick
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {PassThrough, Writable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {monitorEventLoopDelay, performance} from 'node:perf_hooks';
import {createElement, Profiler} from 'react';
import {renderTerminal} from '../dist/src/tui/terminal/terminal.js';
import {App} from '../dist/src/tui/app.js';
import {RuntimeStore} from '../dist/src/runtime/store.js';
import {applyUiSettings, defaultUiSettings} from '../dist/src/config/ui-settings.js';
import {imageGraphics} from '../dist/src/tui/terminal/image-graphics.js';
import {buildStageRows} from '../dist/src/tui/timeline/stage.js';
import {TeamStream} from '../dist/src/runtime/team-events.js';
import {projectDelegations} from '../dist/src/runtime/delegations.js';
import {stageFacts} from '../dist/src/tui/theater/facts.js';
import {cast} from '../dist/src/actors/ensemble.js';

delete process.env.NO_COLOR;
process.env.FORCE_COLOR = process.env.LOGOX_BENCH_COLOR ?? '3';

const args = process.argv.slice(2);
const flagValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const sessionDir = flagValue('--session-dir');
const quick = args.includes('--quick');
const targetTps = Number(flagValue('--tps') ?? 150);
const tokensPerStream = Number(flagValue('--tokens') ?? (quick ? 200 : 300));
const columns = Number(flagValue('--cols') ?? 160);
const rows = Number(flagValue('--rows') ?? 48);

class Input extends PassThrough {
  isTTY = true;
  setRawMode() {return this;}
  ref() {return this;}
  unref() {return this;}
}
class Output extends Writable {
  isTTY = true;
  bytes = 0;
  writes = 0;
  _write(chunk, _encoding, done) {this.bytes += chunk.length; this.writes++; done();}
}

const stats = (values) => {
  if (!values.length) return {count: 0, p50: 0, p95: 0, p99: 0, max: 0, sum: 0};
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (fraction) => +(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0).toFixed(2);
  const sum = +values.reduce((a, b) => a + b, 0).toFixed(2);
  return {count: values.length, p50: pick(0.5), p95: pick(0.95), p99: pick(0.99), max: pick(1), sum};
};

/** Loads a large synthetic session modeled after real multi-actor production ledgers (~1,600 messages, 4 actors). */
function populateSyntheticSession(store, sessionId) {
  const actors = ['logox', 'techne', 'kalon', 'aletheia'];
  const baseTime = Date.now() - 3_600_000;
  let clock = baseTime;

  for (let round = 0; round < 6; round++) {
    const dirAct = `dir-r${round}`;
    store.activities.create({
      sessionId, activityId: dirAct, ownerId: 'logox', kind: 'director',
      title: `Round ${round + 1}: implement and verify subsystem changes`, status: 'completed',
      stage: 'Completed', detail: `Completed round ${round + 1}`, inputKind: 'human',
    });
    store.message(sessionId, 'logox', 'user',
      `Please inspect the architecture for phase ${round + 1} and coordinate Techne, Kalon, and Aletheia to implement and verify everything.`,
      {activityId: dirAct, inputKind: 'human', time: clock += 1000});

    // Director thinking + tool calls + assistant prose
    for (let turn = 0; turn < 5; turn++) {
      store.message(sessionId, 'logox', 'assistant',
        `Thinking about step ${round}.${turn}: analyzing store updates, layout caching, and event-loop pacing. `.repeat(12),
        {activityId: dirAct, kind: 'thinking', time: clock += 500, step: {title: 'Thinking', state: 'completed', elapsedMs: 1400, groupId: `g-${dirAct}-${turn}`}});
      for (let t = 0; t < 4; t++) {
        const toolName = t % 2 === 0 ? 'Read' : 'Grep';
        const call = {id: `call-${dirAct}-${turn}-${t}`, name: toolName, arguments: JSON.stringify(toolName === 'Read' ? {file_path: `src/tui/module-${t}.ts`} : {pattern: 'buildStageRows', path: 'src/tui'})};
        store.message(sessionId, 'logox', 'notice', `${toolName}\n` + `line ${t} content with code and details\n`.repeat(20), {
          activityId: dirAct, kind: 'tool', time: clock += 200,
          step: {title: toolName, state: 'completed', elapsedMs: 120, callId: call.id, call},
        });
      }
      store.message(sessionId, 'logox', 'assistant',
        `⏵ Reviewing round ${round + 1} step ${turn + 1}\n## Summary ${round + 1}.${turn + 1}\n\n` +
        `- Checked \`src/tui/app.tsx\` and \`src/runtime/store.ts\`\n` +
        `- 中文分析段落：检查流式输出时的事件循环阻塞与渲染开销，确保长会话下吞吐量稳定。\n`.repeat(5) +
        '```ts\nexport function check(n: number) { return n * 2; }\n```\n',
        {activityId: dirAct, time: clock += 400});
    }

    // Companion activities in this round
    for (const companion of actors.slice(1)) {
      const actId = `${companion}-r${round}`;
      store.activities.create({
        sessionId, activityId: actId, ownerId: companion, kind: 'actor',
        title: `${companion} work for round ${round + 1}`, taskTitle: `${companion} task ${round + 1}`,
        status: 'completed', stage: 'Completed', detail: `${companion} finished round ${round + 1}`,
        parentActivityId: dirAct, rootActivityId: dirAct, batchId: `batch-${round}`, inputKind: 'director',
        summary: {title: `${companion} completed round ${round + 1}`, report: `Completed all checks for ${companion} in round ${round + 1}.`, source: 'model'},
      });
      store.message(sessionId, companion, 'user', `Goal: implement ${companion} tasks for round ${round + 1}`, {
        activityId: actId, inputKind: 'director', source: 'logox', time: clock += 100,
      });
      const turns = companion === 'kalon' ? 28 : 12;
      for (let turn = 0; turn < turns; turn++) {
        store.message(sessionId, companion, 'assistant',
          `Detailed reasoning for ${companion} turn ${turn}: evaluating edge cases and verifying tests. `.repeat(15),
          {activityId: actId, kind: 'thinking', time: clock += 200, step: {title: 'Thinking', state: 'completed', elapsedMs: 2100, groupId: `g-${actId}-${turn}`}});
        for (let t = 0; t < 3; t++) {
          const isEdit = t === 2;
          const toolName = isEdit ? 'Edit' : t === 0 ? 'Read' : 'Shell';
          const call = {
            id: `call-${actId}-${turn}-${t}`,
            name: toolName,
            arguments: JSON.stringify(
              isEdit ? {file_path: `src/feature-${companion}.ts`, old_string: `const v = ${turn};`, new_string: `const v = ${turn + 1};`}
                : toolName === 'Read' ? {file_path: `src/feature-${companion}.ts`}
                : {command: 'npm run check'},
            ),
          };
          store.message(sessionId, companion, 'notice', `${toolName}\n` + `output line ${turn}-${t}\n`.repeat(15), {
            activityId: actId, kind: 'tool', time: clock += 150,
            step: {title: toolName, state: 'completed', elapsedMs: 300, callId: call.id, call},
          });
        }
        if (turn % 4 === 0) {
          store.message(sessionId, companion, 'assistant',
            `⏵ ${companion} progress ${turn}\nProgress update for round ${round + 1}, turn ${turn}. ` + '详细进展说明与检查结果。'.repeat(6),
            {activityId: actId, time: clock += 200});
        }
      }
    }
  }
}

/** Loads a real LOGOX session directory read-only into a fresh RuntimeStore. */
function populateFromSessionDir(store, sessionId, dir) {
  const tasksPath = join(dir, 'tasks.json');
  const tasks = existsSync(tasksPath) ? JSON.parse(readFileSync(tasksPath, 'utf8')) : [];
  const taskMap = new Map(tasks.map(t => [t.activityId, t]));
  const files = [
    ['logox', join(dir, 'director.jsonl')],
    ['aletheia', join(dir, 'subagents', 'aletheia.jsonl')],
    ['kalon', join(dir, 'subagents', 'kalon.jsonl')],
    ['techne', join(dir, 'subagents', 'techne.jsonl')],
  ];
  const entries = [];
  for (const [owner, path] of files) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (e.role === 'context') continue;
      entries.push({...e, ownerId: e.ownerId || owner});
    }
  }
  entries.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
  for (const entry of entries) {
    const activityId = entry.activityId;
    if (activityId && !store.activities.get(sessionId, activityId)) {
      const cp = taskMap.get(activityId);
      store.activities.create({
        sessionId, activityId, ownerId: entry.ownerId,
        kind: entry.ownerId === 'logox' ? 'director' : 'actor',
        title: cp?.taskTitle ?? (entry.text?.slice(0, 80) || entry.ownerId),
        status: cp?.status === 'running' ? 'completed' : (cp?.status ?? 'completed'),
        stage: 'Completed', detail: cp?.taskTitle ?? 'Restored',
        ...(cp?.taskTitle ? {taskTitle: cp.taskTitle} : {}),
        ...(cp?.parentActivityId ? {parentActivityId: cp.parentActivityId} : {}),
        ...(cp?.rootActivityId ? {rootActivityId: cp.rootActivityId} : {}),
        ...(cp?.batchId ? {batchId: cp.batchId} : {}),
      });
    }
    const origin = {...(activityId ? {activityId} : {}), ...(entry.source ? {source: entry.source} : {}), time: entry.time ?? 0};
    if (entry.message?.role === 'assistant' && entry.message.reasoning) {
      store.message(sessionId, entry.ownerId, 'assistant', entry.message.reasoning, {...origin, kind: 'thinking', ...(entry.step ? {step: {...entry.step, state: 'completed'}} : {})});
    }
    if (entry.text) {
      store.message(sessionId, entry.ownerId, entry.role === 'tool' ? 'notice' : entry.role,
        entry.message?.role === 'tool' ? entry.message.name + '\n' + entry.text : entry.text,
        {...origin, ...(entry.role === 'tool' ? {kind: 'tool', ...(entry.step ? {step: {...entry.step, state: 'completed'}} : {})} : {})});
    }
  }
}

const TOKEN_PIECES = [
  'The ', 'rendering ', 'pipeline ', 'processes ', 'streaming ', 'updates ', 'smoothly ', 'without ', 'stalling ', 'the ', 'event ', 'loop. ',
  '流式', '输出', '期间', '不应', '阻塞', '主线程', '与', '模型', '读取', '。',
  '\n- **Item**: ', '`src/tui/app.tsx` ', 'keeps ', 'layout ', 'work ', 'proportional ', 'to ', 'what ', 'changed.\n',
];

async function runScenario({label, streamCount, theaterSetting, theaterGraphics, useSixel}) {
  const sessionId = 'bench-stream';
  const store = new RuntimeStore();
  if (sessionDir) populateFromSessionDir(store, sessionId, sessionDir);
  else populateSyntheticSession(store, sessionId);

  const snapshot0 = store.getSnapshot();
  applyUiSettings({
    ...defaultUiSettings,
    theater: theaterSetting,
    theaterGraphics,
  });
  imageGraphics.configure({
    protocol: useSixel ? 'sixel' : 'halfblock',
    cell: {width: 8, height: 16},
  });

  // Micro-profile key pure functions on the loaded large session
  const tStage0 = performance.now();
  const initialRows = buildStageRows(store.getSnapshot(), sessionId, 'logox', columns - 3, {}, null);
  const coldStageMs = +(performance.now() - tStage0).toFixed(2);

  const teamStream = new TeamStream();
  const tTeam0 = performance.now();
  const initialTeam = teamStream.get({snapshot: store.getSnapshot(), sessionId});
  const coldTeamMs = +(performance.now() - tTeam0).toFixed(2);

  const tDel0 = performance.now();
  projectDelegations({snapshot: store.getSnapshot(), sessionId});
  const coldDelegationsMs = +(performance.now() - tDel0).toFixed(2);

  const tFacts0 = performance.now();
  stageFacts(store.getSnapshot(), sessionId, initialTeam, cast);
  const coldFactsMs = +(performance.now() - tFacts0).toFixed(2);

  const input = new Input();
  const output = new Output();
  output.columns = columns;
  output.rows = rows;

  let collecting = false;
  const commits = [];
  const inkDraws = [];
  const historyDraws = [];
  const appendSamples = [];

  const mockStatus = (ownerId) => ({
    ownerId,
    name: ownerId === 'logox' ? 'Logox' : ownerId,
    model: {provider: 'deepseek', model: 'deepseek-flash'},
    effort: 'medium',
    permission: 'default',
    state: 'Running',
    context: {tokens: 48_000, window: 128_000, high: false, estimated: false, over: false},
    tokens: 120_000,
    usage: {window: {input: 48_000, output: 12_000, cached: 36_000}, session: {input: 90_000, output: 30_000, cached: 70_000}},
    session: sessionId,
    project: process.cwd(),
  });

  const instance = renderTerminal(
    createElement(Profiler, {id: 'bench', onRender: (_id, _phase, ms) => {if (collecting) commits.push(ms);}},
      createElement(App, {
        stage: true, sessionId, store, getStatus: mockStatus,
        onCancel() {}, async onClose() {}, async onSubmit() {},
      })),
    {
      stdout: output, stdin: input, stderr: output,
      interactive: true, alternateScreen: true, incrementalRendering: true,
      maxFps: 60, patchConsole: false, exitOnCtrlC: false,
      onHistoryFrame: ({renderTime}) => {if (collecting) historyDraws.push(renderTime);},
      onRender: ({renderTime}) => {if (collecting) inkDraws.push(renderTime);},
    },
  );

  try {
    await delay(150);
    await instance.waitUntilRenderFlush();

    // Start 1..4 live activities and streaming assistant messages
    const owners = ['logox', 'techne', 'kalon', 'aletheia'].slice(0, streamCount);
    const streams = owners.map((ownerId, index) => {
      const activityId = `live-${ownerId}`;
      store.activities.create({
        sessionId, activityId, ownerId, kind: ownerId === 'logox' ? 'director' : 'actor',
        title: `Live streaming reply (${ownerId})`, taskTitle: `Live task (${ownerId})`,
        status: 'running', stage: 'Replying', detail: '',
        ...(ownerId !== 'logox' ? {parentActivityId: 'live-logox', rootActivityId: 'live-logox', batchId: 'live-batch', inputKind: 'director'} : {inputKind: 'human'}),
      });
      const msgId = store.message(sessionId, ownerId, 'assistant', '', {activityId, time: Date.now() + index});
      return {ownerId, activityId, msgId, emitted: 0, expectedText: ''};
    });

    await delay(50);
    await instance.waitUntilRenderFlush();

    output.bytes = 0;
    output.writes = 0;
    collecting = true;
    const loop = monitorEventLoopDelay({resolution: 1});
    loop.enable();
    const cpuStart = process.cpuUsage();
    const streamStart = performance.now();
    const intervalMs = 1000 / targetTps;

    // Run concurrent async streams that pace to targetTps on wall clock; event-loop stalls directly reduce consumed tok/s
    await Promise.all(streams.map(async (s, streamIdx) => {
      for (let i = 0; i < tokensPerStream; i++) {
        const due = streamStart + (i + 1) * intervalMs + streamIdx * 1.1;
        const wait = due - performance.now();
        if (wait >= 1) await delay(wait);
        else await new Promise(resolve => setImmediate(resolve));
        const piece = TOKEN_PIECES[(i + streamIdx) % TOKEN_PIECES.length];
        s.expectedText += piece;
        s.emitted++;
        const t0 = performance.now();
        store.appendMessage(s.msgId, piece);
        appendSamples.push(performance.now() - t0);
      }
      store.flush();
    }));

    const streamElapsedMs = performance.now() - streamStart;
    await delay(100);
    await instance.waitUntilRenderFlush();
    const cpu = process.cpuUsage(cpuStart);
    loop.disable();
    collecting = false;

    const totalTokens = streams.reduce((sum, s) => sum + s.emitted, 0);
    const targetAggregateTps = targetTps * streamCount;
    const consumedAggregateTps = +(totalTokens / (streamElapsedMs / 1000)).toFixed(1);
    const perStreamTps = +(consumedAggregateTps / streamCount).toFixed(1);
    const throughputPct = +((consumedAggregateTps / targetAggregateTps) * 100).toFixed(1);

    // Verify final text integrity in store
    const finalSnap = store.getSnapshot();
    const textIntact = streams.every(s => finalSnap.messages.find(m => m.id === s.msgId)?.text === s.expectedText);

    // Clean up activities
    for (const s of streams) store.activities.update(sessionId, s.activityId, {status: 'completed', stage: 'Completed'});

    return {
      label,
      sessionMessages: snapshot0.messages.length,
      sessionActivities: snapshot0.activities.length,
      initialRows: initialRows.length,
      coldMs: {stage: coldStageMs, team: coldTeamMs, delegations: coldDelegationsMs, facts: coldFactsMs},
      streams: streamCount,
      targetTps: targetAggregateTps,
      consumedTps: consumedAggregateTps,
      perStreamTps,
      throughputPct,
      streamElapsedMs: +streamElapsedMs.toFixed(1),
      cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(1),
      loopMs: {
        p50: +(loop.percentile(50) / 1e6).toFixed(2),
        p95: +(loop.percentile(95) / 1e6).toFixed(2),
        p99: +(loop.percentile(99) / 1e6).toFixed(2),
        max: +(loop.max / 1e6).toFixed(2),
      },
      appendMs: stats(appendSamples),
      commits: stats(commits),
      inkDraws: stats(inkDraws),
      historyDraws: stats(historyDraws),
      outputBytes: output.bytes,
      outputWrites: output.writes,
      textIntact,
    };
  } finally {
    instance.unmount();
    await instance.waitUntilExit();
    input.destroy();
    output.destroy();
  }
}

const scenarios = [
  {label: '1-stream theater=off', streamCount: 1, theaterSetting: 'off', theaterGraphics: 'halfblock', useSixel: false},
  {label: '1-stream theater=halfblock', streamCount: 1, theaterSetting: 'always', theaterGraphics: 'halfblock', useSixel: false},
  {label: '1-stream theater=sixel', streamCount: 1, theaterSetting: 'always', theaterGraphics: 'sixel', useSixel: true},
  {label: '4-streams theater=off', streamCount: 4, theaterSetting: 'off', theaterGraphics: 'halfblock', useSixel: false},
  {label: '4-streams theater=halfblock', streamCount: 4, theaterSetting: 'always', theaterGraphics: 'halfblock', useSixel: false},
  {label: '4-streams theater=sixel', streamCount: 4, theaterSetting: 'always', theaterGraphics: 'sixel', useSixel: true},
];

const results = [];
try {
  for (const scenario of scenarios) {
    const result = await runScenario(scenario);
    results.push(result);
    console.log(JSON.stringify(result));
  }
} finally {
  imageGraphics.dispose();
  applyUiSettings(defaultUiSettings);
}
