import {formatOutageNotice, type OutageWaitNotice} from '../src/runtime/retry-notice.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import type {Step} from '../src/runtime/contracts.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {palette} from '../src/tui/appearance/theme.js';
import {failureView} from '../src/tui/timeline/tool-card.js';
import {systemNoticeLabel} from '../src/tui/timeline/notice-row.js';
import {TRUNCATED_ABNORMAL_TEXT, TRUNCATED_ARGS_TEXT, TRUNCATED_LIMIT_TEXT} from '../src/kernel/tool-batch.js';
import {loadConfig} from '../src/config/config.js';
import {Journal} from '../src/store/journal.js';
import type {Provider} from '../src/runtime/messages.js';
import {createTestApplication, projectData} from './runtime-fixture.js';

const lines = (rows: ReturnType<typeof buildStageRows>): string[] => rows.map(row => row.text.replace(/\s+/g, ' ').trim());
const T0 = Date.now() - 120_000;

/** A Director round: the person's message, two replies and a settled activity (or a running one). */
function round(status: 'running' | 'completed' | 'failed' = 'completed') {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'm', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: '', startedAt: T0});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'm', inputKind: 'human', time: T0});
  store.message('s', 'logox', 'assistant', 'First part.', {activityId: 'm', time: T0 + 1000});
  return {store, finish: () => store.activities.update('s', 'm', {status, finishedAt: T0 + 9000, ...(status === 'failed' ? {detail: 'Failure reason: boom'} : {})})};
}

test('a system or notice row inside a Director round does not end it: no footer, no second header', () => {
  const {store, finish} = round();
  store.system({id: 'c1', sessionId: 's', ownerId: 'logox', text: '[Context] Compacted ~9k to ~3k tokens', time: T0 + 2000, activityId: 'm', presentation: 'timeline'});
  store.message('s', 'logox', 'assistant', 'Second part.', {activityId: 'm', time: T0 + 3000});
  finish();
  const text = lines(buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null));
  const first = text.indexOf('First part.'), second = text.indexOf('Second part.'), notice = text.findIndex(line => line.startsWith('◌ Context · Compacted ~9k to ~3k tokens'));
  assert.ok(first >= 0 && notice > first && second > notice, text.join('\n'));
  assert.equal(text.filter(line => line === 'Logox').length, 1, 'one speaker header: ' + text.join('\n'));
  assert.equal(text.filter(line => line.startsWith('✻')).length, 1, 'one footer');
  assert.ok(text.findIndex(line => line.startsWith('✻')) > second, 'the footer comes after the last reply');
});

test('runtime notices are one dim row each: tag labels, red failures, and none of the deleted texts', () => {
  assert.equal(systemNoticeLabel('[Plan] Plan p1 was deleted on disk'), 'Plan · Plan p1 was deleted on disk');
  assert.equal(systemNoticeLabel('Round memory could not be saved.\nmore'), 'Round memory could not be saved.');
  const {store, finish} = round();
  store.system({id: 'p1', sessionId: 's', ownerId: 'logox', text: '[Plan] Could not write plan file x.md: denied', time: T0 + 2000, activityId: 'm', presentation: 'timeline'});
  store.message('s', 'logox', 'notice', 'Final summary handoff did not finish', {activityId: 'm'});
  finish();
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  const plan = rows.find(row => row.text.startsWith('◌ Plan · Could not write plan file'))!;
  assert.ok(plan, lines(rows).join('\n'));
  assert.deepEqual(plan.segments!.filter(segment => segment.color === palette.error).map(segment => segment.text),
    ['Plan', 'Could not write plan file x.md: denied'], 'both parts of the failure stay red around the muted separator');
  assert.ok(rows.some(row => row.text.startsWith('◌ Final summary handoff did not finish')));
  const all = lines(rows).join('\n');
  for (const gone of ['[Notice]', 'Loaded checkpoint from a previous session', 'Historical session record']) assert.ok(!all.includes(gone), gone);
});

test('an outage wait is a status line, never a timeline row', () => {
  const {store, finish} = round();
  const networkNotice: OutageWaitNotice = {kind: 'outage_wait', provider: 'acme', waitMs: 30_000};
  store.system({id: 'w1', sessionId: 's', ownerId: 'logox', text: formatOutageNotice(networkNotice), networkNotice,
    time: T0 + 2000, presentation: 'status', kind: 'task_notice'});
  finish();
  assert.ok(!lines(buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null)).join('\n').includes('Waiting for acme'));
});

test('Class A: a truncated batch and a schema failure are corners under their calls', () => {
  for (const text of [TRUNCATED_LIMIT_TEXT, TRUNCATED_ARGS_TEXT, TRUNCATED_ABNORMAL_TEXT]) {
    const view = failureView(text, {disposition: text === TRUNCATED_ARGS_TEXT ? 'error' : 'skipped'});
    assert.deepEqual([view.fault?.label, view.fault?.tone, view.fault?.lines], ['Not run', 'muted', ['arguments incomplete']]);
  }
  const bad = failureView('Parameter validation failed for tool `Edit`: missing required field old_string. The other read-only calls in this batch ran.', {disposition: 'error'});
  assert.deepEqual([bad.fault?.label, bad.fault?.tone, bad.fault?.lines?.[0]], ['Error', 'error', 'invalid arguments: missing required field old_string. The other read-only calls in this batch ran.']);
  const voided = failureView('Skipped: blocked by Edit(a.ts) (missing old_string). To prevent partial side effects, this tool was not executed.', {disposition: 'skipped'});
  assert.deepEqual([voided.fault?.label, voided.fault?.tone, voided.fault?.lines], ['Not run', 'muted', []]);
});

/** One Director activity whose turns carry the self-heal episode on the turn that worked. */
function healed(status: 'running' | 'completed' | 'failed', laterTurn: boolean, details = ['A tool call came out as text and was not executed; asked for a real call']) {
  const {store, finish} = round();
  const steps = new Steps(store, {sessionId: 's', activityId: 'm', ownerId: 'logox'});
  const failed = steps.thinking(); store.appendMessage(failed, 'reasoning'); steps.finish(failed, 'completed'); steps.endGroup('completed');
  const worked = steps.thinking(); store.appendMessage(worked, 'more reasoning'); steps.finish(worked, 'completed');
  const recovered: NonNullable<Step['recovered']> = {what: 'tool call', retries: details.length, episode: 1, details};
  store.updateMessage(worked, {step: {...steps.get(worked), recovered}});
  steps.endGroup('completed');
  if (laterTurn) {const next = steps.thinking(); store.appendMessage(next, 'next'); steps.finish(next, 'completed'); steps.endGroup('completed');}
  if (status !== 'running') {
    store.activities.update('s', 'm', {status, finishedAt: T0 + 9000, ...(status === 'failed' ? {detail: 'Failure reason: boom'} : {})});
  } else void finish;
  return {store, worked};
}

test('Class B: a self-heal draws nothing while it runs, one row after it worked, nothing when it failed', () => {
  const rowsOf = (store: RuntimeStore, folds = {}) => buildStageRows(store.getSnapshot(), 's', 'logox', 100, folds, null);
  const running = healed('running', false);
  assert.ok(!lines(rowsOf(running.store)).join('\n').includes('Recovered'), 'hidden while the episode may still go on');
  const goingOn = healed('running', true);
  assert.equal(lines(rowsOf(goingOn.store)).filter(line => line.startsWith('◌ Recovered tool call after 1 retry')).length, 1, 'the next turn closed it');
  const done = healed('completed', false);
  const doneText = lines(rowsOf(done.store));
  assert.equal(doneText.filter(line => line.startsWith('◌ Recovered tool call after 1 retry')).length, 1, doneText.join('\n'));
  assert.ok(!doneText.some(line => line.includes('came out as text')), 'details stay folded');
  const open = lines(rowsOf(done.store, {[done.worked + '-heal']: true}));
  assert.ok(open.some(line => line.includes('1. A tool call came out as text')), open.join('\n'));
  const failed = lines(rowsOf(healed('failed', false).store));
  assert.ok(!failed.join('\n').includes('Recovered'), 'a failed episode leaves only the failure card: ' + failed.join('\n'));
  assert.ok(failed.some(line => line.includes('Error') || line.includes('boom')));
  const two = healed('completed', false, ['first', 'second']);
  assert.ok(lines(rowsOf(two.store)).some(line => line.startsWith('◌ Recovered tool call after 2 retries')));
});

const ledgerProvider: Provider = {async respond() {return {message: {role: 'assistant', text: 'Done'}, stop: 'complete'};}};

test('Class B: a restored session draws the same recovery row as the live one, and restore placeholders never show', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-heal-restore-')));
  const sessionId = 'heal-restore';
  try {
    const journal = new Journal(join(await projectData(cwd, cwd), 'state', 'sessions'));
    const t = Date.now() - 100_000;
    await journal.checkpoint(sessionId, {activityId: 'a1', ownerId: 'logox', prompt: 'Go', source: 'logox', status: 'completed', time: t, rootActivityId: 'a1', inputKind: 'human', stopReason: 'completed'});
    await journal.checkpoint(sessionId, {activityId: 'a2', ownerId: 'logox', prompt: 'Again', source: 'logox', status: 'failed', time: t + 50_000, rootActivityId: 'a2', inputKind: 'human', stopReason: 'error'});
    await journal.append({version: 1, sessionId, time: t + 1, ownerId: 'logox', role: 'user', activityId: 'a1', source: 'logox', inputKind: 'human', text: 'Go', message: {role: 'user', text: 'Go'}});
    const step: Step = {title: 'Thinking', groupId: 'g1', state: 'completed', elapsedMs: 10, recovered: {what: 'output', retries: 2, episode: 1, details: ['one', 'two']}};
    await journal.append({version: 1, sessionId, time: t + 2, ownerId: 'logox', role: 'assistant', activityId: 'a1', text: 'Done', step, message: {role: 'assistant', text: 'Done', reasoning: 'thought'}});
    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
    const app = await createTestApplication({cwd, config, provider: ledgerProvider, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'), sessionId, resume: true});
    try {
      const restored = lines(buildStageRows(app.store.getSnapshot(), sessionId, 'logox', 100, {}, null)).join('\n');
      assert.match(restored, /◌ Recovered output after 2 retries/);
      assert.ok(!restored.includes('Loaded checkpoint') && !restored.includes('Historical session record'));
      assert.equal(app.store.activities.get(sessionId, 'a2')?.detail, '');
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});
