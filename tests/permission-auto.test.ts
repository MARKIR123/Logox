import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PermissionEngine, type PermissionTarget} from '../src/permissions/engine.js';
import {PermissionGuard, type PersistedRecord} from '../src/permissions/guard.js';
import {readOnlyShell} from '../src/permissions/read-only.js';
import {shellImpact, shellWords} from '../src/permissions/shell.js';
import {waitFor} from './wait-for.js';
import {permissionJournal} from '../src/permissions/journal.js';
import {ProviderError} from '../src/providers/http.js';
import type {ActorContext} from '../src/actors/ensemble.js';
import type {ModelTurn} from '../src/runtime/messages.js';

const sandbox = () => mkdtemp(join(tmpdir(), 'logox-auto-'));
const scratch = (root: string, id: string) => join(root, 'scratch', id);

test('quoted JavaScript arrows are not redirects; shell writes into the runtime tree stay protected', () => {
  const path = 'home/.logox/projects/p/state/sessions/s/tasks.json';
  const inspect = `node -e "const path='${path}'; [1].filter(t=>t)"`;
  assert.equal(shellImpact(inspect).kind, 'unknown', 'not a read-only exemption');
  for (const command of [inspect + ' > ' + path, inspect + ' => ' + path, 'node -e "invoke(\'echo x > ' + path + '\')"',
    'echo test >> "' + path + '"', 'pwsh -Command "echo x > ' + path + '"',
    'echo x 2>' + path, 'bash -c "echo x > ' + path + '"', 'echo x >' + path]) {
    assert.equal(shellImpact(command).kind, 'danger', command);
  }
});

test('only static PowerShell inspections qualify for the single-command read fast path', () => {
  for (const command of ['Get-Location', 'gl', 'Test-Path -Path src -PathType Container', 'Get-Item package.json',
    "Get-Item -LiteralPath 'some file.txt'", '(Get-Item src/main.ts).FullName', 'Get-ChildItem -Force', 'GCI src -Recurse -Name']) {
    assert.equal(shellImpact(command).kind, 'safe', command);
  }
  assert.deepEqual(shellWords('(Get-Item src/main.ts).FullName').words, ['Get-Item', 'src/main.ts']);
  for (const command of ['Get-Location; pwd', 'gl | cat', 'Get-Item a && ls', 'gci > log', 'Test-Path a 2>> log',
    'Get-Item $name', 'Get-Item $(pwd)', 'Get-ChildItem @{x=1}', '(Get-Item $(pwd)).FullName', '(Get-Item a).Delete()',
    '(Get-Item a).FullName; pwd', '(Get-Item auth.json).FullName', 'Get-Item .git/config', 'gci .ssh', 'Get-Item Env:PATH',
    'Get-ChildItem -File', 'gci -Command ls', 'Get-Location -EncodedCommand abc', 'Get-Item --output=x', 'Get-Item -OutVariable x',
    'Get-ChildItem -OutFile out', 'gci -ov:x', './Get-Item.exe foo', 'Get-Item a,b', 'Get-Item -Path', 'Test-Path -LiteralPath -File',
    'Get-Item a b', 'Set-Item a b', 'Invoke-Expression ls',
    'curl example.org', 'python test.py', 'pwsh -Command Get-Location', 'powershell -File test.ps1', 'pwsh -EncodedCommand abc']) {
    assert.notEqual(shellImpact(command).kind, 'safe', command);
  }
});

// 1. Scratchpad allowance across session transitions.
const editTarget = (dir: string): PermissionTarget => ({tool: 'edit', effect: 'write', paths: [join(dir, 'a.mjs')], risky: true});
const writeTarget = (dir: string): PermissionTarget => ({tool: 'write', effect: 'write', paths: [join(dir, 'sub', 'b.txt')], risky: true});
const shellTarget = (dir: string): PermissionTarget => ({tool: 'shell', effect: 'unknown', command: 'node a.mjs', paths: [join(dir, 'a.mjs')], risky: true});
const decisions = (engine: PermissionEngine, dir: string, sid: string) =>
  [editTarget(dir), writeTarget(dir), shellTarget(dir)].map(target => engine.evaluate(target, sid).decision);

test('the scratchpad stays allowed after each session transition, in the order the session manager uses', async () => {
  const root = await sandbox();
  try {
    const engine = new PermissionEngine(join(root, 'project'), 'auto');
    engine.bindSession('first');
    engine.setScratchpadDir(scratch(root, 'first'), 'first');
    assert.deepEqual(decisions(engine, scratch(root, 'first'), 'first'), ['allow', 'allow', 'allow']);
    // new session / switch / resume / rewind / recover: the new session registers while the engine is still bound to the previous one.
    for (const next of ['new', 'switched', 'resumed', 'rewound', 'recovered']) {
      engine.setScratchpadDir(scratch(root, next), next);
      engine.clearSession('first');
      engine.bindSession(next);
      assert.deepEqual(decisions(engine, scratch(root, next), next), ['allow', 'allow', 'allow'], next);
      assert.deepEqual(engine.evaluate(editTarget(scratch(root, next))).decision, 'allow', next + ' without an explicit id');
      // the previous session's directory no longer authorises this session
      assert.equal(engine.evaluate(editTarget(scratch(root, 'first')), next).decision, 'review', next + ' old directory');
      engine.clearSession(next);
      engine.bindSession('first');
    }
    // a hub never binds and always passes explicit ids
    const hub = new PermissionEngine(join(root, 'project'), 'auto');
    hub.isolateSessions();
    hub.setScratchpadDir(scratch(root, 'x'), 'x');
    hub.clearSession('y');
    assert.deepEqual(decisions(hub, scratch(root, 'x'), 'x'), ['allow', 'allow', 'allow']);
    assert.equal(hub.evaluate(editTarget(scratch(root, 'x')), 'y').decision, 'review');
  } finally {await rm(root, {recursive: true, force: true});}
});

// 3. Read-only compound shell commands.
const shell = (command: string, paths: string[] = [], risky = false): PermissionTarget => ({tool: 'shell', command, paths, risky, effect: 'unknown'});
test('literal item property reads respect explicit rules and protected paths', async t => {
  const root = await sandbox();
  t.after(() => rm(root, {recursive: true, force: true}));
  const engine = new PermissionEngine(root, 'default');
  const decide = (command: string) => engine.evaluate(shell(command)).decision;
  assert.equal(decide('(Get-Item src).FullName'), 'allow');
  assert.equal(decide('(Get-Item .git/config).FullName'), 'ask');
  await engine.add({scope: 'session', tool: 'shell', pattern: 'Get-Item src', decision: 'deny'});
  assert.equal(decide('(Get-Item src).FullName'), 'deny');
  assert.equal(decide('(Get-Item src).Delete()'), 'ask');
});
test('auto allows positively recognised read-only shell commands and keeps everything else in review', async () => {
  const root = await sandbox();
  try {
    const engine = new PermissionEngine(root, 'auto');
    const decide = (command: string, paths: string[] = [], risky = false) => engine.evaluate(shell(command, paths, risky)).decision;
    for (const command of [
      'Get-ChildItem -Force | Select-Object Mode,Length,Name; Write-Output "---"; if (Test-Path assets) { Get-ChildItem assets }',
      'Select-String -Path src/a.ts -Pattern "foo"', 'Get-Content x.txt -Raw', 'Get-Item package.json', 'Get-ChildItem | Format-Table Name', 'Get-ChildItem -Recurse | Measure-Object',
      'ls -la', 'cat a.txt | head -n 5', 'tail -n 20 log.txt', 'wc -l a.txt b.txt', 'grep -rn foo src', 'find . -name "*.ts" -type f', 'echo hello 2>&1', 'ls missing 2>/dev/null', 'git status', 'git diff --stat',
    ]) assert.equal(decide(command), 'allow', command);
    for (const command of [
      'Get-ChildItem | Out-File out.txt', 'Get-Content a | Set-Content b', 'Remove-Item a.txt', 'iex "ls"', 'Invoke-Expression "ls"', 'find . -delete', 'find . -exec rm {} ;',
      'ls $(rm a)', 'ls `rm a`', 'powershell -EncodedCommand AAAA', 'Get-ChildItem | ForEach-Object { Remove-Item $_ }', 'python -c "print(1)"', 'powershell -File x.ps1',
      '& $tool', 'ls | sh', 'git push', 'git -c core.pager=x log',
    ]) assert.notEqual(decide(command), 'allow', command);
    for (const command of ['echo x > out.txt', 'cat a >> b', 'Get-Content a < b', 'tail -f log.txt', 'rg --pre cmd foo', 'rg --hostname-bin=cmd foo', 'sort -o a a', 'find . -delete', 'ls > a', 'ls 2>err.txt', 'echo "$HOME"', 'ls @(1)']) assert.equal(readOnlyShell(command), false, command);
    for (const command of ['cd src; ls', 'Get-ChildItem; if (Test-Path x) { Get-Content x } else { "no x here" }', 'echo ok 2>&1', 'Write-Output "a > b"', "echo 'a; rm x'"]) assert.equal(readOnlyShell(command), true, command);
    // paths: outside the workspace and credentials never ride the read-only class
    assert.equal(decide('cat ../outside.txt | head', [join(root, '..', 'outside.txt')], true), 'review');
    assert.equal(decide('cd ..; ls', [join(root, '..')], true), 'review');
    assert.equal(decide('cd src; ls', [join(root, 'src')]), 'allow');
    assert.notEqual(decide('cat .env', [join(root, '.env')]), 'allow');
    assert.notEqual(decide('Get-Content ~/.ssh/id_rsa', ['~/.ssh/id_rsa']), 'allow');
    // the default mode is unchanged and danger precedence holds
    assert.notEqual(new PermissionEngine(root, 'default').evaluate(shell('Get-ChildItem | Select-Object Name; Write-Output ok')).decision, 'allow');
    assert.equal(engine.evaluate(shell('rm -rf /')).decision, 'deny');
  } finally {await rm(root, {recursive: true, force: true});}
});

// 2. Approval retries.
const verdict = (decision: 'allow' | 'danger'): ModelTurn => ({stop: 'complete', message: {role: 'assistant', text: JSON.stringify({decision, reason: 'checked'})}, usage: {input: 1, output: 1}});
const unavailable = (status = 503) => new ProviderError('HTTP ' + status, true, 'temporary', {status} as never);
async function guarded(respond: () => Promise<ModelTurn>, signal = new AbortController().signal, retries = 3) {
  const cwd = await sandbox(), questions: string[] = [], waits: string[] = [], records: PersistedRecord[] = [], asked: string[] = [], annotations: unknown[] = [];
  const state = {human: 'deny' as 'deny' | 'allow_once'};
  const engine = new PermissionEngine(cwd, 'auto', undefined, undefined, join(cwd, 'mode.json'));
  const guard = new PermissionGuard(engine, {reviewer: () => ({model: 'm', provider: {respond} as never}), retries: () => retries, persist: (_session, entry) => {records.push(entry);}});
  const context: ActorContext = {sessionId: 's', activityId: 'a', ownerId: 'logox', history: [], signal, reviewMessages: () => [{role: 'user', text: 'do it'}],
    say() {}, report() {}, record: async () => {}, permission: async () => false,
    askPermission: async request => {asked.push(request.kind === 'permission' ? request.reason : ''); return {decision: state.human};},
    autoReviewed: verdict => {annotations.push(verdict);},
    wait: reason => {waits.push(reason); return () => {waits.push('resumed');};},
    ask: async request => {questions.push(request.kind === 'question' ? request.questions[0]!.question : ''); return {status: 'cancelled', reason: 'fixture'};}};
  return {guard, context, questions, waits, records, asked, annotations, cwd, get human() {return state.human;}, set human(value: 'deny' | 'allow_once') {state.human = value;}, cleanup: () => rm(cwd, {recursive: true, force: true})};
}
const reviewed: PermissionTarget = {tool: 'unknown', paths: [], risky: false};

test('retryable approval failures back off and succeed without asking the user', async () => {
  let calls = 0;
  const f = await guarded(async () => {if (++calls < 3) throw unavailable(); return verdict('allow');});
  try {
    assert.equal(await f.guard.authorize(reviewed, {}, f.context), true);
    assert.equal(calls, 3); assert.deepEqual(f.questions, []);
    assert.deepEqual(f.waits.filter(item => item !== 'resumed').every(item => item === 'Waiting for approval'), true);
    assert.ok(f.waits.includes('Waiting for approval'));
  } finally {await f.cleanup();}
});

test('exhausted approval retries fail closed without asking; an invalid verdict is denied after one quick retry', async () => {
  let calls = 0;
  const f = await guarded(async () => {calls++; throw unavailable(429);}, undefined, 1);
  try {
    const result = await f.guard.authorizeDetailed(reviewed, {}, f.context);
    assert.equal(result.allowed, false); assert.match(result.reason!, /temporarily unavailable.*HTTP 429/); assert.match(result.advice!, /retry later/);
    assert.equal(calls, 2); assert.deepEqual(f.questions, []); assert.deepEqual(f.asked, []);
    assert.deepEqual(f.records.map(record => [record.decision, record.source]), [['deny', 'failure']]);
  } finally {await f.cleanup();}
  let invalid = 0;
  const g = await guarded(async () => {invalid++; return {...verdict('allow'), message: {role: 'assistant' as const, text: 'no idea'}};});
  try {
    const result = await g.guard.authorizeDetailed(reviewed, {}, g.context);
    assert.equal(result.allowed, false); assert.match(result.reason!, /could not be confirmed/);
    assert.equal(invalid, 2); assert.deepEqual(g.questions, []); assert.deepEqual(g.asked, []);
  } finally {await g.cleanup();}
});

test('a danger verdict is denied to the actor with guidance and no question', async () => {
  const f = await guarded(async () => verdict('danger'));
  try {
    const result = await f.guard.authorizeDetailed(reviewed, {}, f.context);
    assert.equal(result.allowed, false); assert.match(result.reason!, /^Blocked by the approval model: checked/); assert.match(result.advice!, /AskUserQuestion/);
    assert.deepEqual(f.asked, []); assert.deepEqual(f.annotations, [{decision: 'denied', reason: 'checked'}]);
    assert.deepEqual(f.records.map(record => [record.decision, record.source]), [['deny', 'model']]);
  } finally {await f.cleanup();}
});

test('three consecutive denials send the next review to the human; an allow resets the run; twenty in total send every later review', async () => {
  let answer: 'danger' | 'allow' = 'danger';
  const f = await guarded(async () => verdict(answer));
  try {
    for (let i = 0; i < 3; i++) assert.equal(await f.guard.authorize(reviewed, {n: i}, f.context), false);
    assert.deepEqual(f.asked, []);
    assert.equal(await f.guard.authorize(reviewed, {n: 3}, f.context), false);
    assert.equal(f.asked.length, 1); assert.match(f.asked[0]!, /approval model blocked this: checked/);
    f.human = 'allow_once';
    assert.equal(await f.guard.authorize(reviewed, {n: 4}, f.context), true);
    for (let i = 0; i < 3; i++) assert.equal(await f.guard.authorize(reviewed, {n: 5 + i}, f.context), false);
    assert.equal(f.asked.length, 2);
    answer = 'allow'; assert.equal(await f.guard.authorize(reviewed, {n: 9}, f.context), true); answer = 'danger';
    for (let i = 0; i < 2; i++) assert.equal(await f.guard.authorize(reviewed, {n: 10 + i}, f.context), false);
    assert.equal(f.asked.length, 2);
    // 3 + 3 + 2 = 8 denials so far; alternate with allows so the run never reaches 3 while the total reaches 20.
    for (let i = 0; i < 12; i++) {
      answer = 'danger'; assert.equal(await f.guard.authorize(reviewed, {n: 100 + i}, f.context), false);
      answer = 'allow'; assert.equal(await f.guard.authorize(reviewed, {n: 200 + i}, f.context), true);
    }
    assert.equal(f.asked.length, 2);
    answer = 'danger'; f.human = 'deny';
    assert.equal(await f.guard.authorize(reviewed, {n: 300}, f.context), false);
    assert.equal(f.asked.length, 3);
    assert.ok(f.records.some(record => record.decision === 'paused' && /denial limit reached/.test(record.reason)));
  } finally {await f.cleanup();}
});

test('human denials do not count toward the limits; a fallback nobody can answer is a denial', async () => {
  const f = await guarded(async () => verdict('danger'));
  try {
    f.human = 'deny';
    for (let i = 0; i < 6; i++) await f.guard.authorize(reviewed, {n: i}, f.context);
    assert.equal(f.asked.length, 3);
  } finally {await f.cleanup();}
  const g = await guarded(async () => verdict('danger'));
  try {
    const {askPermission: _asked, ...bare} = g.context, headless: ActorContext = {...bare, permission: async () => false};
    for (let i = 0; i < 4; i++) assert.equal(await g.guard.authorize(reviewed, {n: i}, headless), false);
    assert.deepEqual(g.questions, []);
  } finally {await g.cleanup();}
});

test('static dangers still ask the human directly', async () => {
  const f = await guarded(async () => verdict('allow'));
  try {
    f.human = 'allow_once';
    assert.equal(await f.guard.authorize({tool: 'shell', effect: 'unknown', command: 'rm -rf src', paths: [], risky: false}, {}, f.context), true);
    assert.equal(f.asked.length, 1);
  } finally {await f.cleanup();}
});

test('aborting during the approval backoff stops promptly', async () => {
  const controller = new AbortController();
  const f = await guarded(async () => {throw unavailable();}, controller.signal, 5);
  try {
    const started = Date.now();
    const pending = f.guard.authorize(reviewed, {}, f.context);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending);
    assert.ok(Date.now() - started < 1500);
    assert.deepEqual(f.questions, []);
  } finally {await f.cleanup();}
});

// 4. Persisted records.
test('asks and model verdicts are persisted under the session folder, rule allows are not, and nothing leaves the project data folder', async () => {
  const root = await sandbox(), data = join(root, 'data'), sessions = join(data, 'sessions');
  try {
    await mkdir(data, {recursive: true});
    const engine = new PermissionEngine(join(root, 'project'), 'auto');
    const outside = join(root, 'elsewhere');
    await mkdir(outside, {recursive: true});
    const guard = new PermissionGuard(engine, {reviewer: () => ({model: 'm', provider: {respond: async () => verdict('allow')} as never}), persist: permissionJournal(sessions)});
    const context: ActorContext = {sessionId: 'sess-1', activityId: 'a', ownerId: 'kalon', history: [], signal: new AbortController().signal, reviewMessages: () => [{role: 'user', text: 'go'}],
      say() {}, report() {}, record: async () => {}, permission: async () => false,
      askPermission: async () => ({decision: 'deny', note: 'no thanks'}), ask: async () => ({status: 'cancelled', reason: 'fixture'})};
    await guard.authorize({tool: 'shell', command: '  python  -c\tprocess   tests  ', paths: [], risky: false, effect: 'unknown'}, {}, context);
    await guard.authorize({tool: 'read', paths: ['a.txt'], risky: false, effect: 'read'}, {}, context);
    await guard.authorize({tool: 'shell', command: 'rm -rf src', paths: [], risky: false, effect: 'unknown'}, {}, context);
    const file = join(sessions, 'sess-1', 'permissions.jsonl');
    const raw = await waitFor(() => readFile(file, 'utf8').catch(() => ''), text => text.split('\n').length >= 3, {label: 'permission records'});
    const lines = raw.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(line => [line.owner, line.decision, line.source]), [['kalon', 'allow', 'model'], ['kalon', 'deny', 'user']]);
    assert.deepEqual(lines.map(line => line.target), ['python -c process tests', 'rm -rf src']);
    assert.equal(typeof lines[0].time, 'number'); assert.match(lines[1].reason, /no thanks/);
    assert.deepEqual(await readdir(root), ['data', 'elsewhere']);
    assert.deepEqual(await readdir(data), ['sessions']);
    assert.deepEqual(await readdir(join(sessions, 'sess-1')), ['permissions.jsonl']);
  } finally {await rm(root, {recursive: true, force: true});}
});
