import test from 'node:test';
import {applyUiSettings} from '../src/config/ui-settings.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {truncatedCallResult, voidBatchCulprit} from '../src/kernel/tool-batch.js';
import type {AutomaSwarm} from '../src/runtime/contracts.js';
import type {ToolCall} from '../src/runtime/messages.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {palette} from '../src/tui/appearance/theme.js';
import {formatElapsed, formatFinishTime, roundFooterText, stepStatus, subtitleClock, swarmElapsed, thinkingDuration} from '../src/tui/appearance/animation.js';
import {synopsisBlock} from '../src/context/synopsis.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/store/journal.js';
import {replaySession} from '../src/app/restore.js';
import {ActorCatalog} from '../src/actors/catalog.js';
import {ActorServices} from '../src/actors/services.js';
import {DynamicEnsemble} from '../src/actors/ensemble.js';
import {DeliveryQueue} from '../src/actors/delivery-queue.js';
import {ProviderRegistry} from '../src/providers/registry.js';
import {Resources} from '../src/resources/manager.js';
import {loadConfig} from '../src/config/config.js';
import {formatDuration} from '../src/commands/tasks-page.js';
import {formatTook} from '../src/tui/panels/panel-text.js';
import {parseAssignmentForDisplay} from '../src/tools/orchestration/ActorTool/brief.js';
import {relativeToCwd} from '../src/tools/ui-format.js';

const text = (row: SceneRow) => (row.displayText ?? row.text).replace(/\s+/g, ' ').trim();
const allText = (rows: readonly SceneRow[]) => rows.map(text).join('\n');

function directorStore() {
  const store = new RuntimeStore();
  let clock = 1_000_000;
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Run task.', {activityId: 'a', inputKind: 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId: 'logox'}, () => clock);
  const rows = (folds: Record<string, boolean> = {}, width = 120) => buildStageRows(store.getSnapshot(), 's', 'logox', width, folds, null);
  return {store, steps, rows, advance: (ms: number) => {clock += ms;}};
}

test('folded vs expanded failed cards show the reason once across ordinary, Denied, Timed out, Shell, EditRun and system errors', t => {
  applyUiSettings({toolOutput: 'verbose'}); t.after(() => applyUiSettings({toolOutput: 'concise'})); // these assert individual tool rows
  const f = directorStore();
  // 1. Ordinary multi-line tool error
  const readId = f.steps.tool({id: 'r1', name: 'Read', arguments: JSON.stringify({file_path: 'src/missing.ts'})});
  f.steps.start(readId); f.advance(200);
  f.steps.finish(readId, 'failed', 'Read\nFile not found: src/missing.ts\nCheck the path.', 'error');

  // 2. Denied call strips model-facing lecture from folded header, shows Denied + full text once when expanded
  const denyId = f.steps.tool({id: 'd1', name: 'Shell', arguments: JSON.stringify({command: 'rm -rf dist'})});
  f.steps.start(denyId); f.advance(100);
  f.steps.finish(denyId, 'failed', 'Shell\nOperation denied. Do not retry this command without asking the user first.\nThe user said why: "keep build cache"', 'denied');

  // 3. Shell timeout shows red Timed out with human duration (not hidden by quietFault)
  const timeoutId = f.steps.tool({id: 't1', name: 'Shell', arguments: JSON.stringify({command: 'npm test'})});
  f.steps.start(timeoutId); f.advance(120_000);
  f.steps.finish(timeoutId, 'failed', 'Shell\nCommand timed out after 120000ms\npartial output line', 'timeout');

  // 4. Shell non-zero exit shows Exit 1 + first stderr line folded, Exit 1 alone expanded
  const exitId = f.steps.tool({id: 'e1', name: 'Shell', arguments: JSON.stringify({command: 'npm run build'})});
  f.steps.start(exitId); f.advance(1400);
  f.steps.finish(exitId, 'failed', 'Shell\nExit code: 1\nStderr:\nTS2345: Type mismatch in stage.ts', 'error');

  // 5. EditRun where edit 1 succeeded and edit 2 failed still exposes edit 2 error in body
  const editOk = f.steps.tool({id: 'ed1', name: 'Edit', arguments: JSON.stringify({file_path: 'src/app.ts', old_string: 'a', new_string: 'b'})});
  f.steps.start(editOk); f.advance(50);
  f.steps.finish(editOk, 'completed', 'Edit\nUpdated src/app.ts');
  const editFail = f.steps.tool({id: 'ed2', name: 'Edit', arguments: JSON.stringify({file_path: 'src/app.ts', old_string: 'missing', new_string: 'x'})});
  f.steps.start(editFail); f.advance(50);
  f.steps.finish(editFail, 'failed', 'Edit\nNo match found for old_string\nRe-read src/app.ts before retrying.', 'error');

  // 6. Unscoped system error
  const sysId = randomUUID();
  f.store.system({id: sysId, sessionId: 's', ownerId: 'logox', time: Date.now(), title: 'Provider check',
    text: 'Model authentication or permission unavailable. Run /login to reconnect.\nHTTP 401 from gateway', presentation: 'timeline', kind: 'command_error'});

  const folded = f.rows({});
  const corner = (rows: readonly SceneRow[], id: string) => text(rows.find(r => r.messageId === id + '-fault')!);
  const readFolded = text(folded.find(r => r.messageId === readId)!);
  assert.ok(!readFolded.includes('File not found'), 'the title row carries no reason');
  assert.match(corner(folded, readId), /^⎿ Error · File not found: src\/missing\.ts/);

  assert.match(corner(folded, denyId), /^⎿ Denied · by user \("keep build cache"\)$/);
  assert.ok(!allText(folded).includes('Do not retry'), 'model lecture never reaches the screen');

  const timeoutFoldedRow = folded.find(r => r.messageId === timeoutId)!;
  assert.match(text(timeoutFoldedRow), /Shell\(npm test\)/);
  assert.match(corner(folded, timeoutId), /^⎿ Error · Timed out after 2m/);
  assert.equal(timeoutFoldedRow.segments!.find(s => s.selectionKey === timeoutId + ':icon')!.color, palette.error);

  assert.match(corner(folded, exitId), /^⎿ Error · Exit 1 · TS2345: Type mismatch/);

  const editFolded = text(folded.find(r => r.messageId === editOk)!);
  assert.match(editFolded, /Edit\(src\/app\.ts\) ×2 · 1 failed · 1 applied: added 1 · removed 1/);
  assert.match(corner(folded, editOk), /^⎿ Error · No match found for old_string/);

  assert.match(text(folded.find(r => r.messageId === sysId)!), /Provider check/);
  assert.match(corner(folded, sysId), /^⎿ Error · Model authentication or permission unavailable/);

  // Expanded: the corner keeps the label and the full reason follows once (zero duplication).
  const expanded = f.rows({[readId + '-fault']: true, [denyId]: true, [timeoutId + '-fault']: true, [exitId + '-fault']: true, [editOk + '-fault']: true, [sysId + '-fault']: true});
  assert.equal(expanded.filter(r => r.text.includes('File not found: src/missing.ts')).length, 1);
  assert.equal(expanded.filter(r => r.text.includes('keep build cache')).length, 1);
  assert.equal(expanded.filter(r => r.text.includes('Command timed out') || r.text.includes('Timed out after 2m')).length, 1);
  assert.equal(expanded.filter(r => r.text.includes('TS2345: Type mismatch')).length, 1);
  assert.equal(corner(expanded, editOk), '⎿ Error');
  assert.ok(expanded.some(r => r.text.includes('No match found for old_string') && r.color === palette.error), 'failed edit error visible even after edit 1 succeeded');
  assert.equal(corner(expanded, sysId), '⎿ Error');
  assert.equal(expanded.filter(r => r.text.includes('Model authentication or permission unavailable')).length, 1);
  assert.equal(expanded.filter(r => r.text.includes('HTTP 401 from gateway')).length, 1);
});

test('sibling-skipped batch calls are muted, name the culprit, and preserve complete model-facing text', () => {
  const calls: ToolCall[] = [
    {id: 'c1', name: 'Read', arguments: JSON.stringify({file_path: 'src/a.ts'})},
    {id: 'c2', name: 'Edit', arguments: JSON.stringify({file_path: 'src/b.ts'})},
  ];
  const schemaErrors = new Map<string, {text: string}>([['c2', {text: 'Parameter validation failed for tool `Edit`: missing required field old_string'}]]);
  const culprit = voidBatchCulprit(calls, schemaErrors);
  assert.equal(culprit.name, 'Edit');
  assert.match(culprit.label, /^Edit\(src\/b\.ts\)$/);
  assert.match(culprit.reason, /missing required field old_string/);

  const f = directorStore();
  const skipId = f.steps.tool(calls[0]!);
  f.steps.start(skipId);
  f.steps.finish(skipId, 'failed', `Read\nSkipped: blocked by ${culprit.label} (${culprit.reason}). To prevent partial side effects, this tool was not executed. Fix ${culprit.name} and reissue complete calls.`, 'skipped');

  const rows = f.rows({});
  const row = rows.find(r => r.messageId === skipId)!;
  const skipCorner = rows.find(r => r.messageId === skipId + '-fault')!;
  assert.match(text(skipCorner), /^⎿ Skipped · blocked by Edit\(src\/b\.ts\)/);
  assert.equal(row.segments!.find(s => s.selectionKey === skipId + ':icon')!.color, palette.muted, 'collateral skip is muted, never red');
  assert.ok(row.segments!.every(s => s.color !== palette.error) && skipCorner.segments!.every(s => s.color !== palette.error), 'zero error-red segments on a sibling skip');
});

test('truncated batch results split by actual cause (output limit, incomplete JSON args, abnormal stop)', () => {
  const validCall: ToolCall = {id: 'c1', name: 'Edit', arguments: '{"file_path":"a.ts"}'};
  const badJsonCall: ToolCall = {id: 'c2', name: 'Edit', arguments: '{"file_path":"a.ts", "new_string": "unterminated'};

  const byLimit = truncatedCallResult({stop: 'length'}, validCall);
  assert.equal(byLimit.disposition, 'skipped');
  assert.match(byLimit.text, /output token limit/);

  const byArgs = truncatedCallResult({stop: 'tools'}, badJsonCall);
  assert.equal(byArgs.disposition, 'error');
  assert.match(byArgs.text, /incomplete or invalid JSON/);

  const byAbnormal = truncatedCallResult({stop: 'other'}, validCall);
  assert.equal(byAbnormal.disposition, 'skipped');
  assert.match(byAbnormal.text, /did not end normally/);

  // Verify TUI renders limit/abnormal as muted `Not run`, never red
  const f = directorStore();
  const limitId = f.steps.tool(validCall);
  f.steps.finish(limitId, 'failed', 'Edit\n' + byLimit.text, byLimit.disposition);
  const rows = f.rows({}), row = rows.find(r => r.messageId === limitId)!;
  assert.match(text(rows.find(r => r.messageId === limitId + '-fault')!), /^⎿ Not run · response hit output limit/);
  assert.equal(row.segments!.find(s => s.selectionKey === limitId + ':icon')!.color, palette.muted);
});

test('N HTTP/stream retries show one live warning row, disappear completely on success, or stay as one stable-title red row on exhaustion', () => {
  const f = directorStore();
  // Attempt 1 fails with HTTP 429
  const a1 = f.steps.thinking();
  f.advance(2_100);
  f.steps.interrupted(a1, {attempt: 1, max: 3, reason: 'HTTP 429 rate limited', waitMs: 4000, provider: 'openai', model: 'gpt-5.4'});
  f.steps.endGroup('failed');
  f.store.system({id: randomUUID(), sessionId: 's', ownerId: 'logox', activityId: 'a', time: Date.now(),
    text: '[Network] Service unavailable (HTTP 429) · Retrying in 4s (1/3)', presentation: 'timeline', kind: 'task_notice'});
  const resume1 = f.steps.reconnecting();

  // Attempt 2 fails with stream drop + partial reply
  resume1();
  const a2 = f.steps.thinking();
  const partialId = f.store.message('s', 'logox', 'assistant', 'Partial reply before socket drop', {activityId: 'a'});
  f.advance(3_900);
  f.store.updateMessage(partialId, {droppedByAttempt: a2});
  f.steps.interrupted(a2, {attempt: 2, max: 3, reason: 'stream interrupted (ECONNRESET)', waitMs: 8000, provider: 'openai', model: 'gpt-5.4', partialChars: 32});
  f.steps.endGroup('failed');
  f.store.system({id: randomUUID(), sessionId: 's', ownerId: 'logox', activityId: 'a', time: Date.now(),
    text: '[Network] Connection interrupted · Retrying (2/3)', presentation: 'timeline', kind: 'task_notice'});
  const resume2 = f.steps.reconnecting();

  // Live state: ONE warning row only, partial reply hidden
  const liveRows = f.rows({});
  const liveNet = liveRows.filter(r => r.text.includes('[Network]'));
  assert.equal(liveNet.length, 1, allText(liveRows));
  assert.match(text(liveNet[0]!), /^↻ \[Network\] Reconnecting \(2\/3\) · stream interrupted \(ECONNRESET\) · retry in 8s$/);
  assert.equal(liveNet[0]!.segments!.find(s => s.text.includes('Reconnecting'))!.color, palette.warning);
  assert.ok(!allText(liveRows).includes('Partial reply before socket drop'), 'dropped partial reply hidden from top-level timeline');

  // Recovery: live Reconnecting row disappears completely (no Reconnected row), partial reply stays hidden
  resume2();
  const a3 = f.steps.thinking();
  f.advance(1_000);
  f.steps.finish(a3, 'completed');
  f.store.activities.update('s', 'a', {status: 'completed'});
  const recoveredRows = f.rows({});
  assert.equal(recoveredRows.filter(r => r.text.includes('[Network]')).length, 0, 'successful retry leaves nothing in timeline: ' + allText(recoveredRows));
  assert.ok(!allText(recoveredRows).includes('Partial reply before socket drop'));

  // Final failure on a new fixture: ONE red row with stable title folded & expanded, attempts listed in body
  const f2 = directorStore();
  const b1 = f2.steps.thinking();
  f2.advance(2_000);
  f2.steps.interrupted(b1, {attempt: 1, max: 2, reason: 'HTTP 503 service unavailable', provider: 'openai', model: 'gpt-5.4'});
  f2.steps.endGroup('failed');
  const b2 = f2.steps.thinking();
  const bPartial = f2.store.message('s', 'logox', 'assistant', 'Cut off text', {activityId: 'a'});
  f2.advance(3_000);
  f2.store.updateMessage(bPartial, {droppedByAttempt: b2});
  f2.steps.interrupted(b2, {attempt: 2, max: 2, reason: 'stream interrupted (ECONNRESET)', provider: 'openai', model: 'gpt-5.4', partialChars: 12});
  f2.store.activities.update('s', 'a', {status: 'failed', detail: 'Model service temporarily unavailable\nopenai · gpt-5.4 · HTTP 503 · 2 attempts'});

  const failFolded = f2.rows({});
  const failNet = failFolded.filter(r => r.text.includes('[Network]'));
  assert.equal(failNet.length, 1, allText(failFolded));
  assert.match(text(failNet[0]!), /^▮ \[Network\] openai \/ gpt-5\.4 · 5s$/);
  assert.match(text(failFolded.find(r => r.messageId === b1 + '-fault')!), /^⎿ Error · stream interrupted \(ECONNRESET\) after 2 retries/);

  const failOpen = f2.rows({[b1]: true});
  assert.match(text(failOpen.find(r => r.messageId === b1)!), /^▾ \[Network\] openai \/ gpt-5\.4 · 5s$/);
  const openAll = allText(failOpen);
  assert.match(openAll, /1\. 2s · HTTP 503 service unavailable/);
  assert.match(openAll, /2\. 3s · stream interrupted \(ECONNRESET\)/);
  assert.match(openAll, /discarded 12 chars partial reply/);
});

test('concurrent outages of multiple actors on the same provider produce one grouped warning row in Director view', () => {
  const store = new RuntimeStore();
  let clock = 1_000_000;
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Build all parts.', {activityId: 'main', inputKind: 'human'});
  for (const [aid, owner, taskTitle, attempt, waitMs] of [
    ['main', 'logox', 'Coordinate', 2, 4000],
    ['t1', 'techne', 'Implement API', 3, 8000],
    ['k1', 'kalon', 'Style UI', 1, 2000],
  ] as const) {
    if (aid !== 'main') {
      store.activities.create({sessionId: 's', activityId: aid, ownerId: owner, kind: 'actor', title: owner, taskTitle, status: 'running', stage: 'x', detail: ''});
      store.message('s', owner, 'user', taskTitle, {activityId: aid, inputKind: 'director', source: 'logox'});
    }
    const steps = new Steps(store, {sessionId: 's', activityId: aid, ownerId: owner}, () => clock);
    const tid = steps.thinking();
    clock += 1000;
    steps.interrupted(tid, {attempt, max: 5, reason: 'HTTP 503 service unavailable', waitMs, provider: 'antigravity'});
    steps.endGroup('failed');
    steps.reconnecting();
    store.activities.update('s', aid, {detail: `[Network] Service unavailable (HTTP 503) · Retrying in ${waitMs / 1000}s (${attempt}/5)`});
  }

  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 140, {}, null);
  const netRows = rows.filter(r => r.text.includes('[Network]'));
  assert.equal(netRows.length, 1, 'one grouped outage row, never 3 stacked rows: ' + allText(rows));
  assert.match(text(netRows[0]!), /^↻ \[Network\] antigravity unreachable · 3 actors reconnecting \(Logox 2\/5, Techne 3\/5, Kalon 1\/5\) · retry in 8s$/);
  assert.equal(netRows[0]!.segments!.find(s => s.text.includes('antigravity'))!.color, palette.warning);

  // Each actor's own folded card keeps its quiet Reconnecting subtitle
  assert.match(text(rows.find(r => r.messageId === 't1')!), /Implement API · Reconnecting \(3\/5\)/);
  assert.match(text(rows.find(r => r.messageId === 'k1')!), /Style UI · Reconnecting \(1\/5\)/);

  // Expanding the grouped outage row lists every actor's state
  const open = allText(buildStageRows(store.getSnapshot(), 's', 'logox', 140, {'outage-group-antigravity': true}, null));
  assert.match(open, /Logox · retry 2\/5 · HTTP 503 service unavailable · retry in 4s/);
  assert.match(open, /Techne · retry 3\/5 · HTTP 503 service unavailable · retry in 8s/);
  assert.match(open, /Kalon · retry 1\/5 · HTTP 503 service unavailable · retry in 2s/);
});

test('user cancel is always muted Stopped by user (never red, never 0.4s Cancelled)', () => {
  const f = directorStore();
  const shellId = f.steps.tool({id: 'sh1', name: 'Shell', arguments: JSON.stringify({command: 'sleep 30'})});
  f.steps.start(shellId); f.advance(400);
  f.steps.finish(shellId, 'cancelled', 'Shell\nUser interrupted this tool call.');

  const askId = f.steps.tool({id: 'ask1', name: 'AskUserQuestion', arguments: JSON.stringify({questions: [{question: 'Continue?', header: 'Q', options: [{label: 'Yes', description: 'y'}], multiSelect: false}]})});
  f.steps.start(askId); f.advance(500);
  f.steps.finish(askId, 'cancelled', 'AskUserQuestion\nCancelled by user.');

  f.store.activities.update('s', 'a', {status: 'cancelled', detail: 'Stopped by user'});

  const rows = f.rows({});
  const shellRow = rows.find(r => r.messageId === shellId)!;
  assert.match(text(shellRow), /Shell\(sleep 30\)$/);
  assert.match(text(rows.find(r => r.messageId === shellId + '-fault')!), /^⎿ Cancelled$/);
  assert.ok(shellRow.segments!.every(s => s.color !== palette.error), 'cancelled shell is muted, never red');

  const askRow = rows.find(r => r.messageId === askId)!;
  assert.match(text(rows.find(r => r.messageId === askId + '-fault')!), /^⎿ Cancelled$/);
  assert.ok(askRow.segments!.every(s => s.color !== palette.error));

  const actRow = rows.find(r => r.messageId === 'a')!;
  assert.match(text(actRow), /Stopped by user/);
  assert.ok(actRow.segments!.every(s => s.color !== palette.error));
});

test('actor card preserves taskTitle on failure and hides [Notice] UUIDs; Anamnesis avoids double Failed; Automa tints failures red; [Output] retries fold', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});

  // Actor card with taskTitle + [Notice] UUID message
  store.activities.create({sessionId: 's', activityId: 'act1', ownerId: 'techne', kind: 'actor', title: 'Techne', taskTitle: 'Refactor auth middleware',
    status: 'failed', stage: 'Failed', detail: 'Model service temporarily unavailable\nantigravity · HTTP 503'});
  store.message('s', 'techne', 'user', 'Refactor it.', {activityId: 'act1', inputKind: 'director', source: 'logox'});
  store.message('s', 'techne', 'notice', '[Notice] techne task 11111111-2222-3333-4444-555555555555 failed (stop: error): Model service temporarily unavailable', {activityId: 'act1'});

  // Anamnesis failed card with stage 'Recap failed'
  store.activities.create({sessionId: 's', activityId: 'ana1', ownerId: 'anamnesis', kind: 'anamnesis', title: 'Anamnesis',
    status: 'failed', stage: 'Recap failed', detail: 'Provider returned HTTP 500', createdAt: Date.now()});

  // Automa swarm with failed + skipped jobs
  const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
  const swId = steps.tool({id: 'sw1', name: 'Automa', arguments: JSON.stringify({jobs: [{title: 'Build'}, {title: 'Test'}]})});
  steps.start(swId);
  const swarm: AutomaSwarm = {name: 'drone swarm', jobs: [
    {id: 'J1', title: 'Build app', state: 'failed', elapsedMs: 1200, calls: [], receipt: 'tsc exited with code 2'},
    {id: 'J2', title: 'Run tests', state: 'skipped', elapsedMs: 0, calls: [], summary: 'Not started: J1 ended failed.', after: ['J1']},
  ]};
  steps.swarm(swId, swarm);
  steps.finish(swId, 'completed', 'Automa\ndone');

  // [Output] cutoff retries fold into one row
  const out1 = randomUUID(), out2 = randomUUID();
  store.system({id: out1, sessionId: 's', ownerId: 'logox', activityId: 'main', time: Date.now(),
    text: '[Output] Reply hit the 16384-token limit while thinking. Retrying with cap raised to 32768...', presentation: 'timeline', kind: 'task_notice'});
  store.system({id: out2, sessionId: 's', ownerId: 'logox', activityId: 'main', time: Date.now() + 1,
    text: '[Output] Reply hit the output limit while thinking again. Retrying with thinking effort lowered to low...', presentation: 'timeline', kind: 'task_notice'});

  // Folded check
  const folded = buildStageRows(store.getSnapshot(), 's', 'logox', 140, {}, null);
  const actFolded = text(folded.find(r => r.messageId === 'act1')!);
  assert.ok(actFolded.includes('Refactor auth middleware') && actFolded.includes('Failed') && !actFolded.includes('Model service temporarily unavailable'),
    'folded actor card header keeps title + status only: ' + actFolded);
  const anaFolded = text(folded.find(r => r.messageId === 'ana1')!);
  assert.ok(anaFolded.includes('Recap') && anaFolded.includes('Failed') && !anaFolded.includes('Provider returned HTTP 500'),
    'folded Anamnesis card header keeps title + status only: ' + anaFolded);
  assert.equal((anaFolded.match(/failed/gi) ?? []).length, 1, 'no double Failed on Anamnesis card: ' + anaFolded);
  const swHeader = folded.find(r => r.messageId === swId)!;
  assert.equal(swHeader.segments!.find(s => s.text === '1 failed')!.color, palette.error, 'swarm header tints failed count red');
  const outRows = folded.filter(r => r.text.includes('[Output]'));
  assert.equal(outRows.length, 1, 'consecutive [Output] notices fold into one row');

  // Expanded check
  const expanded = buildStageRows(store.getSnapshot(), 's', 'logox', 140, {act1: true, ana1: true, [swId]: true, [swId + '-job-1']: true}, null);
  const actOpen = text(expanded.find(r => r.messageId === 'act1')!);
  assert.ok(actOpen.includes('Refactor auth middleware') && !actOpen.includes('Model service temporarily unavailable'), 'expanded actor header keeps taskTitle only');
  assert.ok(!allText(expanded).includes('11111111-2222-3333-4444-555555555555'), '[Notice] UUID row hidden inside open actor card');
  assert.ok(!expanded.some(r => r.messageId === 'act1-error'), 'no red failure body in the open actor card');
  assert.equal(expanded.filter(r => r.text.includes('Model service temporarily unavailable')).length, 1, 'the reason appears once, in the closing corner');
  assert.match(text(expanded.find(r => r.messageId === 'act1-result-fault')!), /^⎿ Failed · Model service temporarily unavailable/);
  assert.ok(expanded.some(r => r.text.includes('Skipped: blocked by J1 (Build app) (failed)')), 'skipped job resolves dependency title');
});

test('elapsed durations are whole seconds everywhere in the TUI with <1s under one second and no decimals', () => {
  assert.deepEqual([0, 400, 999, 1000, 4900, 59_900, 65_000, 3_900_000].map(ms => formatElapsed(ms, 'compact')),
    ['<1s', '<1s', '<1s', '1s', '4s', '59s', '1m05s', '1h05m']);
  assert.deepEqual([0, 999, 1000, 133_000, 3_900_000].map(ms => formatElapsed(ms, 'spaced')),
    ['<1s', '<1s', '1s', '2m 13s', '1h 05m']);
  assert.deepEqual([0, 999, 4200, 120_000, 192_000].map(formatTook), ['<1s', '<1s', '4s', '2m', '3m12s']);
  assert.deepEqual([0, 500, 1500, 133_000].map(formatDuration), ['<1s', '<1s', '1s', '2m 13s']);
  assert.equal(stepStatus({state: 'completed', title: 'Read', elapsedMs: 420}, 0).trim(), '<1s');
  assert.equal(stepStatus({state: 'completed', title: 'Read', elapsedMs: 1850}, 0).trim(), '1s');
  assert.equal(thinkingDuration({state: 'running', title: 'Thinking', elapsedMs: 800}, 0).trim(), '<1s');
  assert.equal(thinkingDuration({state: 'running', title: 'Thinking', elapsedMs: 12_400}, 0).trim(), '12s');
  assert.equal(swarmElapsed(500).trim(), '<1s');
  assert.equal(swarmElapsed(21_300).trim(), '21s');
  assert.equal(subtitleClock(999).trim(), '');
  assert.equal(subtitleClock(12_400).trim(), '· 12s');
});

test('round footer shows total work time (including companions) and finish time after synopsis, with matching tone on stop/fail and across restore', async () => {
  const sameDayNow = new Date(2026, 11, 7, 16, 0, 0).getTime();
  const sameDayEnd = new Date(2026, 11, 7, 14, 32, 0).getTime();
  const prevDayEnd = new Date(2026, 11, 6, 9, 5, 0).getTime();
  assert.equal(formatFinishTime(sameDayEnd, sameDayNow), '14:32');
  assert.equal(formatFinishTime(prevDayEnd, sameDayNow), '2026-12-06 09:05');
  assert.equal(roundFooterText('completed', 192_000, sameDayEnd, sameDayNow), '✻ Worked for 3m 12s · 14:32');
  assert.equal(roundFooterText('cancelled', 12_000, sameDayEnd, sameDayNow), '✻ Stopped after 12s · 14:32');
  assert.equal(roundFooterText('failed', 65_000, prevDayEnd, sameDayNow), '✻ Failed after 1m 05s · 2026-12-06 09:05');

  // 1. Live completed round with companion work + folded synopsis
  const store = new RuntimeStore();
  const t0 = Date.now() - 192_000;
  const tTechEnd = t0 + 180_000;
  const tEnd = t0 + 192_000;
  store.activities.create({sessionId: 's', activityId: 'r1', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: '', startedAt: t0});
  store.message('s', 'user', 'user', 'Build feature.', {activityId: 'r1', inputKind: 'human', time: t0});
  store.activities.create({sessionId: 's', activityId: 'c1', rootActivityId: 'r1', ownerId: 'techne', kind: 'actor', title: 'Techne', taskTitle: 'Implement feature', status: 'running', stage: 'x', detail: '', startedAt: t0 + 5_000});
  store.message('s', 'techne', 'user', 'Implement feature.', {activityId: 'c1', inputKind: 'director', source: 'logox', time: t0 + 5_000});
  store.activities.update('s', 'r1', {status: 'completed', finishedAt: t0 + 10_000});
  // While companion c1 is still running, no footer yet!
  const midRows = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {}, null);
  assert.ok(!midRows.some(r => r.text.includes('✻')), 'no round footer while companion is still running');

  // Companion finishes, Director wraps up with synopsis
  store.activities.update('s', 'c1', {status: 'completed', finishedAt: tTechEnd});
  store.activities.create({sessionId: 's', activityId: 'r2', rootActivityId: 'r1', ownerId: 'logox', kind: 'director', title: 'Wrap', status: 'running', stage: 'x', detail: '', startedAt: tTechEnd});
  store.message('s', 'logox', 'assistant', 'All done.\n\n' + synopsisBlock({title: 'Feature built', summary: 'Implemented and verified.'}), {activityId: 'r2', time: tEnd});
  store.activities.update('s', 'r2', {status: 'completed', finishedAt: tEnd});

  const doneRows = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {}, null);
  const synIdx = doneRows.findIndex(r => r.text.includes('Synopsis · Feature built'));
  const footIdx = doneRows.findIndex(r => r.text.includes('✻ Worked for 3m 12s · '));
  assert.ok(synIdx >= 0 && footIdx > synIdx, 'footer sits right after folded synopsis: ' + allText(doneRows));
  assert.equal(doneRows[footIdx]!.color, palette.muted);

  // 2. Cancelled & failed rounds without a synopsis
  const tCancelStart = Date.now() - 12_000;
  const tCancelEnd = tCancelStart + 12_000;
  store.activities.create({sessionId: 's', activityId: 'rc', ownerId: 'logox', kind: 'director', title: 'Cancel', status: 'running', stage: 'x', detail: '', startedAt: tCancelStart});
  store.message('s', 'user', 'user', 'Stop me.', {activityId: 'rc', inputKind: 'human', time: tCancelStart});
  store.message('s', 'logox', 'assistant', 'Starting...', {activityId: 'rc', time: tCancelStart + 2000});
  store.activities.update('s', 'rc', {status: 'cancelled', detail: 'Stopped by user', finishedAt: tCancelEnd});

  const tFailStart = Date.now() - 65_000;
  const tFailEnd = tFailStart + 65_000;
  store.activities.create({sessionId: 's', activityId: 'rf', ownerId: 'logox', kind: 'director', title: 'Fail', status: 'running', stage: 'x', detail: '', startedAt: tFailStart});
  store.message('s', 'user', 'user', 'Break.', {activityId: 'rf', inputKind: 'human', time: tFailStart});
  store.message('s', 'logox', 'assistant', 'Trying...', {activityId: 'rf', time: tFailStart + 1000});
  store.activities.update('s', 'rf', {status: 'failed', detail: 'HTTP 500', finishedAt: tFailEnd});

  const allDone = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {}, null);
  const stopFoot = allDone.find(r => r.text.includes('✻ Stopped after 12s · '));
  assert.ok(stopFoot, allText(allDone));
  assert.equal(stopFoot!.color, palette.muted);
  const failFoot = allDone.find(r => r.text.includes('✻ Failed after 1m 05s · '));
  assert.ok(failFoot, allText(allDone));
  assert.equal(failFoot!.color, palette.error);

  // 3. Restored session shows the footer from persisted ledger timestamps (including date when from an earlier day)
  const dir = await mkdtemp(join(tmpdir(), 'logox-round-footer-restore-'));
  try {
    const journal = new Journal(join(dir, 'sessions'));
    const oldStart = new Date(2025, 4, 10, 11, 20, 0).getTime();
    const oldEnd = oldStart + 75_000;
    await journal.append({version: 1, sessionId: 'rs', ownerId: 'logox', activityId: 'hist1', role: 'user', text: 'Earlier task', inputKind: 'human', time: oldStart});
    await journal.append({version: 1, sessionId: 'rs', ownerId: 'logox', activityId: 'hist1', role: 'assistant', text: 'Done earlier.\n\n' + synopsisBlock({title: 'Earlier', summary: 'Finished.'}), time: oldEnd});
    await journal.checkpoint('rs', {activityId: 'hist1', ownerId: 'logox', rootActivityId: 'hist1', inputKind: 'human', source: 'direct', prompt: 'Earlier task', status: 'completed', time: oldStart});

    const config = await loadConfig(dir, {}, {}, dir, dir);
    const actors = new ActorCatalog(dir, {home: dir}); await actors.load();
    const rStore = new RuntimeStore();
    const deliveries = new DeliveryQueue('rs', journal);
    const ensemble = new DynamicEnsemble('rs', rStore, journal, async () => {}, {concurrency: 'actor', deliveries, member: o => actors.find(o), handoff: async () => {}});
    const actorServices = new ActorServices({sessionId: 'rs', catalog: actors, config, journal, deliveries, registry: new ProviderRegistry(config, {}),
      resources: new Resources(dir, {home: dir, boundary: dir}), getSnapshot: () => rStore.getSnapshot(), getActiveTask: () => undefined,
      canReceiveMessage: () => true, requireIdle() {}, approve: async () => false, enqueue: (o, p, s, or) => ensemble.dispatch(o, p, s, or),
      pauseBatch: () => {}, resumeBatch: () => {}});
    const checkpoints = await journal.activeTasks('rs');
    const replay = await replaySession({session: 'rs', journal, store: rStore, ensemble, actors, actorServices, notice: () => {}, checkpoints, owners: ['logox'], savedModels: []});
    await replay.heldTail(); replay.stopHeld();
    const restoredRows = buildStageRows(rStore.getSnapshot(), 'rs', 'logox', 120, {}, null);
    assert.ok(restoredRows.some(r => r.text.includes('✻ Worked for 1m 15s · 2025-05-10 11:21')), allText(restoredRows));
    actorServices.close(); await ensemble.close();
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('4b/4c/4i: anamnesis system failures stay out of timeline without splitting rounds, stop reason follows stopReason, and empty stop blocks drop blank gutter lines', async () => {
  const store = new RuntimeStore();
  const t0 = new Date(2026, 11, 8, 20, 40, 0).getTime();
  const tEnd = t0 + 90_000;
  store.activities.create({sessionId: 's', activityId: 'd1', ownerId: 'logox', kind: 'director', title: 'Main',
    status: 'cancelled', stage: 'Interrupted', stopReason: 'cancelled_by_user',
    detail: 'Director wake report that mentions Director in prose', startedAt: t0, finishedAt: tEnd});
  store.message('s', 'user', 'user', 'Build the page', {activityId: 'd1', inputKind: 'human', time: t0});
  const steps = new Steps(store, {sessionId: 's', activityId: 'd1', ownerId: 'logox'}, () => t0 + 1000);
  const s1 = steps.tool({id: 'sh-a', name: 'Shell', arguments: JSON.stringify({command: 'echo a'})});
  steps.start(s1); steps.finish(s1, 'completed', 'Shell\nExit code: 0\na');
  // Persisted background anamnesis failure in the middle of the round must neither render nor split the round.
  store.system({id: randomUUID(), sessionId: 's', ownerId: 'anamnesis', activityId: 'ana-bg', time: t0 + 2000,
    text: 'Execution failed: Model service temporarily unavailable', presentation: 'timeline', kind: 'model_error'});
  const s2 = steps.tool({id: 'sh-b', name: 'Shell', arguments: JSON.stringify({command: 'echo b'})});
  steps.start(s2); steps.finish(s2, 'completed', 'Shell\nExit code: 0\nb');

  // Empty/header-only cancelled block (4i)
  store.activities.create({sessionId: 's', activityId: 'd2', ownerId: 'logox', kind: 'director', title: 'Short',
    status: 'cancelled', stage: 'Interrupted', stopReason: 'cancelled_by_user', detail: '', startedAt: tEnd + 1000, finishedAt: tEnd + 3000});
  store.message('s', 'user', 'user', 'Quick check', {activityId: 'd2', inputKind: 'human', time: tEnd + 1000});
  store.message('s', 'logox', 'assistant', '', {activityId: 'd2', kind: 'thinking', time: tEnd + 1500, step: {title: 'Thinking', state: 'cancelled', elapsedMs: 0}});

  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {}, null);
  const rendered = allText(rows);
  assert.ok(!rendered.includes('Model service temporarily unavailable'), 'anamnesis failure never shows in timeline');
  // Only two Logox headers total (d1 + d2), never a split third header for d1.
  assert.equal(rows.filter(r => r.messageId.endsWith('-who') && r.text.includes('Logox')).length, 2, rendered);
  // Consecutive Shell calls across the suppressed anamnesis event group into one group row, and one footer ends d1.
  assert.equal(rows.filter(r => r.text.includes('✻ Stopped after 1m 30s')).length, 1, rendered);
  assert.ok(!rendered.includes('Stopped by Director'), 'cancelled_by_user never mislabeled as Stopped by Director');
  assert.ok(rendered.includes('Stopped by user'), rendered);
  // 4i: no blank gutter row right before `▮ Stopped by user` in header-only block d2.
  const d2StopIdx = rows.findIndex(r => r.messageId === 'd2');
  assert.ok(d2StopIdx > 0, rendered);
  assert.notEqual(rows[d2StopIdx - 1]!.text.trim(), '', 'no blank gutter line before stop row in header-only block');

  // Director-stopped activity still renders Stopped by Director when stopReason is cancelled_by_director.
  const dirStopped = new RuntimeStore();
  dirStopped.activities.create({sessionId: 's', activityId: 'd-dir', ownerId: 'logox', kind: 'director', title: 'Sub',
    status: 'cancelled', stage: 'Interrupted', stopReason: 'cancelled_by_director', detail: '', startedAt: tEnd + 4000, finishedAt: tEnd + 5000});
  dirStopped.message('s', 'user', 'user', 'Do work', {activityId: 'd-dir', inputKind: 'human', time: tEnd + 4000});
  const dirStoppedRows = buildStageRows(dirStopped.getSnapshot(), 's', 'logox', 120, {}, null);
  assert.ok(allText(dirStoppedRows).includes('Stopped by Director'), allText(dirStoppedRows));
});

test('4e: Director assignments and resumed prompts hide model scaffolding and show one compact muted metadata line without mutating model text', () => {
  const normalPrompt = [
    'Build pelican-bike.html with smooth 60fps leg IK.',
    '',
    'Brief',
    'You own (may change):',
    '- pelican-bike.html',
    '- tools/',
    '',
    'Plan context:',
    '3 Animation engine & single-file pelican-bike.html [ready] techne  <- your task',
    '',
    '[Teammates on this task right now; ones dispatched later are not announced]',
    '- kalon: Main art SVG | owns: art/pelican-bike.svg',
    '- aletheia: QA | owns: qa/aletheia/',
    'Use ListActors for the current state.',
  ].join('\n');
  const roles = {
    logox: {id: 'logox', name: 'Logox', title: 'Director', symbol: '◈', color: palette.accent},
    techne: {id: 'techne', name: 'Techne', title: 'Builder', symbol: '⊞', color: palette.accent},
    kalon: {id: 'kalon', name: 'Kalon', title: 'Art', symbol: '✧', color: palette.accent},
    aletheia: {id: 'aletheia', name: 'Aletheia', title: 'QA', symbol: '◎', color: palette.accent},
  };
  const parsedNormal = parseAssignmentForDisplay(normalPrompt, roles);
  assert.equal(parsedNormal.body, 'Build pelican-bike.html with smooth 60fps leg IK.');
  assert.equal(parsedNormal.metadata, 'owns: pelican-bike.html, tools/ · plan: Animation engine & single-file pelican-bike.html · teammates: Kalon, Aletheia');

  const resumedPrompt = [
    '[Resuming interrupted Actor task]',
    'Original activity: 070a6fc6-e22a-453b-9af7-8464053a1565',
    'Original goal: ' + normalPrompt,
    'Continuation request: Continue writing the HTML engine step by step.',
    'First check your own history summary and completed tool results, and do only the unfinished part. Keep existing output and do not re-run writes or commands that already succeeded; tool calls that were not fully generated were not executed, and approval denials still stand.',
    '',
    '[Teammates on this task right now; ones dispatched later are not announced]',
    '- kalon: Main art SVG | owns: art/pelican-bike.svg',
    'Use ListActors for the current state.',
  ].join('\n');
  const parsedResumed = parseAssignmentForDisplay(resumedPrompt, roles);
  assert.equal(parsedResumed.body, 'Continue writing the HTML engine step by step.');
  assert.equal(parsedResumed.metadata, 'owns: pelican-bike.html, tools/ · plan: Animation engine & single-file pelican-bike.html · teammates: Kalon');

  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 't1', ownerId: 'techne', kind: 'actor', title: 'Engine', status: 'completed', stage: 'Completed', detail: ''});
  const msgId = store.message('s', 'techne', 'user', resumedPrompt, {activityId: 't1', inputKind: 'director', source: 'logox'});
  const actorWindow = buildStageRows(store.getSnapshot(), 's', 'techne', 140, {}, null, undefined, roles);
  const actorText = allText(actorWindow);
  assert.ok(actorText.includes('Continue writing the HTML engine step by step.'), actorText);
  assert.ok(actorText.includes('owns: pelican-bike.html, tools/ · plan: Animation engine & single-file pelican-bike.html · teammates: Kalon'), actorText);
  assert.ok(!actorText.includes('[Resuming interrupted Actor task]') && !actorText.includes('Original activity:') && !actorText.includes('First check your own history') && !actorText.includes('Use ListActors'), actorText);
  assert.equal(actorWindow.find(r => r.messageId === msgId + '-meta')?.color, palette.muted);
  // Underlying model prompt is completely unchanged.
  assert.equal(store.getSnapshot().messages.find(m => m.id === msgId)?.text, resumedPrompt);
});

test('4h: scratchpad paths shorten relative to the actor scratchpad while workspace and other paths follow existing rules', () => {
  assert.equal(relativeToCwd('C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\logox-scratchpad\\abc123\\7f63f9d0-0138-47ec-9fe1-de42377c33e7\\logox\\qa\\logox\\seam-01.png', 'G:\\proj'),
    'scratchpad/qa/logox/seam-01.png');
  assert.equal(relativeToCwd('/tmp/logox-scratchpad/abc123/sess-1/mkprobe.ps1', '/work/repo'),
    'scratchpad/mkprobe.ps1');
  assert.equal(relativeToCwd('/tmp/logox-scratchpad/abc123/sess-1/pasted/img-1.png', '/work/repo'),
    'scratchpad/pasted/img-1.png');
  assert.equal(relativeToCwd('/other/outside/file.ts', '/work/repo'),
    '/other/outside/file.ts');
});
