// Startup & module-load benchmarks (spawned in fresh Node processes with isolated temp homes).
import {spawn} from 'node:child_process';
import {existsSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import {REPO_ROOT, createIsolatedEnv, startMockOpenAiServer, summarize} from './utils.mjs';

const BUNDLE_CLI = join(REPO_ROOT, 'dist', 'bundle', 'cli.js');
const CLI_PATH = existsSync(BUNDLE_CLI) ? BUNDLE_CLI : join(REPO_ROOT, 'dist', 'src', 'cli.js');
const TUI_CHILD_PATH = join(REPO_ROOT, 'scripts', 'perf', 'tui-cold-child.mjs');
const IMPORT_TIMER_URL = pathToFileURL(join(REPO_ROOT, 'scripts', 'perf', 'import-timer.mjs')).href;

function countDistJsFiles(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) count += countDistJsFiles(full);
    else if (entry.isFile() && entry.name.endsWith('.js')) count++;
  }
  return count;
}

function runProcess(args, {cwd, env, timeoutMs = 30_000} = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, args, {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Command timed out after ${timeoutMs}ms: node ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({code, ms: performance.now() - t0, stdout, stderr});
    });
  });
}

export async function runStartupBench({runs = 5} = {}) {
  const server = await startMockOpenAiServer();
  const configText = [
    '[provider]',
    'name = "mock"',
    'model = "mock-fast"',
    '',
    '[providers.mock]',
    `base_url = "${server.baseUrl}"`,
    '',
    '[models."mock/mock-fast"]',
    'context_window = 131072',
    '',
    '[kernel]',
    'max_retries = 0',
    '',
  ].join('\n');

  const iso = await createIsolatedEnv('logox-perf-startup-', configText);
  // Seed once on a separate run or measure both cold-seeded and warm-home runs
  const versionSamples = [];
  const helpSamples = [];
  const checkConfigSamples = [];
  const listModelsSamples = [];
  const headlessFirstReqSamples = [];
  const headlessTotalSamples = [];
  const tuiFirstPaintSamples = [];
  const tuiComposerReadySamples = [];
  const tuiBreakdown = {importMs: [], configMs: [], createAppMs: [], mountToFirstPaintMs: [], firstKeystrokeMs: []};

  try {
    // 1. Module load audit (single fresh run with loader hook)
    const auditRun = await runProcess(['--import', IMPORT_TIMER_URL, CLI_PATH, '--help'], {
      cwd: iso.project,
      env: {...iso.env, LOGOX_IMPORT_AUDIT_ACTIVE: '1'},
    });
    const auditLine = auditRun.stdout.split('\n').find(l => l.startsWith('__IMPORT_AUDIT__:'));
    const importAudit = auditLine ? JSON.parse(auditLine.slice('__IMPORT_AUDIT__:'.length)) : null;
    const totalDistSrcJs = countDistJsFiles(join(REPO_ROOT, 'dist', 'src'));
    if (importAudit) {
      importAudit.totalDistSrcJs = totalDistSrcJs;
      importAudit.eagerDistSharePct = +((importAudit.distModules / Math.max(1, totalDistSrcJs)) * 100).toFixed(1);
    }

    // 2. CLI --version and --help
    for (let i = 0; i < runs; i++) {
      const res = await runProcess([CLI_PATH, '--version'], {cwd: iso.project, env: iso.env});
      if (res.code !== 0) throw new Error(`--version exited ${res.code}: ${res.stderr}`);
      versionSamples.push(res.ms);
    }
    for (let i = 0; i < runs; i++) {
      const res = await runProcess([CLI_PATH, '--help'], {cwd: iso.project, env: iso.env});
      if (res.code !== 0) throw new Error(`--help exited ${res.code}: ${res.stderr}`);
      helpSamples.push(res.ms);
    }

    // 3. CLI --check-config
    for (let i = 0; i < runs; i++) {
      const res = await runProcess([CLI_PATH, '--check-config'], {cwd: iso.project, env: iso.env});
      if (res.code !== 0) throw new Error(`--check-config exited ${res.code}: ${res.stderr}`);
      checkConfigSamples.push(res.ms);
    }

    // 4. CLI --list-models (local mock server)
    for (let i = 0; i < runs; i++) {
      const res = await runProcess([CLI_PATH, '--list-models'], {cwd: iso.project, env: iso.env});
      if (res.code !== 0) throw new Error(`--list-models exited ${res.code}: ${res.stderr}`);
      listModelsSamples.push(res.ms);
    }

    // 5. Headless -p to first HTTP request + total exit
    for (let i = 0; i < runs; i++) {
      const beforeCount = server.requestTimes.length;
      const tStart = performance.now();
      const res = await runProcess([CLI_PATH, '-p', 'say hi', '--permission-mode', 'default'], {cwd: iso.project, env: iso.env});
      if (res.code !== 0) throw new Error(`-p exited ${res.code}: ${res.stderr}`);
      headlessTotalSamples.push(res.ms);
      const req = server.requestTimes[beforeCount];
      if (req) headlessFirstReqSamples.push(req.at - tStart);
    }

    // 6. Cold TUI to first painted frame & composer accepts input (fresh Node process per run, seeded home after first run)
    for (let i = 0; i < runs; i++) {
      const tSpawn = performance.now();
      const res = await runProcess([TUI_CHILD_PATH], {
        cwd: iso.project,
        env: {...iso.env, LOGOX_PERF_CWD: iso.project, LOGOX_PERF_HOME: iso.home},
      });
      if (res.code !== 0) throw new Error(`tui-cold-child exited ${res.code}: ${res.stderr}\n${res.stdout}`);
      const line = res.stdout.split('\n').find(l => l.startsWith('__TUI_COLD__:'));
      if (!line) throw new Error(`Missing __TUI_COLD__ output: ${res.stdout}`);
      const data = JSON.parse(line.slice('__TUI_COLD__:'.length));
      // Add process spawn overhead estimate? Keep wall-clock inside process plus track total spawn->exit separately
      tuiFirstPaintSamples.push(data.coldToFirstPaintMs);
      tuiComposerReadySamples.push(data.coldToComposerReadyMs);
      tuiBreakdown.importMs.push(data.importMs);
      tuiBreakdown.configMs.push(data.configMs);
      tuiBreakdown.createAppMs.push(data.createAppMs);
      tuiBreakdown.mountToFirstPaintMs.push(data.mountToFirstPaintMs);
      tuiBreakdown.firstKeystrokeMs.push(data.firstKeystrokeMs);
      void tSpawn;
    }

    return {
      metrics: {
        'startup:cli-version': summarize(versionSamples),
        'startup:cli-help': summarize(helpSamples),
        'startup:cli-check-config': summarize(checkConfigSamples),
        'startup:cli-list-models': summarize(listModelsSamples),
        'startup:headless-first-request': summarize(headlessFirstReqSamples),
        'startup:headless-total': summarize(headlessTotalSamples),
        'startup:tui-first-paint': summarize(tuiFirstPaintSamples),
        'startup:tui-composer-ready': summarize(tuiComposerReadySamples),
      },
      tuiBreakdown: Object.fromEntries(Object.entries(tuiBreakdown).map(([k, v]) => [k, summarize(v)])),
      importAudit,
      notes: [],
    };
  } finally {
    await server.close();
    await iso.cleanup();
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll('\\', '/')}`) {
  const runs = Number(process.argv.includes('--quick') ? 3 : 5);
  const res = await runStartupBench({runs});
  console.log(JSON.stringify(res, null, 2));
}
