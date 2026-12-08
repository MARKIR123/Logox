#!/usr/bin/env node
// Repeatable LOGOX performance benchmark runner (`npm run perf`).
// Usage:
//   npm run perf                           # run all suites
//   npm run perf -- --quick                # fewer iterations for fast local iteration
//   npm run perf -- --suite startup        # startup | render | interaction | restore | all
//   npm run perf -- --json                 # emit JSON only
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
const suiteIdx = args.indexOf('--suite');
const suite = suiteIdx >= 0 ? (args[suiteIdx + 1] ?? 'all') : 'all';
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined;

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
