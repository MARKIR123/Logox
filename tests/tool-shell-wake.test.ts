import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeShell} from '../src/tools/ShellTool/ShellTool.js';
import {WakeWatch, wakeProblem, WAKE_EVENT_CHARS, WAKE_EVENT_LINES} from '../src/tools/ShellTool/wake.js';
import {SHELL_DESCRIPTION, WAKE_BROAD_EVENT, WAKE_EXHAUSTED_LINE, WAKE_NOT_BACKGROUND, WAKE_REFUSED_BROAD, WAKE_REFUSED_COMPILE, WAKE_REFUSED_EMPTY, WAKE_REFUSED_LONG} from '../src/tools/ShellTool/prompt.js';
import {executeShellJob} from '../src/tools/ShellJobTool/ShellJobTool.js';
import {killBackgroundJobs, onBackgroundJobEvent, onBackgroundJobWake, startBackgroundProcess, type BackgroundJobEvent, type BackgroundJobWake} from '../src/tools/process.js';
import {createShellJobs} from '../src/app/shell-jobs.js';
import {DIRECTOR_ID} from '../src/runtime/director-id.js';
import {barrier, delegationFixture} from './delegation-fixture.js';
import {waitFor} from './wait-for.js';

const job = {id: 'job-1', logPath: '/tmp/job-1.log'};
function watch(pattern: string) {
  const pushed: string[] = [];
  return {pushed, watch: new WakeWatch(pattern, job, text => pushed.push(text))};
}
async function withClock(body: (tick: (ms: number) => void) => void | Promise<void>) {
  mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  try {await body(ms => mock.timers.tick(ms));} finally {mock.timers.reset();}
}

test('wake validation refuses what is not a narrow regex, each with its fix', () => {
  assert.equal(wakeProblem('Traceback|EADDRINUSE|FATAL', true), undefined);
  assert.equal(wakeProblem('Traceback', false), WAKE_NOT_BACKGROUND);
  assert.equal(wakeProblem('Traceback', undefined), WAKE_NOT_BACKGROUND);
  assert.equal(wakeProblem('(unclosed', true), WAKE_REFUSED_COMPILE);
  assert.equal(wakeProblem('x'.repeat(201), true), WAKE_REFUSED_LONG);
  assert.equal(wakeProblem('x'.repeat(200), true), undefined);
  for (const empty of ['', '^$', 'a*', '(?:error)?', 'x|']) assert.equal(wakeProblem(empty, true), WAKE_REFUSED_EMPTY, empty);
  for (const broad of ['.', '.+', '\\w+', '\\d', '[a-z]', '\\s|\\d|e|o']) assert.equal(wakeProblem(broad, true), WAKE_REFUSED_BROAD, broad);
  for (const text of [WAKE_NOT_BACKGROUND, WAKE_REFUSED_LONG, WAKE_REFUSED_COMPILE, WAKE_REFUSED_EMPTY, WAKE_REFUSED_BROAD]) assert.match(text, /^wake refused: .*[.]$/);
});

test('Shell refuses a bad wake before starting anything and a wake without run_in_background', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-wake-'));
  try {
    const foreground = await executeShell({command: 'echo hi', wake: 'ERR'}, cwd);
    assert.deepEqual([foreground.text, foreground.isError], [WAKE_NOT_BACKGROUND, true]);
    const broad = await executeShell({command: 'echo hi', run_in_background: true, wake: '.'}, cwd);
    assert.deepEqual([broad.text, broad.isError], [WAKE_REFUSED_BROAD, true]);
    const plain = await executeShell({command: 'echo hi', wake: '  '}, cwd);
    assert.match(plain.text, /^Exit code: 0/, 'a blank wake is read as absent');
  } finally {await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}
});

test('the Shell description tells when to use wake and its limits', () => {
  assert.match(SHELL_DESCRIPTION, /wake \(background only, a regex\) pushes only matching output lines, at most 3 events per job/);
  assert.match(SHELL_DESCRIPTION, /never progress, metrics or training logs/);
});

test('matches within 2 s coalesce into one event and identical lines collapse to xN', async () => {
  await withClock(tick => {
    const {pushed, watch: w} = watch('ERROR');
    w.feed('ok\nERROR disk full\nERROR disk full\n');
    tick(1_000);
    w.feed('ERROR disk full\nERROR other\nprogress 5%\n');
    assert.equal(pushed.length, 0);
    tick(999);
    assert.equal(pushed.length, 0);
    tick(1);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0], '[Background job job-1: wake match /ERROR/]\nERROR disk full ×3\nERROR other');
    assert.equal(w.summary().matches, 4);
    tick(10_000);
    assert.equal(pushed.length, 1, 'nothing else is pushed without a new match');
  });
});

test('lines that do not match are never pushed, partial lines wait for their newline, ANSI is ignored', async () => {
  await withClock(tick => {
    const {pushed, watch: w} = watch('^FATAL');
    w.feed('Epoch 1/10 loss=0.9\nStep 12/50');
    w.feed('00\n\u001b[31mFAT');
    w.feed('AL: boom\u001b[0m\r\nEpoch 2/10\n');
    tick(2_000);
    assert.deepEqual(pushed, ['[Background job job-1: wake match /^FATAL/]\nFATAL: boom']);
    const second = watch('x');
    second.watch.feed('Epoch 2\nStep 3\nCompiling\n');
    tick(60_000);
    assert.deepEqual(second.pushed, []);
  });
});

test('the end of the job flushes the open window and its unfinished last line', async () => {
  await withClock(() => {
    const {pushed, watch: w} = watch('Traceback');
    w.feed('Traceback (most recent call last)');
    assert.equal(pushed.length, 0);
    w.end();
    assert.deepEqual(pushed, ['[Background job job-1: wake match /Traceback/]\nTraceback (most recent call last)']);
  });
});

test('one event is capped by lines and characters and points at the output file for the rest', async () => {
  await withClock(tick => {
    const {pushed, watch: w} = watch('bad');
    w.feed(Array.from({length: 15}, (_, i) => `bad line ${i}`).join('\n') + '\n');
    tick(2_000);
    const body = pushed[0]!.split('\n');
    assert.equal(body.length, 1 + WAKE_EVENT_LINES + 1);
    assert.equal(body.at(-1), '… 5 more matching lines in /tmp/job-1.log');

    const long = watch('bad');
    long.watch.feed(Array.from({length: 8}, (_, i) => `bad ${i} ` + 'y'.repeat(280)).join('\n') + '\n');
    tick(2_000);
    assert.ok(long.pushed[0]!.length < WAKE_EVENT_CHARS + 200, 'the body stays near the character cap');
    assert.match(long.pushed[0]!, /… \d+ more matching lines in \/tmp\/job-1\.log$/);
  });
});

test('after the third event pushing is off and the last event says so', async () => {
  await withClock(tick => {
    const {pushed, watch: w} = watch('ERROR');
    for (let i = 1; i <= 3; i++) {w.feed(`ERROR ${i}\n`); tick(2_000); tick(10_000);}
    assert.equal(pushed.length, 3);
    assert.ok(!pushed[0]!.includes(WAKE_EXHAUSTED_LINE) && !pushed[1]!.includes(WAKE_EXHAUSTED_LINE));
    assert.ok(pushed[2]!.endsWith('\n' + WAKE_EXHAUSTED_LINE));
    w.feed('ERROR 4\nERROR 5\n'); tick(5_000); w.end();
    assert.equal(pushed.length, 3);
    assert.deepEqual({...w.summary(), pattern: undefined}, {pattern: undefined, matches: 3, events: 3, state: 'exhausted'});
  });
});

test('more than 20 matching lines within 60 s turn pushing off with one static event', async () => {
  await withClock(tick => {
    const {pushed, watch: w} = watch('GET');
    for (let i = 0; i < 20; i++) w.feed(`GET /page/${i} 200\n`);
    assert.equal(pushed.length, 0, 'twenty lines are still inside the rate');
    w.feed('GET /page/20 200\n');
    assert.deepEqual(pushed, [WAKE_BROAD_EVENT('job-1')]);
    tick(5_000); w.feed('GET /more 200\n'); tick(5_000); w.end();
    assert.equal(pushed.length, 1, 'the buffered lines are dropped and nothing follows');
    assert.equal(w.summary().state, 'broad');

    // Lines spread over more than a minute stay below the rate.
    const slow = watch('GET');
    for (let i = 0; i < 25; i++) {slow.watch.feed(`GET /slow/${i}\n`); tick(3_100);}
    assert.equal(slow.watch.summary().state === 'broad', false);
  });
});

test('a stopped watch pushes nothing, not even its open window', async () => {
  await withClock(tick => {
    const {pushed, watch: w} = watch('ERROR');
    w.feed('ERROR a\n'); w.stop(); tick(5_000); w.feed('ERROR b\n'); w.end(); tick(5_000);
    assert.deepEqual(pushed, []);
  });
});

const node = process.execPath;
async function gated(cwd: string, session: string, script: string, metadata: Record<string, unknown>) {
  const code = `const fs = require('node:fs');\n${script}\nconst t = setInterval(() => {if (fs.existsSync('release')) {clearInterval(t); process.exitCode = 0;}}, 20);`;
  return startBackgroundProcess(node, ['-e', code], cwd, {sessionId: session, logFile: join(cwd, 'job.log'), ...metadata} as never, 10);
}
const wakes = (session: string) => {
  const items: BackgroundJobWake[] = [], stop = onBackgroundJobWake(session, wake => {items.push(wake);});
  return {items, stop};
};

test('a real job pushes only the matching lines, and its end notice carries the watch line', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-wake-'));
  const session = 'wake-real', {items, stop} = wakes(session);
  const exits: BackgroundJobEvent[] = [], stopExits = onBackgroundJobEvent(session, event => {exits.push(event);});
  const notices: string[] = [];
  const jobs = createShellJobs({sessionId: session, nameOf: id => id, closed: () => false, deliverToTask: async () => false, notifyDirector: async text => {notices.push(text);}});
  try {
    const started = await gated(cwd, session, `for (let i = 1; i <= 30; i++) console.log('Step ' + i + '/30');\nconsole.error('EADDRINUSE: port 3000');`, {ownerId: DIRECTOR_ID, activityId: 'a1', wake: 'EADDRINUSE|Traceback'});
    await waitFor(() => items.length, count => count === 1, {label: 'one wake event', timeoutMs: 10_000});
    assert.equal(items[0]!.text, `[Background job ${started.id}: wake match /EADDRINUSE|Traceback/]\nEADDRINUSE: port 3000`);
    await writeFile(join(cwd, 'release'), '');
    await waitFor(() => notices.find(text => text.includes('exited with code')), found => !!found, {label: 'exit notice'});
    const ended = notices.find(text => text.includes('exited with code'))!;
    assert.match(ended, /\nWake watch: 1 matching line, 1 event pushed\.\n/);
    assert.equal(items.length, 1, 'the 30 progress lines were never pushed');
    assert.equal(notices.filter(text => text.includes('wake match')).length, 1, 'the idle Director got the wake event');
    assert.ok(exits.length >= 1);
    const read = await executeShellJob({id: started.id, wait: true}, session);
    assert.match(read.text, /Wake watch: 1 matching line, 1 event pushed\./);
  } finally {jobs.dispose(); stop(); stopExits(); killBackgroundJobs(undefined, session); await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}
});

test('stopping the job stops its watch', {timeout: 20_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-wake-'));
  const session = 'wake-stop', {items, stop} = wakes(session);
  try {
    const started = await gated(cwd, session, `setTimeout(() => console.log('ERROR late'), 400);`, {ownerId: 'techne', activityId: 'a1', wake: 'ERROR'});
    assert.ok(started.watch);
    await executeShellJob({id: started.id, stop: true}, session);
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.equal(items.length, 0);
    assert.equal(started.watch!.summary().state, 'stopped');
  } finally {stop(); killBackgroundJobs(undefined, session); await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}
});

test('a wake event reaches a running owner at its next step and ends a ShellJob wait', {timeout: 30_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-wake-'));
  const gate = barrier();
  const seen: {waited?: string | undefined; pending?: boolean | undefined; drained?: string | undefined} = {};
  const fixture = await delegationFixture(async (_prompt, context) => {
    const started = await gated(cwd, 's', `setTimeout(() => console.log('FATAL: out of memory'), 150);`, {ownerId: context.ownerId, activityId: context.activityId, wake: 'FATAL'});
    seen.waited = (await executeShellJob({id: started.id, wait: 'unlimited'}, 's', context)).text;
    seen.pending = context.hasPendingInbox?.();
    seen.drained = (await context.drainInbox?.() ?? []).map(message => message.text).join('\n');
    await gate.promise;
  });
  const jobs = createShellJobs({sessionId: 's', nameOf: id => id, closed: () => false,
    deliverToTask: (owner, activity, text, summary) => fixture.ensemble.injectTaskMessage(owner, text, 'runtime', summary, 'queue', {activityId: activity}),
    notifyDirector: (text, source) => fixture.services.notifyDirector(text, source), storeFor: (owner, text, source) => fixture.services.storeFor(owner, text, source)});
  try {
    const handle = fixture.ensemble.dispatch('techne', 'serve');
    await waitFor(() => seen.drained, drained => drained !== undefined, {label: 'owner read the wake event', timeoutMs: 15_000});
    assert.match(seen.waited!, /still running \(incoming message\)/, 'the wait ends for the event while the job keeps running');
    assert.equal(seen.pending, true);
    assert.match(seen.drained!, /\[Background job job-\d+: wake match \/FATAL\/\]\nFATAL: out of memory/);
    gate.resolve(); await handle.done;
  } finally {gate.resolve(); jobs.dispose(); killBackgroundJobs(undefined, 's'); await fixture.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}
});

test('an idle companion is not woken: the event is stored for when it next works', {timeout: 30_000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-wake-'));
  const ran: string[] = [];
  const fixture = await delegationFixture(async (_prompt, context) => {ran.push(context.ownerId);});
  const jobs = createShellJobs({sessionId: 's', nameOf: id => id, closed: () => false,
    deliverToTask: (owner, activity, text, summary) => fixture.ensemble.injectTaskMessage(owner, text, 'runtime', summary, 'queue', {activityId: activity}),
    notifyDirector: (text, source) => fixture.services.notifyDirector(text, source), storeFor: (owner, text, source) => fixture.services.storeFor(owner, text, source)});
  try {
    await gated(cwd, 's', `setTimeout(() => console.log('Traceback: boom'), 100);`, {ownerId: 'techne', activityId: 'finished-activity', wake: 'Traceback'});
    const stored = await waitFor(async () => (await fixture.journal.loadDeliveries?.('s') ?? []).filter(item => item.text.includes('Traceback: boom')), items => items.length === 1, {label: 'stored event', timeoutMs: 15_000});
    assert.equal(stored[0]!.ownerId, 'techne');
    assert.equal(stored[0]!.status, 'pending');
    assert.equal(stored[0]!.passive, undefined, 'the event is not a passive note');
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(ran, [], 'nobody was started');
    assert.equal(fixture.store.getSnapshot().activities.length, 0);
  } finally {jobs.dispose(); killBackgroundJobs(undefined, 's'); await fixture.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}
});

test('an idle Director is woken once for several wake events', {timeout: 30_000}, async () => {
  const gate = barrier();
  const woken: string[] = [];
  const fixture = await delegationFixture(async (_prompt, context) => {woken.push(context.ownerId); await gate.promise;});
  const jobs = createShellJobs({sessionId: 's', nameOf: id => id, closed: () => false,
    deliverToTask: (owner, activity, text, summary) => fixture.ensemble.injectTaskMessage(owner, text, 'runtime', summary, 'queue', {activityId: activity}),
    notifyDirector: (text, source) => fixture.services.notifyDirector(text, source), storeFor: (owner, text, source) => fixture.services.storeFor(owner, text, source)});
  const cwd = await mkdtemp(join(tmpdir(), 'logox-wake-'));
  try {
    for (const n of [1, 2]) await gated(cwd, 's', `console.log('ERROR number ${n}');`, {ownerId: DIRECTOR_ID, activityId: 'old', wake: 'ERROR', logFile: join(cwd, `j${n}.log`)});
    await waitFor(() => woken.length, count => count >= 1, {label: 'Director woken', timeoutMs: 15_000});
    await waitFor(async () => (await fixture.journal.loadDeliveries?.('s') ?? []).filter(item => item.text.includes('wake match')).length, count => count === 2, {label: 'both events queued'});
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(woken, [DIRECTOR_ID], 'one wake carries both events');
    gate.resolve();
  } finally {gate.resolve(); jobs.dispose(); killBackgroundJobs(undefined, 's'); await fixture.close(); await rm(cwd, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});}
});
