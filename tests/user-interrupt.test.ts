import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createTestApplication as createApplication, waitForSnapshot} from './runtime-fixture.js';
import {stopNotice} from '../src/actors/ensemble.js';
import {loadConfig} from '../src/config/config.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {ProcessStoppedError, USER_STOP_REASON, killActiveProcess, runProcess} from '../src/tools/process.js';
import {executeShell} from '../src/tools/ShellTool/ShellTool.js';
import {SHELL_CUT_SHORT_LINE, SHELL_STOPPED_BY_USER} from '../src/tools/ShellTool/prompt.js';
import {DIRECTOR_INTERRUPTED_TOOL_TEXT, USER_INTERRUPTED_TOOL_TEXT, USER_INTERRUPT_MARKER, directorStopMarker, userInterruptMarkerWithWorking} from '../src/prompts/runtime/interruption.js';
import {deliberateStopLabel, summarizeRound} from '../src/context/contracts.js';
import {createRuntimeContextMessage} from '../src/runtime/context-updates.js';
import {repairToolResults} from '../src/runtime/messages.js';
import {palette} from '../src/tui/appearance/theme.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {toolFixture, rowText} from './tool-fixture.js';

const node = process.execPath;
const chatter = 'process.stdout.write("partial-out\\n"); process.stderr.write("partial-err\\n"); setInterval(() => {}, 1000)';

test('a stopped process rejects with a typed error that keeps its partial output', {timeout: 10000}, async () => {
  const pending = runProcess(node, ['-e', chatter], process.cwd(), new AbortController().signal, 60_000, 64_000, undefined, undefined, {toolId: 'stop-1'});
  await delay(1200);
  assert.equal(killActiveProcess('stop-1', USER_STOP_REASON, 'user'), true);
  const error = await pending.then(() => undefined, caught => caught);
  assert.ok(error instanceof ProcessStoppedError);
  assert.equal(error.message, 'Stopped by user');
  assert.equal(error.by, 'user');
  assert.match(error.stdout, /partial-out/);
  assert.match(error.stderr, /partial-err/);
});

test('Shell stopped by the user returns the static notice plus the partial output; other kills keep their text', {timeout: 15000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-stop-'));
  const file = join(dir, 'chatter.js');
  await writeFile(file, chatter);
  const command = process.platform === 'win32' ? `& '${node}' '${file}'` : `'${node}' '${file}'`;
  const start = (by: string) => executeShell({command}, process.cwd(), new AbortController().signal, {toolId: 'sh-' + by}).then(value => ({value}), error => ({error}));
  const [userRun, directorRun, systemRun] = [start('user'), start('director'), start('system')];
  await delay(3500);
  killActiveProcess('sh-user', USER_STOP_REASON, 'user');
  killActiveProcess('sh-director', 'Wrong directory', 'director');
  killActiveProcess('sh-system', 'Terminated by timeout test', 'system');
  const [user, director, other] = await Promise.all([userRun, directorRun, systemRun]);
  assert.ok('value' in user);
  assert.equal(user.value.isError, true);
  assert.ok(user.value.text.startsWith(SHELL_STOPPED_BY_USER + '\n\n' + SHELL_CUT_SHORT_LINE + '\n'));
  assert.equal(SHELL_STOPPED_BY_USER, 'Stopped by user.\nThe user stopped this command while it was running; partial output is below.\nDo not rerun it on your own. Continue with what you have, or ask the user if you need the full run.');
  assert.match(user.value.text, /partial-out/);
  assert.match(user.value.text, /Stderr:\n[\s\S]*partial-err/);
  assert.ok('value' in director);
  assert.match(director.value.text, /^Stopped by Director\.[\s\S]*Reason given: Wrong directory[\s\S]*partial-out/);
  assert.ok('error' in other);
  assert.equal((other.error as Error).message, 'Terminated by timeout test');
  await rm(dir, {recursive: true, force: true});
});

test('the Shell card shows a user stop as a muted reason with the partial output, never error red', () => {
  const text = SHELL_STOPPED_BY_USER + '\n\n' + SHELL_CUT_SHORT_LINE + '\npartial-out\n\nStderr:\npartial-err';
  const card = toolFixture('Shell', {command: 'npm run dev'}, text, 'failed', 0, {command: {state: 'stopped', by: 'user', outputStart: text.indexOf('partial-out')}});
  const folded = card.rows({[card.id]: false}).find(row => row.messageId === card.id)!;
  assert.ok(!rowText(folded).includes('Stopped'), 'the title row carries no reason');
  const rows = card.rows();
  const header = rows.find(row => row.messageId === card.id)!;
  // Folded, the reason is the corner; open (the default), it is in the header.
  const reason = card.rows({[card.id]: false}).find(row => row.messageId === card.id + '-fault')!.segments!.find(segment => segment.text === 'Cancelled')!;
  assert.equal(header.segments!.find(segment => segment.text === 'Cancelled')?.color, palette.muted);
  assert.ok(reason, rowText(header));
  assert.equal(reason.color, palette.muted);
  assert.ok(!header.segments!.some(segment => segment.color === palette.error && segment.text.trim()), 'no error-coloured text in the header');
  assert.ok(!rowText(header).includes('Error'));
  assert.ok(rows.some(row => row.text.includes('partial-out')), rows.map(row => row.text).join('|'));
  assert.ok(!rows.some(row => row.text.includes('The user stopped this command')), 'the instruction to the model is not shown on the card');
});

function scripted(turns: Array<ModelTurn | ((request: ModelRequest) => ModelTurn)>, seen: ModelRequest[] = []): Provider {
  return {async respond(request) {
    seen.push(request);
    const next = turns.shift() ?? (seen.length > 2 ? done() : undefined);
    assert.ok(next, 'unexpected extra model request');
    return typeof next === 'function' ? next(request) : next;
  }};
}
const writeTurn = (): ModelTurn => ({stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [
  {id: 'w1', name: 'write', arguments: JSON.stringify({file_path: 'x.txt', content: 'x'})},
  {id: 'r2', name: 'read', arguments: JSON.stringify({file_path: 'x.txt'})}]}});
const done = (): ModelTurn => ({stop: 'complete', message: {role: 'assistant', text: 'ok'}});

async function fixture(provider: Provider) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-interrupt-'));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072}}, {}, cwd, cwd);
  const app = await createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'test', config, provider});
  return {cwd, app, async cleanup() {await app.close(); await rm(cwd, {recursive: true, force: true});}};
}
const markers = (request: ModelRequest) => request.messages.filter(message => message.role === 'context' && message.kind === 'interruption');

test('Esc on a round: user-specific tool texts and exactly one [Interrupted by user] marker on the next request', {timeout: 20000}, async () => {
  const seen: ModelRequest[] = [];
  const f = await fixture(scripted([writeTurn(), done()], seen));
  try {
    const first = f.app.ensemble.dispatch('logox', 'write it');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    first.cancel();
    await first.done;
    const entries = await f.app.journal.load('test', 'logox');
    const tools = entries.filter(entry => entry.role === 'tool');
    assert.deepEqual(tools.map(entry => entry.text), [USER_INTERRUPTED_TOOL_TEXT, USER_INTERRUPTED_TOOL_TEXT]);
    const marker = entries.filter(entry => entry.message?.role === 'context' && entry.message.kind === 'interruption');
    assert.equal(marker.length, 1);
    assert.ok(marker[0]!.text.startsWith('[Interrupted by user]'));
    assert.equal(marker[0]!.text, USER_INTERRUPT_MARKER);
    assert.equal(f.app.store.activities.get('test', first.activityId)?.stopReason, 'cancelled_by_user');
    await f.app.ensemble.dispatch('logox', 'continue').done;
    const next = seen.at(-1)!;
    assert.equal(markers(next).length, 1);
    const index = next.messages.findIndex(message => message.role === 'context' && message.kind === 'interruption');
    assert.equal(next.messages[index]!.text, USER_INTERRUPT_MARKER);
    assert.equal(next.messages.at(-1)!.text, 'continue');
    assert.ok(index < next.messages.length - 1, 'the marker precedes the next user message');
    const rounds = await f.app.journal.rounds('test', 'logox', await f.app.journal.load('test', 'logox'));
    assert.equal(rounds.find(round => round.activityId === first.activityId)?.summary.title, 'Interrupted by user');
  } finally {await f.cleanup();}
});

test('Director stopping an actor tells the actor "Stopped by Director" with the reason', {timeout: 20000}, async () => {
  const seen: ModelRequest[] = [];
  const f = await fixture(scripted([writeTurn(), done()], seen));
  try {
    const first = f.app.ensemble.dispatch('techne', 'write it');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    assert.equal(f.app.ensemble.cancelActor('techne', 'activity', undefined, 'Wrong approach, use the adapter').success, true);
    await first.done;
    const entries = await f.app.journal.load('test', 'techne');
    assert.deepEqual(entries.filter(entry => entry.role === 'tool').map(entry => entry.text), [DIRECTOR_INTERRUPTED_TOOL_TEXT, DIRECTOR_INTERRUPTED_TOOL_TEXT]);
    const marker = entries.filter(entry => entry.message?.role === 'context' && entry.message.kind === 'interruption');
    assert.equal(marker.length, 1);
    assert.equal(marker[0]!.text, directorStopMarker('Wrong approach, use the adapter'));
    assert.ok(marker[0]!.text.startsWith('[Stopped by Director]'));
    assert.ok(!marker[0]!.text.includes('Interrupted by user'));
    await f.app.ensemble.dispatch('techne', 'next').done;
    assert.equal(markers(seen[1]!).length, 1);
  } finally {await f.cleanup();}
});

test('recovery wording for crashed runs is unchanged and only deliberate stops relabel the round', () => {
  const call = {id: 'c1', name: 'Shell', arguments: '{}'};
  const repaired = repairToolResults([{role: 'assistant', text: '', toolCalls: [call]}]);
  assert.equal(repaired[0]!.text, 'The previous run was interrupted and this tool has no complete result. Re-check the current state before deciding the next step.');
  assert.equal(summarizeRound([{role: 'user', text: 'go'}], 'cancelled').title, 'Interrupted; follow-up work needs checking');
  assert.equal(deliberateStopLabel([]), undefined);
  const marker = createRuntimeContextMessage('interruption', USER_INTERRUPT_MARKER, {by: 'user'});
  assert.equal(deliberateStopLabel([marker]), 'Interrupted by user');
  assert.equal(summarizeRound([{role: 'user', text: 'go'}, marker], 'cancelled').title, 'Interrupted by user');
});

test('the marker is a hidden ledger note: no timeline row live or after the session is restored', {timeout: 20000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-interrupt-'));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072}}, {}, cwd, cwd);
  const open = () => createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'test', config, provider: scripted([writeTurn()])});
  const first = await open();
  try {
    const handle = first.ensemble.dispatch('logox', 'write it');
    await waitForSnapshot(first.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    handle.cancel();
    await handle.done;
    assert.ok(!first.store.getSnapshot().messages.some(message => message.text.includes('[Interrupted by user]')), 'live timeline');
    await first.close();
    const second = await open();
    try {
      const messages = second.store.getSnapshot().messages;
      assert.ok(messages.some(message => message.text === 'write it'), 'the session was restored');
      assert.ok(!messages.some(message => message.text.includes('Interrupted by user]')), 'restored timeline');
    } finally {await second.close();}
  } finally {await first.close().catch(() => {}); await rm(cwd, {recursive: true, force: true});}
});

test('stopping Logox while companions keep working: the marker names them, and a plain Esc keeps the standard marker', {timeout: 20000}, async () => {
  const f = await fixture(scripted([writeTurn(), done()]));
  try {
    f.app.store.activities.create({sessionId: 'test', activityId: 'kalon-1', ownerId: 'kalon', kind: 'actor', title: 'Polish', stage: 'Working',
      detail: '', status: 'running', inputKind: 'director'});
    const first = f.app.ensemble.dispatch('logox', 'write it');
    await waitForSnapshot(f.app.store, snapshot => snapshot.interactions.some(item => item.status === 'pending'));
    f.app.cancel(first.activityId);
    await first.done;
    const entries = await f.app.journal.load('test', 'logox');
    const marker = entries.filter(entry => entry.message?.role === 'context' && entry.message.kind === 'interruption');
    assert.equal(marker.length, 1);
    assert.equal(marker[0]!.text, userInterruptMarkerWithWorking(['Kalon']));
    assert.ok(marker[0]!.text.startsWith('[Interrupted by user]') && marker[0]!.text.includes('Kalon'));
    assert.equal(stopNotice('user', undefined, 'x')?.text, USER_INTERRUPT_MARKER);
  } finally {await f.cleanup();}
});

test('closing immediately after recalling active and queued inputs waits for both exclusions', {timeout: 20000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-close-recall-'));
  try {
    const config = await loadConfig(cwd, {provider: {model: 'test', context_window: 131072}}, {}, cwd, cwd);
    const open = (provider: Provider) => createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'test', config, provider});
    let started!: () => void;
    const entered = new Promise<void>(resolve => {started = resolve;});
    const first = await open({async respond(_request, _onDelta, signal) {
      started();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
      signal.throwIfAborted();
      return done();
    }});
    const active = first.ensemble.dispatch('logox', 'recall active');
    await entered;
    const queued = first.ensemble.dispatch('logox', 'recall queued');
    for (const handle of [queued, active]) first.cancel(handle.activityId, {recall: true});
    await first.close(); // Deliberately don't wait for either task to settle before closing.
    const second = await open(scripted([]));
    try {
      const ids = new Set([active.activityId, queued.activityId]);
      assert.ok(!(await second.journal.activeTasks('test')).some(t => ids.has(t.activityId)));
      assert.ok(!(await second.journal.load('test', 'logox')).some(e => e.activityId && ids.has(e.activityId)));
      assert.ok(!second.store.getSnapshot().messages.some(m => m.text.includes('recall ')));
    } finally {await second.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});

test('recalling an input with {recall: true} erases every trace from live store and restored session; non-recallable stop stays', {timeout: 20000}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-recall-'));
  const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'test', context_window: 131072}}, {}, cwd, cwd);
  let releasePending!: () => void;
  let pendingEntered!: () => void;
  const entered = new Promise<void>(resolve => {pendingEntered = resolve;});
  let calls = 0;
  const provider: Provider = {
    async respond(_request, _onDelta, signal) {
      calls++;
      if (calls === 1) return done();
      if (calls === 2) {
        pendingEntered();
        await new Promise<void>((resolve, reject) => {
          releasePending = resolve;
          signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), {name: 'AbortError'})), {once: true});
        });
        return done();
      }
      return writeTurn();
    },
  };
  const open = (p: Provider) => createApplication({cwd, resourceOptions: {home: cwd, boundary: cwd}, sessionId: 'test', config, provider: p});
  const first = await open(provider);
  try {
    await first.ensemble.dispatch('logox', 'earlier work').done;
    const recalled = first.ensemble.dispatch('logox', 'typo prompt');
    await entered;
    first.cancel(recalled.activityId, {recall: true});
    await recalled.done;
    const liveSnap = first.store.getSnapshot();
    assert.ok(!liveSnap.activities.some(a => a.activityId === recalled.activityId), 'live store drops recalled activity');
    assert.ok(!liveSnap.messages.some(m => m.activityId === recalled.activityId || m.text.includes('typo prompt')), 'live store drops recalled messages');
    assert.ok(!liveSnap.messages.some(m => m.text === 'Task stopped.'), 'live store emits no stop system event for recalled input');
    assert.ok(liveSnap.messages.some(m => m.text === 'earlier work'), 'earlier round remains intact');
    const liveRows = buildStageRows(liveSnap, 'test', 'logox', 120, {}, null).map(r => r.text).join('\n');
    assert.ok(!liveRows.includes('typo prompt'), 'live timeline hides recalled prompt');
    assert.ok(!liveRows.includes('Stopped by user'), 'live timeline has no stop row for recalled prompt');

    // A normal non-recallable stop still preserves its message and stop state.
    const normal = first.ensemble.dispatch('logox', 'keep stopped');
    await waitForSnapshot(first.store, s => s.interactions.some(i => i.status === 'pending'));
    first.cancel(normal.activityId);
    await normal.done;
    assert.equal(first.store.activities.get('test', normal.activityId)?.status, 'cancelled');
    assert.ok(first.store.getSnapshot().messages.some(m => m.activityId === normal.activityId && m.text === 'keep stopped'));
    await first.close();

    // Restore into a fresh application and verify zero trace of the recalled activity on disk or in restored store.
    const second = await open(scripted([]));
    try {
      const restored = second.store.getSnapshot();
      assert.ok(!restored.activities.some(a => a.activityId === recalled.activityId), 'restored store has no recalled activity');
      assert.ok(!restored.messages.some(m => m.activityId === recalled.activityId || m.text.includes('typo prompt')), 'restored store has no recalled messages');
      assert.ok(restored.messages.some(m => m.text === 'earlier work'), 'restored store keeps earlier round');
      assert.ok(restored.messages.some(m => m.text === 'keep stopped'), 'restored store keeps non-recalled stopped round');
      const ledger = await second.journal.load('test', 'logox');
      assert.ok(!ledger.some(e => e.activityId === recalled.activityId || e.text.includes('typo prompt')), 'restored ledger hides recalled entries');
      assert.ok(ledger.some(e => e.text === 'earlier work'), 'restored ledger keeps earlier entries');
      const tasks = await second.journal.activeTasks('test');
      assert.ok(!tasks.some(t => t.activityId === recalled.activityId), 'tasks.json drops recalled activity');
      const events = await second.journal.systemEvents('test');
      assert.ok(!events.some(e => e.activityId === recalled.activityId), 'events.json drops recalled activity');
    } finally {await second.close();}
  } finally {releasePending?.(); await first.close().catch(() => {}); await rm(cwd, {recursive: true, force: true});}
});
