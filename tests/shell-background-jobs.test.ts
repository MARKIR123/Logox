import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RuntimeStore} from '../src/runtime/store.js';
import {Ensemble} from '../src/actors/ensemble.js';
import {Journal} from '../src/store/journal.js';
import {executeShell, isSleep, leadingSleepSeconds, shellSchema} from '../src/tools/ShellTool/ShellTool.js';
import {SHELL_SLEEP_REFUSED} from '../src/tools/ShellTool/prompt.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {palette} from '../src/tui/appearance/theme.js';
import {executeShellJob, shellJobSchema} from '../src/tools/ShellJobTool/ShellJobTool.js';
import {jobEndedNotice, jobStalledNotice, lastLines} from '../src/tools/ShellJobTool/prompt.js';
import {LOG_MAX_BYTES, LOG_KEEP_BYTES, waitForBackgroundJob, backgroundTuning, killBackgroundJobs, listBackgroundJobs, looksInteractive, onBackgroundJobEvent, startBackgroundProcess, stopBackgroundJob,
  type BackgroundJobEvent, type JobMetadata} from '../src/tools/process.js';
import {createShellJobs} from '../src/app/shell-jobs.js';
import {loadConfig} from '../src/config/config.js';
import {createSessionApplication} from '../src/application.js';
import {ProjectHost} from '../src/project-host.js';
import {waitFor} from './wait-for.js';

const node = process.platform === 'win32' ? `& '${process.execPath}'` : `'${process.execPath}'`;
const alive = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};
const shellArgs = (command: string): [string, string[]] => process.platform === 'win32'
  ? ['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]] : ['/bin/sh', ['-c', command]];

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-jobs-'));
  let counter = 0;
  const script = async (code: string) => {const name = `s${++counter}.js`; await writeFile(join(cwd, name), code); return node + ' ' + name;};
  return {cwd, script, cleanup: async (...sessions: string[]) => {for (const session of sessions) killBackgroundJobs(undefined, session); await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}};
}
async function start(command: string, cwd: string, metadata: JobMetadata) {
  const [exe, args] = shellArgs(command);
  return startBackgroundProcess(exe, args, cwd, metadata, 50);
}
const collect = (sessionId: string) => {
  const events: BackgroundJobEvent[] = [];
  const stop = onBackgroundJobEvent(sessionId, event => {events.push(event);});
  return {events, stop};
};

async function startGated(cwd: string, sessionId: string, output: string, logFile?: string) {
  const script = `const fs = require('node:fs');\n${output}\n`
    + `const timer = setInterval(() => {if (fs.existsSync('release')) {clearInterval(timer); process.exitCode = 0;}}, 20);`;
  return startBackgroundProcess(process.execPath, ['-e', script], cwd, {...(logFile ? {logFile} : {}), sessionId}, 10);
}

test('ShellJob unlimited wait blocks until exit, returns the last 40 lines and suppresses the routed notice', {timeout: 20_000}, async () => {
  const f = await fixture(), session = 'wait-exit', logFile = join(f.cwd, 'job.log');
  const notices: string[] = [];
  const jobs = createShellJobs({sessionId: session, nameOf: id => id, closed: () => false,
    deliverToTask: async () => false, notifyDirector: async text => {notices.push(text);}});
  try {
    const job = await startGated(f.cwd, session, `for (let i = 1; i <= 50; i++) console.log('row ' + i);`, logFile);
    let returned = false;
    const waiting = executeShellJob({id: job.id, wait: 'unlimited'}, session).then(result => {returned = true; return result;});
    await waitFor(() => job.tail, text => text.includes('row 50'), {label: 'job has printed its output'});
    assert.equal(returned, false);
    await writeFile(join(f.cwd, 'release'), '');
    const result = await waiting;
    assert.match(result.text, /exited with code 0\.\nRun time: \d+s/);
    assert.ok(result.text.includes(logFile));
    assert.match(result.text, /Last output:\nrow 11\n/);
    assert.match(result.text, /row 50$/);
    assert.deepEqual(notices, []);
    assert.equal(jobs.undelivered(), 0);
    assert.deepEqual(await executeShellJob({id: job.id, wait: true}, session), result, 'an ended job returns immediately');
  } finally {jobs.dispose(); await f.cleanup(session);}
});

test('ShellJob wait limit returns the last 20 lines and releases the claim', {timeout: 20_000}, async () => {
  const f = await fixture(), session = 'wait-limit', {events, stop} = collect(session);
  try {
    const job = await startGated(f.cwd, session, `for (let i = 1; i <= 25; i++) console.log('row ' + i);`);
    await waitFor(() => job.tail, text => text.includes('row 25'), {label: 'job has printed its output'});
    const result = await executeShellJob({id: job.id, wait: '40ms'}, session);
    assert.match(result.text, /still running \(wait limit\)\.\nRun time: \d+s/);
    assert.match(result.text, /Last output:\nrow 6\n/);
    assert.equal(result.text.split('\n').filter(line => line.startsWith('row ')).length, 20);
    await writeFile(join(f.cwd, 'release'), '');
    await waitFor(() => events[0]?.kind, kind => kind === 'exit', {label: 'exit notice after wait limit'});
  } finally {stop(); await f.cleanup(session);}
});

test('ShellJob wait returns on a pending actor message without taking it from the inbox', {timeout: 20_000}, async () => {
  const f = await fixture(), session = 'wait-inbox';
  const directory = await mkdtemp(join(tmpdir(), 'logox-jobs-j-'));
  const job = await startGated(f.cwd, session, '');
  const {events, stop} = collect(session);
  let started!: () => void;
  const ready = new Promise<void>(resolve => {started = resolve;});
  let result = '', drained: readonly {text: string}[] = [];
  const ensemble = new Ensemble(session, new RuntimeStore(), new Journal(directory), async (_prompt, context) => {
    const waiting = executeShellJob({id: job.id, wait: 'unlimited'}, session, context);
    started();
    result = (await waiting).text;
    assert.equal(context.hasPendingInbox?.(), true);
    drained = await context.drainInbox?.() ?? [];
  });
  try {
    const handle = ensemble.dispatch('techne', 'wait for job');
    await ready;
    assert.equal(await ensemble.injectTaskMessage('techne', 'continue with the new input', 'runtime', 'New input'), true);
    await handle.done;
    assert.match(result, /still running \(incoming message\)/);
    assert.match(drained[0]?.text ?? '', /continue with the new input/);
    await writeFile(join(f.cwd, 'release'), '');
    await waitFor(() => events[0]?.kind, kind => kind === 'exit', {label: 'exit notice after incoming message'});
  } finally {stop(); await ensemble.close(); await f.cleanup(session); await rm(directory, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}
});

test('aborting ShellJob wait leaves the process running and restores the exit notice', {timeout: 20_000}, async () => {
  const f = await fixture(), session = 'wait-abort', {events, stop} = collect(session);
  try {
    const job = await startGated(f.cwd, session, '');
    const controller = new AbortController();
    const waiting = executeShellJob({id: job.id, wait: true}, session, {signal: controller.signal, hasPendingInbox: () => false});
    controller.abort(new Error('wait cancelled by caller'));
    await assert.rejects(waiting, /wait cancelled by caller/);
    assert.equal(job.exitCode, undefined);
    assert.ok(alive(job.pid));
    await writeFile(join(f.cwd, 'release'), '');
    await waitFor(() => events[0]?.kind, kind => kind === 'exit', {label: 'exit notice after cancellation'});
  } finally {stop(); await f.cleanup(session);}
});

test('ShellJob wait reports a stall once and the later exit still sends its notice', {timeout: 20_000}, async () => {
  const f = await fixture(), session = 'wait-stall', {events, stop} = collect(session);
  const original = {...backgroundTuning};
  Object.assign(backgroundTuning, {stallMs: 100, stallCheckMs: 20});
  try {
    const job = await startGated(f.cwd, session, `console.log('Continue? [y/n]');`);
    const result = await executeShellJob({id: job.id, wait: 'unlimited'}, session);
    assert.match(result.text, /probably waiting for input/);
    assert.match(result.text, /Continue\? \[y\/n\]/);
    assert.equal(events.length, 0);
    await writeFile(join(f.cwd, 'release'), '');
    await waitFor(() => events[0]?.kind, kind => kind === 'exit', {label: 'exit notice after stall'});
  } finally {Object.assign(backgroundTuning, original); stop(); await f.cleanup(session);}
});

test('ShellJob rejects malformed waits and a combined stop and wait', () => {
  for (const args of [{wait: '0s'}, {wait: '90'}, {wait: 'none'}, {wait: false}, {wait: 'unlimited', stop: true}]) {
    assert.equal(shellJobSchema.safeParse({id: 'job-1', ...args}).success, false);
  }
  for (const wait of ['unlimited', '90s', '10m', '2h', true]) assert.equal(shellJobSchema.safeParse({id: 'job-1', wait}).success, true);
});

test('a background job outlives the companion activity that started it', {timeout: 20_000}, async () => {
  const f = await fixture(), directory = await mkdtemp(join(tmpdir(), 'logox-jobs-j-'));
  try {
    const store = new RuntimeStore();
    let pid = 0;
    const ensemble = new Ensemble('s-live', store, new Journal(directory), async (_prompt, context) => {
      const job = await start(await f.script('setInterval(() => {}, 1000);'), f.cwd, {sessionId: 's-live', activityId: context.activityId, ownerId: context.ownerId, toolId: 'c1'});
      pid = job.pid;
      context.say('started');
    });
    await ensemble.dispatch('techne', 'train').done;
    assert.ok(pid > 0);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(alive(pid), 'the job is still running after its activity settled');
    assert.equal(listBackgroundJobs('s-live').filter(job => job.exitCode === undefined).length, 1);
    await ensemble.close();
    await waitFor(() => alive(pid), running => !running, {label: 'session close kills the job'});
  } finally {await f.cleanup('s-live'); await rm(directory, {recursive: true, force: true});}
});

test('the exit notice goes into the starting actor\'s task while it is still open', {timeout: 20_000}, async () => {
  const f = await fixture(), directory = await mkdtemp(join(tmpdir(), 'logox-jobs-j-'));
  try {
    const store = new RuntimeStore();
    let release!: () => void;
    const parked = new Promise<void>(resolve => {release = resolve;});
    let started!: () => void;
    const ready = new Promise<void>(resolve => {started = resolve;});
    const ensemble = new Ensemble('s-open', store, new Journal(directory), async (_prompt, context) => {
      await start(await f.script("console.log('training done'); setTimeout(() => process.exit(0), 300);"), f.cwd, {sessionId: 's-open', activityId: context.activityId, ownerId: context.ownerId, toolId: 'c1'});
      started();
      await parked;
      context.say('continued');
    });
    const director: string[] = [];
    const jobs = createShellJobs({sessionId: 's-open', nameOf: id => id.toUpperCase(), closed: () => false,
      deliverToTask: (owner, activity, text, summary, notice) => ensemble.injectTaskMessage(owner, text, 'runtime', summary, 'queue', {activityId: activity, notice}),
      notifyDirector: async text => {director.push(text);}});
    const handle = ensemble.dispatch('techne', 'train');
    await ready;
    await waitFor(() => store.getSnapshot().messages.filter(message => message.text?.includes('[Background job job-')).length, count => count === 1, {label: 'notice in the open task'});
    const notice = store.getSnapshot().messages.find(message => message.text?.includes('[Background job job-'))!;
    assert.match(notice.text!, /exited with code 0/);
    assert.match(notice.text!, /training done/);
    assert.match(notice.notice!.label, /^Shell · job-\d+ exited 0$/);
    assert.equal(notice.notice!.launchId, 'c1');
    assert.ok(notice.notice!.jobId && notice.text.includes(notice.notice!.jobId));
    assert.doesNotMatch(notice.text!, /Message from runtime/);
    assert.equal(director.length, 0, 'an open task gets it, the Director does not');
    release();
    await handle.done;
    assert.equal(store.getSnapshot().messages.filter(m => m.notice?.kind === 'shell').length, 1);
    jobs.dispose();
    await ensemble.close();
  } finally {await f.cleanup('s-open'); await rm(directory, {recursive: true, force: true});}
});

test('the exit notice goes to the Director when the task has ended, once, naming the actor', {timeout: 20_000}, async () => {
  const f = await fixture();
  const session = 's-ended';
  const sent: {text: string; source: string; notice?: {kind: string; label: string} | undefined}[] = [], tasks: string[] = [];
  const jobs = createShellJobs({sessionId: session, nameOf: id => id === 'techne' ? 'Techne' : id, closed: () => false,
    deliverToTask: async (_owner, _activity, text) => {tasks.push(text); return false;},
    notifyDirector: async (text, source, notice) => {sent.push({text, source, notice});}});
  try {
    await start(await f.script("console.log('done'); setTimeout(() => process.exit(2), 200);"), f.cwd, {sessionId: session, activityId: 'a1', ownerId: 'techne', toolId: 'c1'});
    await waitFor(() => sent.length, count => count >= 1, {label: 'director notice'});
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(sent.length, 1, 'delivered exactly once');
    assert.equal(sent[0]!.source, 'techne');
    assert.equal(sent[0]!.notice?.kind, 'shell'); assert.match(sent[0]!.notice!.label, /^Shell · job-\d+ failed \(exit [12]\)$/);
    assert.match(sent[0]!.text, /failed with exit code [12]/);
    assert.match(sent[0]!.text, /Started by: Techne \(techne\)/);
    assert.match(sent[0]!.text, /task that started it has ended/);
    assert.equal(tasks.length, 1, 'the task was tried first');
    assert.equal(jobs.running(), 0);
  } finally {jobs.dispose(); await f.cleanup(session);}
});

test('a ShellJob stop by the owner suppresses the exit notice; a closing session delivers nothing', {timeout: 20_000}, async () => {
  const f = await fixture();
  const session = 's-stop', {events, stop} = collect(session);
  try {
    const job = await start(await f.script('console.log(process.pid); setTimeout(() => {}, 15000);'), f.cwd, {sessionId: session, activityId: 'a1', ownerId: 'techne'});
    const child = await waitFor(() => Number(job.unread.trim()), pid => pid > 0);
    assert.ok(alive(child));
    const result = await executeShellJob({id: job.id, stop: true}, session);
    assert.match(result.text, /stopp/);
    assert.equal(result.isError, false, result.text);
    await waitFor(() => alive(child), running => !running, {label: 'actual shell child exits'});
    await waitFor(() => alive(job.pid), running => !running);
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal(events.length, 0);

    const closing: string[] = [];
    let closed = false;
    const jobs = createShellJobs({sessionId: session, nameOf: id => id, closed: () => closed, deliverToTask: async (_o, _a, text) => {closing.push(text); return true;}, notifyDirector: async text => {closing.push(text);}});
    await start(await f.script('setTimeout(() => process.exit(0), 300);'), f.cwd, {sessionId: session, activityId: 'a1', ownerId: 'techne'});
    closed = true;
    await new Promise(resolve => setTimeout(resolve, 1800));
    assert.equal(closing.length, 0);
    jobs.dispose();
  } finally {stop(); await f.cleanup(session);}
});

test('the log file holds the whole output while the notice carries only the last lines', {timeout: 30_000}, async () => {
  const f = await fixture();
  const session = 's-log', {events, stop} = collect(session), logFile = join(f.cwd, 'logs', 'job.log');
  try {
    const command = await f.script("for (let i = 1; i <= 6000; i++) console.log('line ' + i + ' ' + 'x'.repeat(20));");
    const job = await start(command, f.cwd, {sessionId: session, activityId: 'a1', ownerId: 'techne', logFile});
    await waitFor(() => events.length, count => count === 1, {label: 'exit event'});
    const log = await readFile(logFile, 'utf8');
    assert.match(log, /^line 1 /);
    assert.match(log, /line 6000 /);
    assert.equal(log.split('\n').filter(line => line.startsWith('line ')).length, 6000);
    assert.ok(job.unread.length <= 32_000, 'unread output stays bounded');
    const tail = lastLines(job.tail);
    assert.equal(tail.split('\n').length, 40);
    const notice = jobEndedNotice({id: job.id, command: job.command, starter: 'Techne', runMs: 65_000, exitCode: 0, tail, logPath: logFile, audience: 'owner'});
    assert.ok(notice.includes(logFile));
    assert.match(notice, /Run time: 1m 5s/);
    assert.match(notice, /Continue your task/);
  } finally {stop(); await f.cleanup(session);}
});

test('a foreground command that outlives the threshold moves to the background in place', {timeout: 30_000}, async () => {
  const f = await fixture();
  const session = 's-auto', {events, stop} = collect(session), logFile = join(f.cwd, 'auto.log');
  try {
    const command = await f.script("console.log('first'); setTimeout(() => {console.log('last'); process.exit(0);}, 2500);");
    const metadata = {sessionId: session, activityId: 'a1', toolId: 'call-auto', ownerId: 'techne', logFile};
    const started = Date.now();
    const result = await executeShell(shellSchema.parse({command, timeout: 600}), f.cwd, new AbortController().signal, metadata, 700);
    assert.ok(Date.now() - started < 2300, 'returned at the threshold, not at the end');
    assert.equal(result.isError, false);
    const id = /moved to background job (job-\d+) \(pid (\d+)\)/.exec(result.text);
    assert.ok(id, result.text);
    assert.match(result.text, /Read once with ShellJob and omit wait to confirm startup\. Wait only for jobs that finish\./);
    assert.match(result.text, /first/);
    assert.ok(alive(Number(id[2])));
    await waitFor(() => events.length, count => count === 1, {label: 'exit notice after auto-background'});
    assert.equal(events[0]!.job.autoBackgrounded, true);
    assert.equal(events[0]!.job.exitCode, 0);
    assert.match(await readFile(logFile, 'utf8'), /first[\s\S]*last/);
    assert.match((await executeShellJob({id: id[1]!}, session)).text, /exited with code 0/);
  } finally {stop(); await f.cleanup(session);}
});

test('foreground Unix Shell returns when a background descendant still holds its output pipes', {skip: process.platform === 'win32'}, async () => {
  const f = await fixture();
  try {
    for (const command of ['sleep 4 &', 'nohup sleep 4 &']) {
      const result = await executeShell({command, timeout: 1}, f.cwd);
      assert.deepEqual({text: result.text, isError: result.isError, code: result.facts?.command?.exitCode}, {code: 0, text: 'Exit code: 0\n', isError: false}, command);
    }
    const compound = 'cd . && nohup sleep 4 >/dev/null 2>&1 & printf ready; printf warning >&2; exit 7';
    const result = await executeShell({command: compound, timeout: 1}, f.cwd, undefined, undefined, 400);
    assert.deepEqual({text: result.text, isError: result.isError, code: result.facts?.command?.exitCode}, {code: 7, text: 'Exit code: 7\nready\nStderr:\nwarning', isError: true});
  } finally {await f.cleanup();}
});

test('sleep is never auto-backgrounded, 0 disables it, and a shorter timeout still wins', {timeout: 30_000}, async () => {
  const f = await fixture();
  const session = 's-exempt';
  try {
    assert.ok(isSleep('sleep 30') && isSleep('  Start-Sleep -Seconds 5') && isSleep('& sleep 1'));
    assert.ok(!isSleep('sleeper.sh') && !isSleep('python train.py') && !isSleep('echo sleep'));
    const metadata = {sessionId: session, activityId: 'a1', ownerId: 'techne'};
    const sleepCommand = process.platform === 'win32' ? 'Start-Sleep -Seconds 2' : 'sleep 2';
    await assert.rejects(executeShell(shellSchema.parse({command: sleepCommand, timeout: 0.7}), f.cwd, new AbortController().signal, metadata, 200), /timed out/);
    assert.equal(listBackgroundJobs(session).length, 0, 'no job was created');

    const slow = await f.script("setTimeout(() => {console.log('end'); process.exit(0);}, 1200);");
    const plain = await executeShell(shellSchema.parse({command: slow, timeout: 600}), f.cwd, new AbortController().signal, metadata, 0);
    assert.match(plain.text, /Exit code: 0/);
    assert.equal(listBackgroundJobs(session).length, 0, '0 never backgrounds');

    await assert.rejects(executeShell(shellSchema.parse({command: await f.script('setInterval(() => {}, 1000);'), timeout: 0.7}), f.cwd, new AbortController().signal, metadata, 5000), /timed out/);
    assert.equal(listBackgroundJobs(session).length, 0, 'a timeout below the threshold kills the command as before');
  } finally {await f.cleanup(session);}
});

test('a job waiting at an interactive prompt is reported once; a merely slow one stays quiet', {timeout: 30_000}, async () => {
  const f = await fixture();
  const session = 's-stall', {events, stop} = collect(session);
  const saved = {...backgroundTuning};
  Object.assign(backgroundTuning, {stallMs: 400, stallCheckMs: 50});
  try {
    const stuck = await start(await f.script("process.stdout.write('Overwrite config? (y/n) '); setInterval(() => {}, 1000);"), f.cwd, {sessionId: session, activityId: 'a1', ownerId: 'techne'});
    const slow = await start(await f.script("console.log('epoch 1 of 90'); setInterval(() => {}, 1000);"), f.cwd, {sessionId: session, activityId: 'a1', ownerId: 'techne'});
    await waitFor(() => events.filter(event => event.kind === 'stall').length, count => count === 1, {label: 'stall event'});
    await new Promise(resolve => setTimeout(resolve, 1000));
    const stalls = events.filter(event => event.kind === 'stall');
    assert.equal(stalls.length, 1, 'once per job');
    assert.equal(stalls[0]!.job.id, stuck.id);
    assert.ok(!events.some(event => event.job.id === slow.id));
    const text = jobStalledNotice({id: stuck.id, command: stuck.command, starter: 'Techne', runMs: 1000, exitCode: undefined, tail: lastLines(stuck.tail), logPath: undefined, audience: 'director'});
    assert.match(text, /probably waiting for input/);
    assert.match(text, /stop: true/);
  } finally {Object.assign(backgroundTuning, saved); stop(); await f.cleanup(session);}
});

test('looksInteractive recognises prompts and not ordinary output', () => {
  for (const line of ['Proceed (y/n)', 'Install? [Y/n]', 'Are you sure (yes/no)', 'Press Enter to continue', 'Press any key', 'Continue?', 'Overwrite? ', 'Do you want to install the package?', 'Would you like to proceed?'])
    assert.equal(looksInteractive('output\n' + line), true, line);
  for (const line of ['epoch 3 of 90', 'Downloading... 40%', 'Why did this fail?', 'compiled successfully', ''])
    assert.equal(looksInteractive('output\n' + line), false, line);
});

test('Windows stop covers descendants born during shutdown and releases their working directory', {skip: process.platform !== 'win32', timeout: 30_000}, async () => {
  const f = await fixture(), session = 's-tree';
  try {
    // The PowerShell command starts a child while the stop request is in flight.
    // The child expires independently if the implementation misses it.
    const command = await f.script('console.log(process.pid); setTimeout(() => {}, 6500);');
    const job = await start(`[Console]::WriteLine('ready'); [Threading.Thread]::Sleep(750); ${command}`, f.cwd, {sessionId: session});
    await waitFor(() => job.unread, text => text.includes('ready'));
    stopBackgroundJob(job.id, session);
    assert.equal(await waitForBackgroundJob(job, 10_000), 'exit');
    const pid = Number(job.unread.split(/\s+/)[1]);
    if (pid) assert.equal(alive(pid), false, 'child still running after stop');
    await rm(f.cwd, {recursive: true});
  } finally {await f.cleanup(session);}
});

test('Windows stop reaches a command behind the headless relay, whose shell ends together with it', {skip: process.platform !== 'win32', timeout: 30_000}, async () => {
  const f = await fixture(), session = 's-relay';
  let pid = 0;
  try {
    const command = await f.script('console.log(process.pid); setInterval(() => {}, 1000);');
    const job = await start(command, f.cwd, {sessionId: session, detachedOutput: true, logFile: join(f.cwd, 'job.log')});
    pid = Number(await waitFor(() => {job.refreshOutput?.(); return job.unread;}, text => /\d+\s/.test(text)));
    assert.ok(alive(pid));
    stopBackgroundJob(job.id, session);
    assert.equal(await waitForBackgroundJob(job, 10_000), 'exit');
    assert.equal(alive(pid), false, 'the command outlived its stopped job');
    assert.equal(job.stopError, undefined);
  } finally {
    if (pid && alive(pid)) process.kill(pid);
    await f.cleanup(session);
  }
});

test('a user Stop of the activity still kills its jobs, without a notice; other activities and sessions keep theirs', {timeout: 20_000}, async () => {
  const f = await fixture();
  const {events, stop} = collect('s-user');
  try {
    const sleeper = await f.script('setInterval(() => {}, 1000);');
    const a = await start(sleeper, f.cwd, {sessionId: 's-user', activityId: 'act-1', ownerId: 'techne', toolId: 'c1'});
    const b = await start(sleeper, f.cwd, {sessionId: 's-user', activityId: 'act-2', ownerId: 'kalon', toolId: 'c2'});
    const other = await start(sleeper, f.cwd, {sessionId: 's-other', activityId: 'act-1', ownerId: 'techne', toolId: 'c1'});
    assert.equal(killBackgroundJobs('act-1', 's-user'), 1);
    await waitFor(() => alive(a.pid), running => !running);
    assert.ok(alive(b.pid) && alive(other.pid));
    assert.equal(killBackgroundJobs(undefined, 's-user'), 1, 'session close kills what is left of the session');
    await waitFor(() => alive(b.pid), running => !running);
    assert.ok(alive(other.pid), 'another session is untouched');
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal(events.length, 0, 'deliberate kills send no notice');
    assert.equal(stopBackgroundJob(other.id, 's-other')?.stopped, true);
  } finally {stop(); await f.cleanup('s-user', 's-other');}
});

test('foreground sleeps over 2s are refused across forms, short sleeps and background jobs still run, and timeline shows one muted row', {timeout: 30_000}, async () => {
  const f = await fixture();
  const session = 's-sleep-refuse';
  const metadata = {sessionId: session, activityId: 'a1', ownerId: 'logox'};
  try {
    // Leading sleep forms over 2s are refused immediately with the concise single-line guidance.
    for (const command of [
      'Start-Sleep -Seconds 30',
      'Start-Sleep -Seconds 30; Get-ChildItem',
      'Start-Sleep -s 5',
      'Start-Sleep -Milliseconds 3500',
      'Start-Sleep 10',
      'sleep 30',
      'sleep 5 && ls',
      'sleep 1m',
      '& sleep 2.5',
      'timeout /t 10',
      'timeout /T 5 /NOBREAK',
      'timeout.exe /nobreak /t 15 && echo hi',
    ]) {
      const res = await executeShell(shellSchema.parse({command}), f.cwd, new AbortController().signal, metadata, 0);
      assert.equal(res.isError, true, command);
      assert.equal(res.disposition, 'skipped', command);
      assert.equal(res.text, SHELL_SLEEP_REFUSED, command);
      assert.ok(!res.text.includes('\n'), 'single concise line');
    }

    // Non-sleep commands (including Unix `timeout 30 cmd` without `/t`) are never parsed as sleep.
    assert.equal(leadingSleepSeconds('timeout 30 echo ok'), undefined);
    assert.equal(leadingSleepSeconds('echo Start-Sleep -Seconds 30'), undefined);
    assert.equal(leadingSleepSeconds('sleeper.sh 30'), undefined);

    // Short sleeps (<= 2s) still execute normally in the foreground.
    const shortCmd = process.platform === 'win32' ? 'Start-Sleep -Milliseconds 100; Write-Output short-ok' : 'sleep 0.1 && echo short-ok';
    const shortRes = await executeShell(shellSchema.parse({command: shortCmd}), f.cwd, new AbortController().signal, metadata, 0);
    assert.equal(shortRes.isError, false, shortRes.text);
    assert.match(shortRes.text, /short-ok/);

    // A sleep inside a background job is unaffected by the foreground sleep refusal.
    const bgCmd = process.platform === 'win32' ? 'Start-Sleep -Seconds 3; Write-Output bg-ok' : 'sleep 3 && echo bg-ok';
    const bgRes = await executeShell(shellSchema.parse({command: bgCmd, run_in_background: true}), f.cwd, new AbortController().signal, metadata, 0);
    assert.equal(bgRes.isError, false, bgRes.text);
    assert.match(bgRes.text, /Background job /);
    assert.equal(listBackgroundJobs(session).length, 1);

    // Timeline renders the refused call as a single muted row, never a red error card.
    const store = new RuntimeStore();
    store.activities.create({sessionId: session, activityId: 'a1', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
    store.message(session, 'user', 'user', 'Go.', {activityId: 'a1', inputKind: 'human'});
    const steps = new Steps(store, {sessionId: session, activityId: 'a1', ownerId: 'logox'});
    const callId = steps.tool({id: 'sl1', name: 'Shell', arguments: JSON.stringify({command: 'Start-Sleep -Seconds 30; Get-ChildItem', description: 'Wait for actors'})});
    steps.start(callId);
    steps.finish(callId, 'failed', 'Shell\n' + SHELL_SLEEP_REFUSED, 'skipped', undefined, undefined, {command: {state: 'skipped', sleepRefused: true}});
    const rows = buildStageRows(store.getSnapshot(), session, 'logox', 140, {[callId]: true}, null);
    const callRows = rows.filter(row => row.messageId === callId || (row.messageId.startsWith(callId + '-') && row.messageId !== callId + '-who'));
    assert.equal(callRows.length, 2, 'the title row and its one muted corner, even if fold toggled');
    assert.match((callRows[1]!.displayText ?? callRows[1]!.text), /⎿ Refused · Sleep refused/);
    assert.ok(callRows.every(row => row.segments!.every(s => s.color !== palette.error)), 'muted rows, zero red error segments');
  } finally {await f.cleanup(session);}
});

test('a live log read drains the batch and exit preserves the latest bytes across asynchronous truncation', async () => {
  const f = await fixture(), sessionId = 'large-log', file = join(f.cwd, 'job.log');
  const jobs = createShellJobs({sessionId, nameOf: id => id, closed: () => false,
    deliverToTask: async () => false, notifyDirector: async () => {}});
  try {
    const job = await startGated(f.cwd, sessionId, `process.stdout.write('x'.repeat(${LOG_MAX_BYTES + 1}) + 'last line\\n');`, file);
    await waitFor(() => job.tail, tail => tail.endsWith('last line\n'), {label: 'log tail'});
    const log = (await jobs.log(job.id))!;
    assert.match(log, /^\[earlier output dropped/);
    assert.ok(log.endsWith('last line\n'));
    assert.ok(log.length >= LOG_KEEP_BYTES && log.length < LOG_MAX_BYTES);
    await writeFile(join(f.cwd, 'release'), '');
    assert.equal(await waitForBackgroundJob(job, 5000), 'exit');
    assert.equal(await readFile(file, 'utf8'), log);
  } finally {jobs.dispose(); await f.cleanup(sessionId);}
});

test('session close still runs pendingWrites and plans, usage and systems flushes when background job drain times out or ensemble.close rejects', {timeout: 20_000}, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-close-flush-')));
  const saved = {...backgroundTuning};
  let host: ProjectHost | undefined;
  let job: Awaited<ReturnType<typeof startBackgroundProcess>> | undefined;
  try {
    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
    host = await ProjectHost.open({cwd, config, env: {}, interactive: false, resourceOptions: {home: cwd, boundary: cwd},
      provider: {async respond() {return {stop: 'complete', message: {role: 'assistant', text: 'Done'}};}}}, createSessionApplication);
    const app = await host.createSession({sessionId: 'stuck-job', sessionCommand: async () => false, beforeTask: async () => {}, isPersistent: () => true, interactive: false});
    let checkpointFinished = false;
    const originalCheckpoint = app.journal.checkpoint.bind(app.journal);
    app.journal.checkpoint = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 60));
      await originalCheckpoint(...args);
      checkpointFinished = true;
    };
    const plansFlush = t.mock.method(app.plans, 'flush');
    const usageFlush = t.mock.method(host.usage, 'flush');
    app.ensemble.restoreQueued([{activityId: 'q1', ownerId: 'techne', batchId: 'b1', prompt: 'Queued work', source: 'logox', status: 'queued', time: Date.now()}], {interrupted: new Map(), ended: new Map()});
    job = await startBackgroundProcess(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], cwd, {sessionId: 'stuck-job', ownerId: 'logox'}, 25);
    backgroundTuning.closeDrainMs = 0;

    await app.close();

    assert.equal(checkpointFinished, true, 'pendingWrites still finish after background job drain timeout');
    assert.ok(plansFlush.mock.callCount() >= 1, 'plans.flush runs');
    assert.ok(usageFlush.mock.callCount() >= 1, 'usage.flush runs');
    const events = await host.journal.systemEvents('stuck-job');
    assert.ok(events.some(event => event.text.includes('Background job did not exit')), 'non-exiting job warning is flushed to events.json');

    await waitForBackgroundJob(job, 5000);
    job = undefined;

    // Even if a shutdown step in SessionApplication.close rejects directly, all downstream flushes still execute.
    const app2 = await host.createSession({sessionId: 'reject-close', sessionCommand: async () => false, beforeTask: async () => {}, isPersistent: () => true, interactive: false});
    const plansFlush2 = t.mock.method(app2.plans, 'flush');
    const usageFlushBefore = usageFlush.mock.callCount();
    app2.systemNotice('survives close error', 'task_notice');
    t.mock.method(app2.ensemble, 'close', async () => {throw new Error('ensemble close failed');});

    await assert.rejects(app2.close(), /ensemble close failed/);
    assert.ok(plansFlush2.mock.callCount() >= 1, 'plans.flush runs despite rejection');
    assert.ok(usageFlush.mock.callCount() > usageFlushBefore, 'usage.flush runs despite rejection');
    assert.ok((await host.journal.systemEvents('reject-close')).some(event => event.text.includes('survives close error')), 'systems.flush runs despite rejection');
  } finally {
    Object.assign(backgroundTuning, saved);
    if (job) {
      killBackgroundJobs(undefined, 'stuck-job');
      await waitForBackgroundJob(job, 5000).catch(() => {});
    }
    await host?.close().catch(() => {});
    await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  }
});
