#!/usr/bin/env node
// Repeatable LOGOX performance benchmark runner (`npm run perf`).
// Usage:
//   npm run perf                           # run all suites
//   npm run perf -- --quick                # fewer iterations for fast local iteration
//   npm run perf -- --suite startup        # startup | render | interaction | restore | multi-session | all
//   npm run perf -- --json                 # emit JSON only
//   npm run perf -- --check                # fail with exit code 1 if any threshold regresses
import {existsSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {REPO_ROOT, machineInfo} from './utils.mjs';
import {runStartupBench} from './bench-startup.mjs';
import {runRenderBench} from './bench-render.mjs';
import {runInteractionBench} from './bench-interaction.mjs';
import {runRestoreMemoryBench} from './bench-restore-memory.mjs';

const args = process.argv.slice(2);
const quick = args.includes('--quick');
const jsonOnly = args.includes('--json');
const checkMode = args.includes('--check');
const suiteIdx = args.indexOf('--suite');
const suite = suiteIdx >= 0 ? (args[suiteIdx + 1] ?? 'all') : 'all';
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined;

// Generous regression ceilings (p50) to catch multi-x regressions without flaking under normal load.
const THRESHOLDS = {
  'startup:cli-version': {max: 350, unit: 'ms'},
  'startup:cli-help': {max: 350, unit: 'ms'},
  'startup:cli-check-config': {max: 600, unit: 'ms'},
  'startup:tui-first-paint': {max: 1200, unit: 'ms'},
  'startup:headless-first-request': {max: 1400, unit: 'ms'},
  'render:frame-5000-cold': {max: 400, unit: 'ms'},
  'render:frame-5000-warm': {max: 5, unit: 'ms'},
  'render:stream-flush-frame': {max: 6, unit: 'ms'},
  'render:scroll-scroller-5k': {max: 12, unit: 'ms'},
  'render:scroller-hover-expand-5k': {max: 12, unit: 'ms'},
  'render:scroller-dense-500-scrub': {max: 12, unit: 'ms'},
  'interact:keystroke-react-commit-5k': {max: 8, unit: 'ms'},
  'interact:open-settings': {max: 60, unit: 'ms'},
  'restore:10k-createApp': {max: 2500, unit: 'ms'},
  'restore:10k-to-first-frame': {max: 4500, unit: 'ms'},
  'restore:10k-stream-flush': {max: 50, unit: 'ms'},
  'multi:S1-input-frame': {max: 16, unit: 'ms', field: 'p95'},
  'multi:S1-event-loop-p99': {max: 30, unit: 'ms'},
  'multi:S4-left-frame': {max: 15, unit: 'ms'},
  'multi:S4-right-cold': {max: 120, unit: 'ms'},
  'multi:S4-right-warm': {max: 30, unit: 'ms'},
  'multi:S5-switch-frame': {max: 100, unit: 'ms'},
  'idle:cpu-theater-off': {max: 1.0, unit: '%'},
};

if (!existsSync(join(REPO_ROOT, 'dist', 'src', 'cli.js'))) {
  process.stderr.write('dist/src/cli.js not found. Run `npm run build` first.\n');
  process.exit(1);
}

const info = machineInfo();
const report = {
  machine: info,
  quick,
  suite,
  metrics: {},
  suites: {},
};

const runSuite = async (name, fn) => {
  if (!jsonOnly) process.stderr.write(`[perf] running ${name}...\n`);
  const res = await fn();
  report.suites[name] = res;
  Object.assign(report.metrics, res.metrics);
};

if (suite === 'all' || suite === 'startup') {
  await runSuite('startup', () => runStartupBench({runs: quick ? 3 : 5}));
}
if (suite === 'all' || suite === 'render') {
  await runSuite('render', () => runRenderBench({quick}));
}
if (suite === 'all' || suite === 'interaction') {
  await runSuite('interaction', () => runInteractionBench({quick}));
}
if (suite === 'all' || suite === 'restore') {
  await runSuite('restore', () => runRestoreMemoryBench({quick}));
}

if (suite === 'all' || suite === 'multi-session') {
  const {runMultiSessionBench, multiSessionDuration} = await import('./bench-multi-session.mjs');
  await runSuite('multi-session', () => runMultiSessionBench({durationMs: multiSessionDuration(args),
    progress: message => {if (!jsonOnly) process.stderr.write('[multi] ' + message + '\n');}}));
}

if (outFile) {
  await mkdir(dirname(outFile), {recursive: true});
  await writeFile(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
}

if (jsonOnly) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
  console.log(`\nLOGOX Performance Report (${info.gitBranch}@${info.gitSha})`);
  console.log(`Machine: ${info.cpu} (${info.cores} cores, ${info.totalRamGb} GB RAM) | ${info.os} ${info.arch} | Node ${info.node}\n`);
  console.log('| Metric | p50 | p95 | max | n |');
  console.log('|---|---:|---:|---:|---:|');
  for (const [name, m] of Object.entries(report.metrics)) {
    console.log(`| ${name} | ${m.p50} ${m.unit} | ${m.p95} ${m.unit} | ${m.max} ${m.unit} | ${m.count} |`);
  }
  if (report.suites['multi-session']) {
    const {details} = report.suites['multi-session'];
    console.log('Multi-session load: ' + details.durationMs + ' ms, input frame p99=' + report.metrics['multi:S1-input-frame'].p99 + ' ms');
  }
  if (report.suites.startup?.importAudit) {
    const a = report.suites.startup.importAudit;
    console.log(`\nEager imports on --help: ${a.totalModules} total (${a.distModules}/${a.totalDistSrcJs} dist/src files = ${a.eagerDistSharePct}%, ${a.nodeModules} node_modules, ${(a.totalBytes / 1024).toFixed(0)} KB source)`);
  }
  if (report.suites.startup?.tuiBreakdown) {
    console.log('\nCold TUI Startup Breakdown (p50):');
    for (const [k, v] of Object.entries(report.suites.startup.tuiBreakdown)) {
      console.log(`  - ${k}: p50=${v.p50}ms, p95=${v.p95}ms`);
    }
  }
  if (report.suites.restore?.details) {
    const d = report.suites.restore.details;
    console.log('\nIdle CPU & Wake-ups:');
    console.log(`  - default theater (${d.idleDefaultTheater.theater}): ${d.idleDefaultTheater.cpuPct}% CPU (${d.idleDefaultTheater.cpuMs}ms / ${d.idleDefaultTheater.windowMs}ms), writes=${d.idleDefaultTheater.stdoutWrites}, commits=${d.idleDefaultTheater.reactCommits}, historyFrames=${d.idleDefaultTheater.historyFrames}`);
    console.log(`  - theater=off: ${d.idleTheaterOff.cpuPct}% CPU (${d.idleTheaterOff.cpuMs}ms / ${d.idleTheaterOff.windowMs}ms), writes=${d.idleTheaterOff.stdoutWrites}, commits=${d.idleTheaterOff.reactCommits}, historyFrames=${d.idleTheaterOff.historyFrames}`);
  }
}

if (checkMode) {
  const failures = [];
  for (const [name, limit] of Object.entries(THRESHOLDS)) {
    const measured = report.metrics[name];
    if (!measured) continue;
    const field = limit.field ?? 'p50';
    if (measured[field] > limit.max) {
      failures.push(`${name}: ${field}=${measured[field]} ${limit.unit} > ${limit.max} ${limit.unit}`);
    }
  }
  const frame = report.metrics['multi:S1-input-frame'];
  if (frame?.p99 > 33) failures.push('multi:S1-input-frame: p99=' + frame.p99 + ' ms > 33 ms');
  const audit = report.suites.startup?.importAudit;
  if (audit && audit.eagerDistSharePct > 5) {
    failures.push(`startup:eagerDistSharePct: ${audit.eagerDistSharePct}% > 5%`);
  }
  if (failures.length > 0) {
    process.stderr.write('\n[perf] REGRESSION CHECK FAILED:\n' + failures.map(line => '  - ' + line).join('\n') + '\n');
    process.exit(1);
  }
  if (!jsonOnly) console.log('\n[perf] Regression check PASSED.');
}
