import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {act} from 'react';
import {loadConfig} from '../src/config/config.js';
import type {ModelRequest, ModelTurn} from '../src/runtime/messages.js';
import {App} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {useClassicStyle, createTestApplication, waitForSnapshot} from './runtime-fixture.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

class Input extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref(): this {return this;}
  unref(): this {return this;}
}

const gate = () => {let resolve!: () => void; const promise = new Promise<void>(r => {resolve = r;}); return {promise, resolve};};
const done = (text = 'Done.'): ModelTurn => ({message: {role: 'assistant', text}, stop: 'complete'});
const label = (): ModelTurn => ({message: {role: 'assistant', text: '', toolCalls: [{id: 'c1', name: 'Read', arguments: '{"file_path":"missing.txt"}'}]}, stop: 'tools'});

async function createRig(respond: (request: ModelRequest) => Promise<ModelTurn> = async () => done(), columns = 120, rows = 28,
  wrapSubmit?: (submit: Awaited<ReturnType<typeof createTestApplication>>['submit']) => Awaited<ReturnType<typeof createTestApplication>>['submit']) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-mention-window-'));
  await useClassicStyle(cwd);
  const config = await loadConfig(cwd, {provider: {model: 'fixture', context_window: 131072}, permissions: {mode: 'creative'}}, {}, cwd, cwd);
  const app = await createTestApplication({cwd, config, sessionId: 's', provider: {respond}, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json')});
  const onSubmit = wrapSubmit ? wrapSubmit(app.submit) : app.submit;
  const input = new Input(), output = new TerminalScreen();
  output.columns = columns; output.rows = rows;
  let instance!: ReturnType<typeof renderTerminal>;
  await act(async () => {
    instance = renderTerminal(
      <App projectRoot={process.cwd()} stage store={app.store} plans={app.plans} sessionId={app.sessionId} surfaces={app.surfaces}
        getCommandContext={app.commandContext} getActors={() => app.actors.list()} getStatus={app.status}
        statusbar={app.statusbar} onSubmit={onSubmit} onSendPending={app.sendPendingNow}
        onDiscardPending={app.discardPending} onCancel={app.cancel} onClose={app.close}/>,
      {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100},
    );
  });
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const key = async (value: string) => {await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 25);}); await flush();};
  const type = async (value: string) => {await key(value);};
  const screen = () => output.lines.join('\n');
  const statusLine = () => output.lines[rows - 2] ?? '';
  const composerLine = () => output.lines.findLast(line => line.startsWith('❯')) ?? '';
  const idle = (minActivities = 0) => waitForSnapshot(app.store, s => s.activities.length >= minActivities && !app.ensemble.isBusy() && !s.pending.length && s.activities.every(a => ['completed', 'failed', 'cancelled'].includes(a.status)));
  const close = async () => {
    await act(async () => {await app.close(); instance.unmount();});
    await instance.waitUntilExit();
    input.destroy(); output.destroy();
    await rm(cwd, {recursive: true, force: true});
  };
  await flush();
  return {cwd, app, input, output, flush, key, type, screen, statusLine, composerLine, idle, close};
}

test('@kalon switches to Kalon window, clears composer, keeps composer focus, and preserves sidebar state', {timeout: 15000}, async () => {
  const rig = await createRig();
  try {
    // Seed one message so the welcome splash is dismissed and the docked sidebar is visible.
    await act(async () => {rig.app.store.message(rig.app.sessionId, 'logox', 'assistant', 'Ready.');});
    await rig.flush();
    // Open the sidebar first to confirm switching via @kalon keeps sidebar state consistent.
    await rig.key('\x02'); // Ctrl+B opens sidebar
    await waitFor(rig.screen, text => text.includes('No team activity yet'), {label: 'sidebar opens'});
    await rig.key('\x1b'); // Esc returns focus to composer while keeping sidebar docked

    await rig.type('@kalon');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: 'switched to Kalon window'});
    assert.equal(rig.app.store.getSnapshot().activities.length, 0, 'bare @kalon sends no task');
    assert.equal(rig.app.store.getSnapshot().messages.filter(m => m.role === 'user').length, 0, 'bare @kalon records no user message');
    assert.match(rig.composerLine().trimEnd(), /^❯\s*⛶?$/, 'composer is cleared');
    assert.ok(rig.screen().includes('No team activity yet'), 'sidebar stays open across @kalon switch');

    // Focus stays in the composer: typing goes straight into Kalon's composer.
    await rig.type('draft check');
    assert.ok(rig.composerLine().includes('draft check'), 'focus stayed in composer after @kalon');
    // Returning to Logox confirms the submitted @kalon draft was cleared there too.
    await rig.key('\x1b'); // Esc in actor window returns to Logox
    await waitFor(rig.statusLine, line => line.includes('Logox'), {label: 'back in Logox window'});
    assert.match(rig.composerLine().trimEnd(), /^❯\s*⛶?$/, 'Logox composer has no leftover @kalon');
  } finally {await rig.close();}
});

test('mixed-case mentions switch on one Enter and preserve the body across CJK and separator boundaries', {timeout: 15000}, async () => {
  const rig = await createRig();
  try {
    await rig.type('@Kalon');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: 'bare mixed-case switch'});
    assert.equal(rig.app.store.getSnapshot().activities.length, 0);
    const cases = [
      ['@Kalon hello', 'hello'], ['@kalon你好', '你好'], ['@kalon，帮我看看', '帮我看看'],
      ['@kalon: hi', 'hi'], ['@KALON：  看看，保留标点', '看看，保留标点'],
    ] as const;
    for (const [i, [input, body]] of cases.entries()) {
      await rig.key('\x1b');
      await waitFor(rig.statusLine, line => line.includes('Logox'), {label: 'back in Logox'});
      await rig.type(input);
      await rig.key('\r');
      await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: input});
      await act(async () => {await rig.idle(i + 1);});
      const messages = rig.app.store.getSnapshot().messages.filter(m => m.role === 'user');
      assert.equal(messages.length, i + 1);
      const last = messages.at(-1)!;
      assert.deepEqual([last.ownerId, last.source, last.text], ['kalon', 'direct', body]);
    }
  } finally {await rig.close();}
});

test('@kalon <text> switches to Kalon and produces the identical record and timeline presentation as typing in Kalon window', {timeout: 15000}, async () => {
  const requests: ModelRequest[] = [];
  const rig = await createRig(async req => {requests.push(req); return done('Pelican drawn.');});
  try {
    // 1. From Logox's window, use `@kalon draw a pelican`.
    await rig.type('@kalon draw a pelican');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: 'switched to Kalon window'});
    await act(async () => {await rig.idle(1);});
    await rig.flush();
    assert.ok(rig.screen().includes('draw a pelican'), 'Kalon timeline shows the message');
    assert.ok(rig.screen().includes('You'), 'Kalon timeline attributes message to the human');
    assert.ok(!rig.screen().includes('Assignment'), 'never presented as a Director dispatch');

    // 2. While already in Kalon's window, type `draw a second pelican` directly.
    await rig.type('draw a second pelican');
    await rig.key('\r');
    await act(async () => {await rig.idle(2);});
    await rig.flush();

    const snap = rig.app.store.getSnapshot();
    const kalonActivities = snap.activities.filter(a => a.ownerId === 'kalon');
    assert.equal(kalonActivities.length, 2);
    const [viaMention, viaDirect] = kalonActivities;
    assert.equal(viaMention!.kind, viaDirect!.kind);
    assert.equal(viaMention!.inputKind, 'human');
    assert.equal(viaDirect!.inputKind, 'human');
    assert.equal(viaMention!.parentActivityId, undefined);
    assert.equal(viaDirect!.parentActivityId, undefined);

    const kalonUserMsgs = snap.messages.filter(m => m.ownerId === 'kalon' && m.role === 'user');
    assert.equal(kalonUserMsgs.length, 2);
    assert.equal(kalonUserMsgs[0]!.text, 'draw a pelican');
    assert.equal(kalonUserMsgs[0]!.source, kalonUserMsgs[1]!.source);
    assert.equal(kalonUserMsgs[0]!.source, 'direct');
    assert.equal(kalonUserMsgs[0]!.inputKind, kalonUserMsgs[1]!.inputKind);
    assert.equal(kalonUserMsgs[0]!.inputKind, 'human');

    // Model received plain human user message (no Director assignment wrapper).
    const firstUser = requests[0]!.messages.find(m => m.role === 'user' && m.text.includes('draw a pelican'));
    const secondUser = requests[1]!.messages.find(m => m.role === 'user' && m.text.includes('draw a second pelican'));
    assert.equal(firstUser?.text, 'draw a pelican');
    assert.equal(secondUser?.text, 'draw a second pelican');

    // Journal entries match in provenance.
    const ledger = (await rig.app.journal.load('s', 'kalon')).filter(e => e.role === 'user');
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0]!.source, ledger[1]!.source);
    assert.equal(ledger[0]!.inputKind, ledger[1]!.inputKind);

    // Stage rows for both user turns have identical header glyph, name and origin.
    const rows = buildStageRows(snap, 's', 'kalon', 80, {}, null);
    const turnHeaders = rows.filter(r => r.turnStart);
    assert.equal(turnHeaders.length, 2);
    assert.equal(turnHeaders[0]!.railGlyph, '❯');
    assert.equal(turnHeaders[0]!.railGlyph, turnHeaders[1]!.railGlyph);
    assert.equal(turnHeaders[0]!.text, turnHeaders[1]!.text);
  } finally {await rig.close();}
});

test('@kalon <text> while Kalon is busy switches to Kalon and puts the message in Kalon pending area (deliver on end & Send now steers)', {timeout: 15000}, async () => {
  const started = gate(), release = gate();
  const requests: ModelRequest[] = [];
  const rig = await createRig(async req => {
    requests.push(req);
    if (requests.length === 1) {started.resolve(); await release.promise; return label();}
    return done();
  });
  try {
    await rig.app.submit('@kalon first pass');
    await started.promise;
    // Switch back to Logox while Kalon is running.
    await act(async () => {rig.app.surfaces.requestWindow('logox');});
    await rig.flush();
    await waitFor(rig.statusLine, line => line.includes('Logox'), {label: 'in Logox window'});

    // Now type `@kalon make it darker` from Logox: switches to Kalon and queues in Kalon's pending area.
    await rig.type('@kalon make it darker');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: 'switched to busy Kalon window'});
    await waitFor(() => rig.app.store.getSnapshot().pending.length, n => n === 1, {label: 'pending message created'});
    const [item] = rig.app.store.getSnapshot().pending;
    assert.deepEqual([item!.ownerId, item!.windowId, item!.text], ['kalon', 'kalon', 'make it darker']);
    await rig.flush();
    assert.ok(rig.screen().includes('make it darker'), 'pending row shown in Kalon window');

    // A second queued message waits in Kalon's pending area and is delivered automatically when her round ends.
    await rig.type('second queued note');
    await rig.key('\r');
    await waitFor(() => rig.app.store.getSnapshot().pending.length, n => n === 2, {label: 'second pending message created'});
    const firstPending = rig.app.store.getSnapshot().pending[0]!;
    // Send now on the first pending message steers it into Kalon's running round; the second delivers after the round ends.
    await act(async () => {await rig.app.sendPendingNow(firstPending.id);});
    release.resolve();
    await act(async () => {await rig.idle(2);});
    assert.ok(requests[1]?.messages.some(m => m.text.includes('make it darker') && m.text.includes('while you were working')));
    assert.ok(requests.some(req => req.messages.some(m => m.role === 'user' && m.text === 'second queued note')), 'remaining pending message delivered after round ended');
  } finally {release.resolve(); await rig.close();}
});

test('a follow-up submit in the switched window is not dropped while the originating @-mention submit is still settling', {timeout: 15000}, async () => {
  const started = gate(), release = gate(), settleFirst = gate();
  const rig = await createRig(
    async () => {started.resolve(); await release.promise; return done();},
    120,
    28,
    submit => async (text, source, delivery) => {
      await submit(text, source, delivery);
      if (text === '@kalon make it darker') await settleFirst.promise;
    },
  );
  try {
    await rig.app.submit('@kalon first pass');
    await started.promise;
    await act(async () => {rig.app.surfaces.requestWindow('logox');});
    await rig.flush();
    await waitFor(rig.statusLine, line => line.includes('Logox'), {label: 'in Logox window'});

    // Submit `@kalon make it darker` from Logox; its post-dispatch tail (simulating slow session metadata touch) stays open.
    await rig.type('@kalon make it darker');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: 'switched to Kalon window'});
    await waitFor(() => rig.app.store.getSnapshot().pending.length, n => n === 1, {label: 'first pending item created'});

    // Immediately type and submit a second message in Kalon while Logox's onSubmit is still unresolved.
    await rig.type('second queued note');
    await rig.key('\r');
    await waitFor(() => rig.app.store.getSnapshot().pending.length, n => n === 2, {label: 'second pending item created before first submit settles'});
    assert.deepEqual(rig.app.store.getSnapshot().pending.map(item => item.text), ['make it darker', 'second queued note']);
    await waitFor(() => rig.composerLine().trimEnd(), line => /^❯\s*⛶?$/.test(line), {label: 'Kalon composer cleared'});

    // Letting the originating Logox submit finish clears Logox's draft without disturbing Kalon's pending list.
    await act(async () => {settleFirst.resolve(); await delay(20);});
    await rig.flush();
    assert.deepEqual(rig.app.store.getSnapshot().pending.map(item => item.text), ['make it darker', 'second queued note']);
    await rig.key('\x1b');
    await waitFor(rig.statusLine, line => line.includes('Logox'), {label: 'back in Logox window'});
    assert.match(rig.composerLine().trimEnd(), /^❯\s*⛶?$/, 'Logox draft cleared after settling');

    release.resolve();
    await act(async () => {await rig.idle(3);});
  } finally {settleFirst.resolve(); release.resolve(); await rig.close();}
});

test('@logox and @logox <text> switch back to Director window and send there identically to Director input', {timeout: 15000}, async () => {
  const rig = await createRig();
  try {
    // Move to Kalon first.
    await rig.type('@kalon');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: 'in Kalon window'});

    // Bare `@logox` switches back without sending.
    await rig.type('@logox');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Logox'), {label: 'back in Logox window'});
    assert.equal(rig.app.store.getSnapshot().activities.length, 0);

    // Move back to Kalon, then `@logox summarize`.
    await rig.type('@kalon');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Kalon'), {label: 'in Kalon again'});
    await rig.type('@logox summarize');
    await rig.key('\r');
    await waitFor(rig.statusLine, line => line.includes('Logox'), {label: 'switched to Logox for message'});
    await act(async () => {await rig.idle(1);});
    await rig.flush();

    const msg = rig.app.store.getSnapshot().messages.find(m => m.role === 'user' && m.text === 'summarize');
    assert.ok(msg);
    assert.equal(msg.ownerId, 'logox');
    assert.equal(msg.source, 'logox');
    assert.equal(msg.inputKind, 'human');
  } finally {await rig.close();}
});

test('unknown @name keeps rejection, @<partial> completion completes the name, and @ inside text is plain text', {timeout: 15000}, async () => {
  const rig = await createRig();
  try {
    // Unknown name rejects and stays in Logox.
    await assert.rejects(rig.app.submit('@nosuchactor', 'logox'), /Unknown actor name/);
    await assert.rejects(rig.app.submit('@nosuchactor hello', 'logox'), /Unknown actor name/);
    await assert.rejects(rig.app.submit('@kalonfoo', 'logox'), /Unknown actor name/);
    await assert.rejects(rig.app.submit('@KalonFoo，看看', 'logox'), /Unknown actor name/);
    assert.ok(rig.statusLine().includes('Logox'));

    // Completion for `@k` completes to `@kalon ` without switching yet.
    await rig.type('@k');
    await waitFor(rig.screen, text => text.includes('@kalon'), {label: 'completion menu lists @kalon'});
    await rig.key('\t');
    assert.ok(rig.composerLine().includes('@kalon '), 'Tab completes actor name');
    assert.ok(rig.statusLine().includes('Logox'), 'completing name does not switch yet');
    // Clear composer with Ctrl+U.
    await rig.key('\x15');

    // `@kalon` inside text is plain text and stays in Logox.
    await rig.type('please ask @kalon about colors');
    await rig.key('\r');
    await act(async () => {await rig.idle(1);});
    await rig.flush();
    assert.ok(rig.statusLine().includes('Logox'), 'mid-sentence @kalon does not switch window');
    const msg = rig.app.store.getSnapshot().messages.find(m => m.role === 'user' && m.text === 'please ask @kalon about colors');
    assert.ok(msg);
    assert.equal(msg.ownerId, 'logox');
    assert.equal(rig.app.store.getSnapshot().activities.filter(a => a.ownerId === 'kalon').length, 0);
  } finally {await rig.close();}
});

test('steering keeps rejecting @ syntax', {timeout: 15000}, async () => {
  const started = gate(), release = gate();
  const rig = await createRig(async () => {started.resolve(); await release.promise; return done();});
  try {
    await rig.app.submit('start work', 'logox');
    await started.promise;
    const active = rig.app.store.activities.list().find(a => a.ownerId === 'logox' && a.status === 'running')!;
    await assert.rejects(rig.app.submit('@kalon', 'logox', {mode: 'steer', activityId: active.activityId}), /command|routing/i);
    await assert.rejects(rig.app.submit('@kalon detour', 'logox', {mode: 'steer', activityId: active.activityId}), /command|routing/i);
    await assert.rejects(rig.app.submit('@Kalon你好', 'logox', {mode: 'steer', activityId: active.activityId}), /command|routing/i);
    release.resolve();
    await act(async () => {await rig.idle();});
  } finally {release.resolve(); await rig.close();}
});
