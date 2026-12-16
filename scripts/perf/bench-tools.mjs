// Offline local tool round trips: build first; npm run perf:tools -- --samples=30 [--json].
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {machineInfo, summarize} from './utils.mjs';
import {executeShell} from '../../dist/src/tools/ShellTool/ShellTool.js';
import {Tools} from '../../dist/src/tools/index.js';
import {resolveRgPath} from '../../dist/src/tools/GrepTool/rg-path.js';

const {values} = parseArgs({options: {samples: {type: 'string', default: '30'}, json: {type: 'boolean'}}});
const samples = Number(values.samples);
assert.ok(Number.isSafeInteger(samples) && samples > 0 && samples <= 1000, 'Use --samples=1..1000');
const report = {machine: machineInfo(), build: (await readFile(new URL('../../dist/src/build-id', import.meta.url), 'utf8')).trim(),
  rg: resolveRgPath(), samples, warmup: 3, results: {}};
const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-perf-tools-')));
const cwd = join(root, 'workspace'), tree = join(cwd, 'tree'), home = join(root, 'home');
const ctx = {ownerId: 'logox', sessionId: 'bench', activityId: 'work', history: [], signal: new AbortController().signal,
  report() {}, say() {}, async record() {}, async permission() {return true;}, startTool() {}, wait() {return () => {};}};
let id = 0;
try {
  // The Shell log directory is derived from os.tmpdir(), independently of the project data directory.
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
  await mkdir(home);
  await mkdir(tree, {recursive: true});
  const tools = new Tools(cwd, undefined, undefined, {home, dataDir: join(root, 'data')});
  const paths = [];
  for (let d = 0; d < 16; d++) {
    const dir = `d${String(d).padStart(2, '0')}`;
    await mkdir(join(tree, dir));
    await Promise.all(Array.from({length: 48}, (_, i) => {
      const path = join(dir, `file${String(i).padStart(2, '0')}.ts`);
      paths.push(path);
      return writeFile(join(tree, path), `// ${d}:${i}\nexport const needle = ${i};\n`);
    }));
  }
  const small = join(tree, paths[0]), large = join(cwd, 'large.txt'), edited = join(cwd, 'edit.txt');
  const line = 'x'.repeat(127);
  await writeFile(large, (line + '\n').repeat(65536));
  const prefix = 'one line of text\n'.repeat(4096);
  await writeFile(edited, prefix + 'alpha');
  const run = (name, args) => tools.execute({name, arguments: JSON.stringify(args), id: 'call-' + id++}, ctx);
  const check = result => assert.equal(result.isError, false, result.text.slice(0, 240));
  async function bench(label, call, verify, prepare) {
    global.gc?.();
    const times = [];
    for (let i = 0; i < report.warmup + samples; i++) {
      if (prepare) await prepare(i);
      const start = performance.now();
      const result = await call(i);
      const elapsed = performance.now() - start;
      check(result);
      await verify(result, i);
      if (i >= report.warmup) times.push(elapsed);
    }
    report.results[label] = summarize(times);
  }
  await bench('Read/small', () => run('Read', {file_path: small}), r => assert.deepEqual(r.scriptData.lines, ['// 0:0', 'export const needle = 0;', '']));
  for (const offset of [1, 65001]) {
    await bench('Read/8MiB@' + offset, () => run('Read', {file_path: large, limit: 100, offset}), r => {
      assert.deepEqual(r.scriptData.lines, Array(100).fill(line));
      assert.equal(r.facts.read.nextOffset, offset + 100);
      assert.ok(r.text.startsWith(offset + ': '));
    });
  }
  for (const [pattern, count] of [['d00/*.ts', 48], ['**/*.ts', 768]]) {
    await bench('Glob/' + count, () => run('Glob', {path: tree, pattern}), r => {
      assert.deepEqual(r.scriptData.paths.map(p => p.replaceAll('\\', '/')), paths.slice(0, Math.min(count, 200)).map(p => p.replaceAll('\\', '/')));
      assert.equal(r.scriptData.limited, count > 200);
    });
  }
  const expected = new Set(paths.map(p => 'tree/' + p.replaceAll('\\', '/')));
  for (const [mode, pattern] of [['files_with_matches', 'absent'], ['files_with_matches', 'needle'], ['count', 'needle'], ['content', 'needle']]) {
    const found = pattern === 'needle';
    await bench('Grep/' + (found ? mode : 'miss'), () => run('Grep', {path: tree, pattern, output_mode: mode, head_limit: 1000}), r => {
      const {rows, limited} = r.scriptData;
      assert.equal(limited, false);
      assert.equal(rows.length, found ? paths.length : 0);
      assert.deepEqual(new Set(rows.map(row => row.path)), found ? expected : new Set());
      if (mode === 'count') assert.ok(rows.every(row => row.count === 1));
      if (mode === 'content') assert.ok(rows.every(row => row.line === 2 && row.text.startsWith('export const needle = ')));
    });
  }
  await bench('Grep/default-cap', () => run('Grep', {path: tree, pattern: 'needle'}), r => {
    const {rows, limited} = r.scriptData;
    assert.equal(limited, true);
    assert.equal(new Set(rows.map(row => row.path)).size, 250);
    assert.ok(rows.every(row => expected.has(row.path)));
  });
  await bench('Write/new', i => run('Write', {file_path: join(cwd, `new-${i}.txt`), content: 'hello'}),
    async (_, i) => assert.equal(await readFile(join(cwd, `new-${i}.txt`), 'utf8'), 'hello'));
  await bench('Edit/tail', i => run('Edit', {file_path: edited, old_string: i % 2 ? 'bravo' : 'alpha', new_string: i % 2 ? 'alpha' : 'bravo'}),
    async (_, i) => assert.equal(await readFile(edited, 'utf8'), prefix + (i % 2 ? 'alpha' : 'bravo')),
    async () => check(await run('Read', {file_path: edited, offset: 4097})));
  const command = 'echo bench-ok';
  await bench('Shell/process-only', () => executeShell({command}, cwd), r => assert.match(r.text, /bench-ok/));
  await bench('Shell/audited', () => run('Shell', {command}), r => {assert.match(r.text, /bench-ok/); assert.equal(r.observedOnly, true);});
  const started = await run('Shell', {command, run_in_background: true});
  check(started);
  const job = started.text.match(/job-\d+/)?.[0];
  assert.ok(job);
  await bench('ShellJob/settled', () => run('ShellJob', {id: job, wait: '10s'}), r => assert.match(r.text, /exited with code 0/));
  if (values.json) console.log(JSON.stringify(report));
  else {console.log(report.machine, report.build, report.rg); console.table(report.results);}
} finally {
  await rm(root, {recursive: true, force: true, maxRetries: 3});
}
