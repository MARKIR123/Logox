// Shared helpers for the LOGOX performance benchmark harness.
// Strictly uses isolated temp homes (never touches ~/.logox) and local mock providers.
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {cpus, freemem, platform, release, tmpdir, totalmem} from 'node:os';
import {join, resolve} from 'node:path';
import {PassThrough, Writable} from 'node:stream';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export function machineInfo() {
  const cpuList = cpus();
  let gitSha = 'unknown';
  let gitBranch = 'unknown';
  try {
    gitSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd: REPO_ROOT, encoding: 'utf8'}).trim();
    gitBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {cwd: REPO_ROOT, encoding: 'utf8'}).trim();
  } catch {}
  return {
    os: `${platform()} ${release()}`,
    arch: process.arch,
    node: process.version,
    cpu: cpuList[0]?.model?.trim() ?? 'unknown',
    cores: cpuList.length,
    totalRamGb: +(totalmem() / (1024 ** 3)).toFixed(1),
    freeRamGb: +(freemem() / (1024 ** 3)).toFixed(1),
    gitBranch,
    gitSha,
    timestamp: new Date().toISOString(),
  };
}

export function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

export function summarize(samples, unit = 'ms') {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = sorted.length ? sorted.reduce((s, v) => s + v, 0) / sorted.length : 0;
  const round = v => +(v.toFixed(2));
  return {
    unit,
    count: sorted.length,
    min: round(sorted[0] ?? 0),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1] ?? 0),
    mean: round(mean),
  };
}

export class MockInput extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(value) { this.isRaw = Boolean(value); return this; }
  ref() { return this; }
  unref() { return this; }
}

export class MockOutput extends Writable {
  isTTY = true;
  columns = 140;
  rows = 44;
  bytes = 0;
  writes = 0;
  chunks = [];
  keepChunks = false;
  onWrite = null;
  constructor(columns = 140, rows = 44) {
    super();
    this.columns = columns;
    this.rows = rows;
  }
  _write(chunk, _encoding, done) {
    const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    this.bytes += Buffer.byteLength(str);
    this.writes++;
    if (this.keepChunks) this.chunks.push(str);
    if (this.onWrite) this.onWrite(str);
    done();
  }
  resize(columns, rows) {
    this.columns = columns;
    this.rows = rows;
    this.emit('resize');
  }
  resetStats() {
    this.bytes = 0;
    this.writes = 0;
    this.chunks = [];
  }
}

export async function createIsolatedEnv(prefix = 'logox-perf-', extraConfig = '', {seedProfiles = true} = {}) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(join(home, '.logox'), {recursive: true});
  await mkdir(project, {recursive: true});
  if (seedProfiles) {
    const {seedActorProfiles} = await import('../../dist/src/actors/profiles.js');
    await seedActorProfiles(home);
  }
  const baseConfig = extraConfig || [
    '[provider]',
    'name = "mock"',
    'model = "mock-fast"',
    '',
    '[providers.mock]',
    'base_url = "http://127.0.0.1:1/v1"',
    '',
    '[models."mock/mock-fast"]',
    'context_window = 131072',
    '',
    '[kernel]',
    'max_retries = 0',
    '',
  ].join('\n');
  await writeFile(join(home, '.logox', 'config.toml'), baseConfig, 'utf8');
  await writeFile(join(home, '.logox', 'auth.json'), JSON.stringify({mock: {type: 'api_key', key: 'sk-perf-mock'}}), 'utf8');
  // Mark onboarding done so interactive startup does not launch the login wizard.
  await writeFile(join(home, '.logox', 'onboarding.json'), JSON.stringify({completed: true, version: 1}), 'utf8');
  const realProject = await realpath(project);
  const realHome = await realpath(home);
  return {
    root,
    home: realHome,
    project: realProject,
    env: {
      ...process.env,
      HOME: realHome,
      USERPROFILE: realHome,
      NO_COLOR: '',
      FORCE_COLOR: '3',
    },
    async cleanup() {
      await rm(root, {recursive: true, force: true});
    },
  };
}

/** Local mock OpenAI-compatible HTTP server recording request arrival times. */
export async function startMockOpenAiServer() {
  const requestTimes = [];
  const server = createServer((req, res) => {
    const arrival = performance.now();
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({
          object: 'list',
          data: [
            {id: 'mock-fast', object: 'model'},
            {id: 'mock-pro', object: 'model'},
            {id: 'mock-mini', object: 'model'},
          ],
        }));
        return;
      }
      requestTimes.push({url: req.url, at: arrival, wallMs: Date.now()});
      const sse = obj => 'data: ' + JSON.stringify(obj) + '\n\n';
      const replyText = 'Done.\n\n<synopsis>\ntitle: Mock reply\nsummary: Completed mock request.\n</synopsis>';
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.end(
        sse({choices: [{index: 0, delta: {role: 'assistant', content: replyText}, finish_reason: 'stop'}]}) +
        sse({choices: [], usage: {prompt_tokens: 120, completion_tokens: 24}}) +
        'data: [DONE]\n\n',
      );
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  return {
    baseUrl,
    requestTimes,
    async close() {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
    },
  };
}

/**
 * Populates a RuntimeStore with rich mixed timeline content (user prompts, thinking,
 * Read/Grep/Edit/Shell tool cards, actor cards, markdown with code blocks, tables, CJK)
 * until buildStageRows reaches approximately `targetRows` rows.
 */
export function populateTimelineStore(store, sessionId, targetRows, buildStageRows, width = 136) {
  let clock = Date.now() - 3_600_000;
  let round = 0;
  const codeBlock = [
    '```ts',
    'export function computeScore(items: readonly {weight: number; value: number}[]): number {',
    '  return items.reduce((acc, item) => acc + item.weight * item.value, 0);',
    '}',
    '```',
  ].join('\n');
  const tableBlock = [
    '| Metric | Baseline | Target | 备注 |',
    '| --- | ---: | ---: | --- |',
    '| Startup | 800ms | 80ms | 冷启动指标 |',
    '| Render | 45ms | 4.5ms | 中文宽度与重排 |',
  ].join('\n');

  // Rough rows-per-round is ~45; add rounds in chunks then top up to get close to targetRows.
  const addRound = (r) => {
    const actId = `dir-r${r}`;
    const start = clock += 1000;
    store.activities.create({
      sessionId, activityId: actId, ownerId: 'logox', kind: 'director',
      title: `Round ${r + 1}: analyze and optimize pipeline`,
      status: 'completed', stage: 'Completed', detail: `Completed round ${r + 1}`,
      inputKind: 'human', startedAt: start, finishedAt: start + 12_000,
    });
    store.message(sessionId, 'logox', 'user',
      `Round ${r + 1}: 请检查 src/tui/timeline/stage.ts 与渲染链路的性能瓶颈，并给出数据支撑。`,
      {activityId: actId, inputKind: 'human', time: start});
    store.message(sessionId, 'logox', 'assistant',
      `Reasoning for round ${r + 1}: inspecting layout caching, markdown wrapping, string-width overhead, and CJK glyph segmentation. `.repeat(4),
      {activityId: actId, kind: 'thinking', time: clock += 300,
        step: {title: 'Thinking', state: 'completed', elapsedMs: 1200, groupId: `think-${r}`}});

    // Mixed tool calls: Read, Grep, Edit, Shell
    const tools = [
      {name: 'Read', args: {file_path: `src/tui/module-${r % 8}.ts`}, out: `Read\n` + `export const line${r} = "sample";\n`.repeat(14)},
      {name: 'Grep', args: {pattern: 'buildStageRows', path: 'src/tui'}, out: `Grep\nsrc/tui/app.tsx:338:buildStageRows\nsrc/tui/timeline/stage.ts:429:export function buildStageRows\n`},
      {name: 'Edit', args: {file_path: `src/tui/module-${r % 8}.ts`, old_string: `const v = ${r};`, new_string: `const v = ${r + 1};`}, out: `Edit\nUpdated src/tui/module-${r % 8}.ts`},
      {name: 'Shell', args: {command: 'npm run check'}, out: `Shell\n> tsc --noEmit\nAll checks passed in 1.2s.`},
    ];
    for (let t = 0; t < tools.length; t++) {
      const tool = tools[t];
      const call = {id: `call-${r}-${t}`, name: tool.name, arguments: JSON.stringify(tool.args)};
      store.message(sessionId, 'logox', 'notice', tool.out, {
        activityId: actId, kind: 'tool', time: clock += 200,
        step: {title: tool.name, state: 'completed', elapsedMs: 80 + t * 40, callId: call.id, call},
      });
    }

    // Companion actor card every 3rd round
    if (r % 3 === 0) {
      const comp = ['techne', 'kalon', 'aletheia'][r % 3];
      const compId = `${comp}-r${r}`;
      store.activities.create({
        sessionId, activityId: compId, ownerId: comp, kind: 'actor',
        title: `${comp} round ${r + 1}`, taskTitle: `Audit ${comp} subsystem #${r + 1}`,
        status: 'completed', stage: 'Completed', detail: 'Verified cleanly.',
        parentActivityId: actId, rootActivityId: actId, batchId: `batch-${r}`,
        inputKind: 'director', startedAt: clock += 100, finishedAt: clock + 3000,
        summary: {title: `${comp} audit #${r + 1}`, report: `Verified ${comp} changes with zero regressions.`, source: 'model'},
      });
      store.message(sessionId, comp, 'user', `Audit ${comp} subsystem #${r + 1}`, {
        activityId: compId, inputKind: 'director', source: 'logox', time: clock += 100,
      });
      store.message(sessionId, comp, 'assistant', `Verified **${comp}** module: all tests pass.`, {
        activityId: compId, time: clock += 200,
      });
    }

    // Rich markdown reply with heading, bullets, CJK, code block, and occasional table + synopsis
    const replyParts = [
      `⏵ Summarizing round ${r + 1} findings`,
      `## Round ${r + 1} 性能分析`,
      `- Checked \`src/tui/timeline/stage.ts\` and **markdown** wrapping at width ${width}.`,
      `- 中文混合测试：验证宽字符、emoji 🚀、以及长段落折行对每帧布局时间的影响。`.repeat(2),
      codeBlock,
    ];
    if (r % 2 === 0) replyParts.push(tableBlock);
    replyParts.push(`<synopsis>\ntitle: Round ${r + 1} summary\nsummary: Inspected layout and verified performance metrics for round ${r + 1}.\n</synopsis>`);
    store.message(sessionId, 'logox', 'assistant', replyParts.join('\n\n'), {
      activityId: actId, time: clock += 500,
    });
  };

  // Estimate rounds needed, then check actual row count and add until >= targetRows
  const approxPerRound = 26;
  const initialRounds = Math.max(1, Math.floor(targetRows / approxPerRound));
  // Match session replay: publish once per batch, not once per historical message.
  const addRounds = count => store.batch(() => {
    for (let i = 0; i < count; i++) addRound(round++);
  });
  addRounds(initialRounds);

  if (buildStageRows) {
    let rows = buildStageRows(store.getSnapshot(), sessionId, 'logox', width, {}, null);
    while (rows.length < targetRows) {
      const remaining = targetRows - rows.length;
      const batch = Math.max(1, Math.min(20, Math.ceil(remaining / Math.max(10, rows.length / round))));
      addRounds(batch);
      rows = buildStageRows(store.getSnapshot(), sessionId, 'logox', width, {}, null);
    }
    return {rounds: round, rows: rows.length, messages: store.getSnapshot().messages.length};
  }
  return {rounds: round, messages: store.getSnapshot().messages.length};
}

/**
 * Writes a valid synthetic on-disk session ledger of `recordCount` records (~10k)
 * directly in Journal's on-disk format so --resume / createApplication({resume: true}) loads it.
 */
export async function writeSyntheticLedgerOnDisk({dataDir, project, sessionId, recordCount = 10_000}) {
  const sessionsDir = join(dataDir, 'state', 'sessions');
  const catalogDir = join(dataDir, 'state', 'catalog');
  const treeDir = join(sessionsDir, sessionId);
  await mkdir(join(treeDir, 'subagents'), {recursive: true});
  await mkdir(catalogDir, {recursive: true});

  const journalKey = (sid, owner) => createHash('sha256').update(JSON.stringify([sid, owner])).digest('hex');

  const linesByOwner = {logox: [], techne: [], kalon: [], aletheia: []};
  const tasks = [];
  let clock = Date.now() - 86_400_000;
  let written = 0;
  let round = 0;

  while (written < recordCount) {
    const dirAct = `act-dir-${round}`;
    const startTime = clock += 500;
    tasks.push({
      activityId: dirAct,
      ownerId: 'logox',
      prompt: `Round ${round}: analyze performance and verify modules`,
      source: 'direct',
      status: 'completed',
      time: startTime,
      inputKind: 'human',
      stopReason: 'completed',
    });

    const pushEntry = (owner, entry) => {
      linesByOwner[owner].push(JSON.stringify(entry));
      written++;
    };

    // User entry
    pushEntry('logox', {
      version: 1, sessionId, ownerId: 'logox', role: 'user',
      text: `Round ${round}: analyze performance and verify modules (中文测试 #${round})`,
      time: startTime, activityId: dirAct, source: 'direct', inputKind: 'human',
      message: {role: 'user', text: `Round ${round}: analyze performance and verify modules (中文测试 #${round})`},
    });

    // 4 turns of assistant tool call + tool result
    for (let t = 0; t < 4 && written < recordCount; t++) {
      const callId = `c-${round}-${t}`;
      const toolName = t % 2 === 0 ? 'Read' : 'Grep';
      const args = JSON.stringify(toolName === 'Read' ? {file_path: `src/file-${t}.ts`} : {pattern: 'render', path: 'src'});
      const toolText = `${toolName} output for round ${round} turn ${t}\n` + `line ${t}: const x = ${round};\n`.repeat(6);
      pushEntry('logox', {
        version: 1, sessionId, ownerId: 'logox', role: 'assistant',
        text: `Inspecting target ${t} in round ${round}.`,
        time: clock += 100, activityId: dirAct,
        message: {
          role: 'assistant',
          text: `Inspecting target ${t} in round ${round}.`,
          reasoning: `Checking code path ${round}.${t} for bottlenecks.`,
          stage: `Inspecting target ${t}`,
          toolCalls: [{id: callId, name: toolName, arguments: args}],
        },
        step: {title: 'Thinking', state: 'completed', elapsedMs: 650, groupId: `g-${round}-${t}`},
      });
      if (written >= recordCount) break;
      pushEntry('logox', {
        version: 1, sessionId, ownerId: 'logox', role: 'tool',
        text: toolText,
        time: clock += 100, activityId: dirAct,
        message: {role: 'tool', callId, name: toolName, text: toolText, isError: false},
        step: {title: toolName, state: 'completed', elapsedMs: 45, callId, call: {id: callId, name: toolName, arguments: args}},
      });
    }

    // Occasional companion activity (20% of rounds)
    if (round % 5 === 0 && written + 3 < recordCount) {
      const comp = ['techne', 'kalon', 'aletheia'][round % 3];
      const compAct = `act-${comp}-${round}`;
      const compStart = clock += 100;
      tasks.push({
        activityId: compAct,
        ownerId: comp,
        prompt: `Review module ${round}`,
        source: 'logox',
        status: 'completed',
        time: compStart,
        inputKind: 'director',
        parentActivityId: dirAct,
        rootActivityId: dirAct,
        batchId: `b-${round}`,
        taskTitle: `Review module ${round}`,
        stopReason: 'completed',
      });
      pushEntry(comp, {
        version: 1, sessionId, ownerId: comp, role: 'user',
        text: `Review module ${round}`,
        time: compStart, activityId: compAct, source: 'logox', inputKind: 'director',
        message: {role: 'user', text: `Review module ${round}`},
      });
      pushEntry(comp, {
        version: 1, sessionId, ownerId: comp, role: 'assistant',
        text: `Completed review for module ${round}.\n\n<synopsis>\ntitle: Review ${round}\nsummary: Reviewed module ${round} cleanly.\n</synopsis>`,
        time: clock += 200, activityId: compAct,
        message: {
          role: 'assistant',
          text: `Completed review for module ${round}.\n\n<synopsis>\ntitle: Review ${round}\nsummary: Reviewed module ${round} cleanly.\n</synopsis>`,
        },
      });
    }

    // Final assistant reply
    if (written < recordCount) {
      const finalText = `Completed round ${round} analysis.\n- Found **no regressions** in \`src/tui/app.tsx\`.\n\n<synopsis>\ntitle: Round ${round}\nsummary: Finished analysis for round ${round}.\n</synopsis>`;
      pushEntry('logox', {
        version: 1, sessionId, ownerId: 'logox', role: 'assistant',
        text: finalText,
        time: clock += 200, activityId: dirAct,
        message: {role: 'assistant', text: finalText, stage: `Finished round ${round}`},
      });
    }
    round++;
  }

  // Write hashed journal files + session tree mirrors + tasks.json + session catalog
  await Promise.all([
    ...Object.entries(linesByOwner).filter(([, lines]) => lines.length > 0).flatMap(([owner, lines]) => {
      const payload = lines.join('\n') + '\n';
      const hashed = join(sessionsDir, journalKey(sessionId, owner) + '.jsonl');
      const mirror = owner === 'logox' ? join(treeDir, 'director.jsonl') : join(treeDir, 'subagents', `${owner}.jsonl`);
      return [writeFile(hashed, payload, 'utf8'), writeFile(mirror, payload, 'utf8')];
    }),
    writeFile(join(sessionsDir, journalKey(sessionId, '$session') + '.tasks.json'), JSON.stringify(tasks), 'utf8'),
    writeFile(join(treeDir, 'tasks.json'), JSON.stringify(tasks), 'utf8'),
  ]);

  // Write SessionManager catalog entry & last-session marker so --resume picks this session
  const sessionKey = createHash('sha256').update(sessionId).digest('hex');
  const now = Date.now();
  await writeFile(join(catalogDir, sessionKey + '.json'), JSON.stringify({
    version: 1,
    id: sessionId,
    project,
    created: now - 3_600_000,
    updated: now,
    title: `Synthetic ${written}-record session`,
  }), 'utf8');
  await writeFile(join(dataDir, 'state', 'last-session'), sessionId, 'utf8');

  return {records: written, tasks: tasks.length, rounds: round};
}
