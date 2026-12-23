import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config/config.js';
import {Journal} from '../src/store/journal.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {DeliveryQueue} from '../src/actors/delivery-queue.js';
import {palette} from '../src/tui/appearance/theme.js';
import {presentedSegments} from '../src/tui/timeline/row-presentation.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {actionAt, hoveredCardAt} from '../src/tui/timeline/scene.js';
import {jobEndedNotice} from '../src/tools/ShellJobTool/prompt.js';
import {prosocheLabel} from '../src/actors/prosoche.js';
import type {RuntimeNotice} from '../src/runtime/provenance.js';
import {createTestApplication, projectData} from './runtime-fixture.js';
import type {Provider} from '../src/runtime/messages.js';

const provider: Provider = {async respond() {return {message: {role: 'assistant', text: 'Done'}, stop: 'complete'};}};
const label = prosocheLabel({name: 'Techne', worked: '12m', title: 'Fix the parser'}, '14 calls · 2 files');
const body = '[Prosoche] Techne has worked 12m on "Fix the parser" (activity a1). Since the last check: 14 calls, 2 files changed, no progress signal. Recent calls: Read src/a.ts. You may let it continue.';
const notice: RuntimeNotice = {kind: 'prosoche', label, activityId: 'a1'};
const envelope = '[Event e1; collaboration; source techne; activity a1; root a1]\n' + body;
const sid = 'notice-session', act = 'dir-act';

const texts = (rows: ReturnType<typeof buildStageRows>) => rows.map(row => row.text);
const noticeRows = (rows: ReturnType<typeof buildStageRows>) => texts(rows).filter(text => /◌|Recent calls/.test(text));

test('a retried wake repeats the same Prosoche event only once, distinct checks with identical labels stay visible', () => {
  const store = new RuntimeStore();
  const add = (activityId: string, text: string) => store.message(sid, 'logox', 'user', text, {activityId, source: 'techne', inputKind: 'collaboration', notice});
  const first = add('failed', envelope);
  add('retry', envelope);
  const next = add('later', envelope.replace('e1;', 'e2;'));
  const rows = buildStageRows(store.getSnapshot(), sid, 'logox', 100, {}, null);
  assert.deepEqual(rows.filter(row => row.text.includes('◌')).map(row => row.messageId), [first, next]);
});

test('Shell exits keep the speaker, show failures in red and separate the following answer', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: sid, activityId: act, ownerId: 'logox', kind: 'director', title: 'Work', status: 'running', stage: '', detail: ''});
  store.message(sid, 'user', 'user', 'Run', {activityId: act, inputKind: 'human'});
  store.message(sid, 'logox', 'assistant', 'Working', {activityId: act});
  for (const label of ['Shell · job-1 exited 0', 'Shell · job-2 failed (exit 3)']) {
    store.message(sid, 'logox', 'user', 'details', {activityId: act, source: 'runtime', inputKind: 'collaboration', notice: {kind: 'shell', label}});
  }
  store.message(sid, 'logox', 'assistant', 'Answer', {activityId: act});
  const rows = buildStageRows(store.getSnapshot(), sid, 'logox', 100, {}, null);
  assert.deepEqual(noticeRows(rows).map(s => s.trim()), ['◌ Shell · job-1 exited 0', '◌ Shell · job-2 failed (exit 3)']);
  assert.equal(rows.filter(row => row.railGlyph === '◈').length, 1);
  assert.ok(rows.find(row => row.text.includes('job-2'))!.segments!.some(s => s.color === palette.error));
  assert.equal(rows[rows.findIndex(row => row.text === 'Answer') - 1]!.tone, 'spacer');
});

test('a late receipt hangs under the right Shell, folds independently, and keeps the log literal', () => {
  const store = new RuntimeStore();
  const base = {sessionId: sid, ownerId: 'logox', kind: 'director' as const, title: 'Work', status: 'completed' as const, stage: '', detail: ''};
  store.activities.create({...base, activityId: act});
  store.message(sid, 'logox', 'user', 'Run', {activityId: act, inputKind: 'human'});
  const jobId = 'job-3', launchId = 'launch';
  const launch = store.message(sid, 'logox', 'assistant', 'Shell\nStarted', {activityId: act, kind: 'tool', step: {title: 'Shell', state: 'completed', elapsedMs: 0,
    call: {id: launchId, name: 'Shell', arguments: '{"command":"npm run build"}'}, facts: {command: {jobId, state: 'running'}}}});
  const next = store.message(sid, 'logox', 'assistant', 'Other work', {activityId: act});
  store.activities.create({...base, activityId: 'later'});
  store.message(sid, 'logox', 'user', 'Next round', {activityId: 'later', inputKind: 'human'});
  const draw = (folds = {}, hover: string | null = null) => buildStageRows(store.getSnapshot(), sid, 'logox', 96, folds, hover);
  draw();
  const call = {id: 'query', name: 'ShellJob', arguments: '{"id":"job-3"}'};
  const query = store.message(sid, 'logox', 'assistant', 'ShellJob', {activityId: 'later', kind: 'tool',
    step: {title: 'ShellJob', state: 'running', elapsedMs: 0, call}});
  const running = draw();
  assert.ok(running.findIndex(row => row.messageId === query) > running.findIndex(row => row.messageId === next));
  store.updateMessage(query, {text: 'ShellJob\nstill working', step: {title: 'ShellJob', state: 'completed', elapsedMs: 0,
    call, facts: {launchId, command: {jobId, state: 'running'}}}});
  const complete = draw();
  assert.equal(complete.findIndex(row => row.messageId === query), complete.findIndex(row => row.messageId === launch) + 1);
  draw();
  const text = jobEndedNotice({id: jobId, starter: 'Logox', command: 'npm run build', tail: '**literal**', exitCode: 2, runMs: 6300, logPath: undefined, audience: 'owner'});
  const add = (sourceId: string) => store.message(sid, 'logox', 'user', text, {activityId: 'later', inputKind: 'collaboration', source: 'runtime',
    notice: {kind: 'shell', jobId, launchId: sourceId, label: 'Shell · job-3 failed (exit 2)'}});
  const receipt = add(launchId);
  const folded = draw(), from = folded.findIndex(row => row.messageId === launch);
  assert.deepEqual(folded.slice(from, from + 3).map(row => row.messageId), [launch, query, receipt]);
  assert.ok(folded.findIndex(row => row.messageId === next) > from + 2);
  assert.match(folded[from + 1]!.text, /⎿ job-3 · Job running/);
  const cells = (row: typeof folded[number]) => presentedSegments(row, 0, null).map(piece => piece.text).join('');
  for (const row of [folded[from + 1]!, folded[from + 2]!]) assert.equal(cells(row).indexOf('⎿'), cells(folded[from]!).indexOf('▮') + 2, 'two columns under its Shell row, like every corner');
  assert.match(folded[from + 2]!.text, /⎿ job-3 failed/);
  assert.equal(folded.filter(row => row.messageId === receipt).length, 1);
  assert.equal(folded[from + 2]!.bg, undefined);
  const open = draw({[receipt]: true});
  const head = open[from + 2]!, log = open.find(row => row.text.includes('**literal**'))!;
  assert.ok(head.bg && head.bg === log.bg);
  assert.ok(head.segments?.some(piece => piece.color === palette.error));
  assert.equal(actionAt(log, 89)?.foldId, receipt);
  assert.equal(hoveredCardAt(log, 89), null);
  assert.doesNotMatch(texts(open).join('\n'), /Continue your task|still working/);
  assert.match(texts(draw({[query]: true})).join('\n'), /still working/);
  assert.ok(text.endsWith('Continue your task with this result.'));
  const unrelated = add('another-call');
  const orphan = draw({[unrelated]: true});
  assert.match(orphan.find(row => row.messageId === unrelated)!.text, /◌ Shell/);
  assert.equal(orphan.filter(row => row.text.includes('⎿ job-3 failed')).length, 1);
  assert.deepEqual(texts(orphan), texts(buildStageRows(structuredClone(store.getSnapshot()), sid, 'logox', 96, {[unrelated]: true}, null)));
});

test('label is built from the check facts', () => {
  assert.equal(label, 'Prosoche · Techne 12m on "Fix the parser" · 14 calls · 2 files');
  assert.match(prosocheLabel({name: 'Techne', worked: '1h', title: 'x'.repeat(80)}, 'straggler · progressing'), /"x{47}…" · straggler/);
});

test('a delivery notice is its own ledger entry (never merged with peer traffic) and drains as a notice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-notice-q-'));
  try {
    const journal = new Journal(join(dir, 'journal')), queue = new DeliveryQueue(sid, journal);
    await queue.enqueue({ownerId: 'logox', source: 'techne', kind: 'collaboration', inputKind: 'collaboration', text: body, notice});
    await queue.enqueue({ownerId: 'logox', source: 'kalon', kind: 'collaboration', inputKind: 'collaboration', text: '[Message from Kalon]\nHello'});
    await queue.enqueue({ownerId: 'logox', targetActivityId: act, source: 'runtime', kind: 'collaboration', inputKind: 'collaboration',
      text: 'exit details', notice: {kind: 'shell', label: 'Shell · job-1 exited 0'}});
    const drained = await queue.drain('logox', act);
    assert.deepEqual(drained.notices.map(item => [item.notice.kind, item.source]), [['prosoche', 'techne']]);
    assert.match(drained.notices[0]!.text, /^\[Event .*source techne/);
    const entries = (await journal.load(sid, 'logox')).filter(entry => entry.role === 'user');
    assert.equal(entries.length, 3);
    assert.equal(entries.find(entry => entry.notice?.kind === 'shell')!.deliveryIds?.length, 1);
    assert.equal(entries.filter(entry => entry.notice).length, 2);
    assert.equal(entries.find(entry => entry.notice)!.text.includes('Kalon'), false);
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('live and restored notices draw the same dim row, never a peer block, expandable', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-notice-row-')));
  try {
    const journal = new Journal(join(await projectData(cwd, cwd), 'state', 'sessions'));
    await journal.checkpoint(sid, {activityId: act, ownerId: 'logox', prompt: 'Go', source: 'logox', status: 'completed', time: 1000, rootActivityId: act, inputKind: 'human', stopReason: 'completed'});
    await journal.append({version: 1, sessionId: sid, time: 1001, ownerId: 'logox', role: 'user', activityId: act, source: 'logox', inputKind: 'human', text: 'Go', message: {role: 'user', text: 'Go'}});
    await journal.append({version: 1, sessionId: sid, time: 1500, ownerId: 'logox', role: 'user', activityId: act, source: 'techne', inputKind: 'collaboration', notice,
      text: envelope, message: {role: 'user', text: envelope}, deliveryIds: ['e1']});
    await journal.append({version: 1, sessionId: sid, time: 2000, ownerId: 'logox', role: 'assistant', activityId: act, text: 'Noted.', message: {role: 'assistant', text: 'Noted.'}});
    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
    const app = await createTestApplication({cwd, config, provider, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'), sessionId: sid, resume: true});
    try {
      const restored = app.store.getSnapshot();
      const restoredMessage = restored.messages.find(message => message.notice);
      assert.ok(restoredMessage, 'the ledger entry restores with its notice field');
      assert.deepEqual(restoredMessage.notice, notice);

      // The live store as the drain fills it: same fields, same text.
      const live = new RuntimeStore();
      live.activities.create({sessionId: sid, activityId: act, ownerId: 'logox', kind: 'director', title: 'Go', status: 'completed', stage: '', detail: '', inputKind: 'human'});
      live.message(sid, 'logox', 'user', 'Go', {activityId: act, source: 'logox', inputKind: 'human'});
      const liveId = live.message(sid, 'logox', 'user', envelope, {activityId: act, source: 'techne', inputKind: 'collaboration', notice});
      live.message(sid, 'logox', 'assistant', 'Noted.', {activityId: act});

      const folded = {live: buildStageRows(live.getSnapshot(), sid, 'logox', 100, {}, null), restored: buildStageRows(restored, sid, 'logox', 100, {}, null)};
      assert.deepEqual(noticeRows(folded.live), noticeRows(folded.restored), 'live and restored draw identically');
      assert.match(noticeRows(folded.live)[0]!, /^\s*◌ Prosoche · Techne 12m on "Fix the parser" · 14 calls · 2 files\s*$/);
      assert.equal(noticeRows(folded.live).length, 1, 'one row while folded');
      assert.equal(texts(folded.live).some(text => /^\W*Techne\W*$/.test(text)), false, 'no peer header naming the checked actor');
      const row = folded.live.find(item => item.text.includes('◌'))!;
      assert.equal(row.action?.kind, 'toggle_fold'); assert.equal(row.action?.foldId, liveId);

      const open = (store: RuntimeStore | typeof restored, id: string) => buildStageRows('getSnapshot' in store ? store.getSnapshot() : store, sid, 'logox', 100, {[id]: true}, null);
      const restoredId = restoredMessage.id;
      const expanded = {live: open(live, liveId), restored: open(restored, restoredId)};
      assert.deepEqual(noticeRows(expanded.live), noticeRows(expanded.restored));
      assert.ok(noticeRows(expanded.live).length > 1 && noticeRows(expanded.live)[0]!.includes('▾'), 'opens to the full notice text');
      assert.ok(texts(expanded.live).some(text => text.includes('Recent calls')));
      assert.equal(texts(expanded.live).some(text => text.includes('[Event')), false, 'the provenance line never shows');
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});

