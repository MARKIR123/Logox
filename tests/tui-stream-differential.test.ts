import test from 'node:test';
import assert from 'node:assert/strict';
import {immutable, type RuntimeSnapshot} from '../src/runtime/contracts.js';
import {Steps} from '../src/runtime/steps.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {applyThemePreset, loadThemePresets} from '../src/config/theme-presets.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {expanderId, interactionOptionId, toolRunFoldId} from '../src/tui/timeline/fold-id.js';
import {layoutMarkdown} from '../src/tui/timeline/markdown.js';
import type {RowDocument} from '../src/tui/timeline/row-document.js';
import {decorateRow} from '../src/tui/timeline/row-presentation.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {buildStageDocument, buildStageRows, stageFoldIds, stageScrollerIndex, type StageControls} from '../src/tui/timeline/stage.js';
import {overlayView} from '../src/tui/timeline/timeline-overlay.js';
import {viewport, type Anchor} from '../src/tui/timeline/viewport.js';

const sessionId = 'four-streams';
const owners = ['logox', 'techne', 'kalon', 'aletheia'] as const;
const now = 1_800_000_000_000;

// A fresh session key bypasses both the previous projection and the checkpoint for this window.
// Cloning also gives every activity, step and message a new identity for the row-level WeakMaps.
function coldSnapshot(snapshot: RuntimeSnapshot, key: string): RuntimeSnapshot {
  const copy = structuredClone(snapshot);
  return immutable({...copy,
    messages: copy.messages.map(message => ({...message, sessionId: key})),
    activities: copy.activities.map(activity => ({...activity, sessionId: key})),
    interactions: copy.interactions.map(interaction => ({...interaction, sessionId: key})),
  });
}

function frame(rows: readonly SceneRow[], width: number, hovered: string | null) {
  const ordered = [...new Set(rows.flatMap(row => row.action?.foldId ? [row.action.foldId] : []))];
  assert.deepEqual(stageFoldIds(rows), ordered);
  const encode = (row: SceneRow, i: number) =>
    encodeRow(decorateRow(row, now), i, null, width, row.hover?.foldId === hovered);
  const slice = (anchor: SceneRow | null) => {
    const view = overlayView({rows, width, height: 7, anchor, baseline: 3});
    return {...view, rows: view.rows.map(encode)};
  };
  return {
    scroller: stageScrollerIndex(rows),
    tail: slice(null),
    reading: slice(rows[2] ?? null),
    // Selection and Markdown source positions are prototype getters, invisible to object spread.
    rows: rows.map((row, i) => ({
      ...row, selectionCells: row.selectionCells, sourceCells: row.sourceCells,
      glow: row.glow && {id: row.glow.id, segments: row.glow.paint(1)}, encoded: encode(row, i),
    })),
  };
}

test('four interleaved streams match cold stage rows through tool changes, window switches and history removal', t => {
  t.mock.timers.enable({apis: ['Date'], now});
  const store = new RuntimeStore();
  const checks: Array<() => void> = [];
  const capture = (label: string, view = 'logox', width = 96, folds: Record<string, boolean> = {}, hovered: string | null = null) => {
    store.flush();
    const snapshot = store.getSnapshot();
    const streamed = buildStageRows(snapshot, sessionId, view, width, folds, hovered);
    const rows = buildStageRows(snapshot, sessionId, view, width, folds, hovered, {}, undefined, {}, streamed);
    assert.equal(rows, streamed, label + ' should reuse the exact delivered frame');
    const actual = frame(rows, width, hovered);
    const key = 'cold-' + checks.length;
    // Replay only after the warm sequence so the reference builds cannot evict the caches under test.
    checks.push(() => {
      const cold = coldSnapshot(snapshot, key);
      // Evict the 12 string-keyed Markdown prefixes too, using unrelated sources and widths.
      for (let i = 0; i < 12; i++) layoutMarkdown(key + '/' + i, 220 + i);
      const fresh = buildStageRows(cold, key, view, width, folds, hovered);
      const expected = frame(fresh, width, hovered);
      const where = `${key}: ${label}, ${view} at ${width}`;
      assert.equal(actual.rows.length, expected.rows.length, where);
      actual.rows.forEach((row, i) => assert.deepEqual(row, expected.rows[i], where + ' row ' + i));
      assert.deepEqual(actual.scroller, expected.scroller, where + ' scroller');
      assert.deepEqual(actual.tail, expected.tail, where + ' tail');
      assert.deepEqual(actual.reading, expected.reading, where + ' reading');
    });
    return rows;
  };

  for (const activityId of ['oldest', 'previous']) {
    store.activities.create({sessionId, activityId, ownerId: 'logox', kind: 'director',
      title: activityId, status: 'completed', stage: 'Completed', detail: '', startedAt: now - 9000, finishedAt: now - 8000});
    store.message(sessionId, 'logox', 'user', 'Check ' + activityId, {activityId, inputKind: 'human'});
    store.message(sessionId, 'logox', 'assistant', 'Done.\n\n<synopsis>Checked ' + activityId + '</synopsis>', {activityId});
  }
  for (const ownerId of owners) {
    const activityId = ownerId + '-live';
    const director = ownerId === 'logox';
    store.activities.create({sessionId, activityId, ownerId, title: 'Inspect ' + ownerId,
      status: 'running', stage: 'Replying', detail: '', startedAt: now - 3000,
      ...(director ? {kind: 'director', inputKind: 'human'} as const : {
        kind: 'actor', inputKind: 'director', parentActivityId: 'logox-live', rootActivityId: 'logox-live',
        taskTitle: 'Inspect ' + ownerId, batchId: 'batch',
      } as const)});
    store.message(sessionId, ownerId, 'user', 'Inspect ' + ownerId, {activityId,
      inputKind: director ? 'human' : 'director', ...(!director ? {source: 'logox'} : {})});
  }
  const steps = new Steps(store, {sessionId, activityId: 'techne-live', ownerId: 'techne'});
  const tools = Array.from({length: 8}, (_, i) => {
    const id = steps.tool({id: 'edit-' + i, name: 'Edit',
      arguments: JSON.stringify({file_path: 'file-' + i + '.ts', old_string: 'a', new_string: 'b\nc'})});
    steps.start(id);
    if (i < 7) steps.finish(id, 'completed', 'Edit\nok');
    return id;
  });
  const run = toolRunFoldId(tools[0]!);
  const open = {'techne-live': true, [run]: true};
  const live = capture('running tool', 'techne');
  assert.ok(live.some(row => row.messageId === run && row.text.includes('8 edits')));
  assert.ok(live.some(row => row.text.includes('file-7.ts')), 'the current group shows the running edit');
  capture('nested live run', 'logox', 96, open);
  steps.finish(tools[7]!, 'completed', 'Edit\nok');
  capture('tool settled', 'techne');

  const streams = owners.map(owner => store.message(sessionId, owner, 'assistant', owner + ' reply: ', {activityId: owner + '-live'}));
  assert.ok(capture('finished group', 'techne').some(row => row.messageId === run && row.text.includes('8 edits')));
  capture('expanded group', 'techne', 96, open, run);
  capture('all streams', 'logox', 96, open);
  for (const id of streams) store.appendMessage(id, 'Ready. ');
  capture('one publish for four owners', 'logox', 96, open);
  // The renderer can miss a publication while another window owns the screen.
  // The last append alone must not hide earlier changes in the expanded actor.
  store.appendMessage(streams[1]!, ' First update.');
  store.flush();
  store.appendMessage(streams[0]!, ' Second update.');
  capture('skipped actor publication', 'logox', 96, open);
  store.appendMessage(streams[2]!, ' Third update.');
  capture('preserve another actor transcript', 'logox', 96, open);
  let seed = 0x51a7;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (const [index, part] of ['**bold', '** 中文🙂', '\n\n- item ', 'one\n- two', '\n\nFinal answer.'].entries()) {
    const remaining = [...streams];
    while (remaining.length) {
      const [id] = remaining.splice(Math.floor(random() * remaining.length), 1);
      store.appendMessage(id!, part);
      if (remaining.length && random() < 0.45) capture('partial batch ' + index, 'logox', 96, open);
    }
    capture('batch ' + index, 'logox', 96, open);
    capture('switch ' + index, owners[1 + index % 3]!, 48, open);
  }
  capture('actor before background update', 'techne', 48, open);
  store.appendMessage(streams[2]!, ' Background progress.');
  capture('actor after background update', 'techne', 48, open);
  capture('fold actor');
  capture('narrow open actor', 'logox', 42, open, 'techne-live');
  capture('restore width', 'logox', 96, open);
  for (const owner of ['kalon', 'techne', 'aletheia', 'logox']) {
    store.activities.update(sessionId, owner + '-live', {status: 'completed', stage: 'Completed'});
    capture('finished ' + owner, 'logox', 96, open);
  }
  for (const activityId of ['next', 'last']) {
    store.activities.create({sessionId, activityId, ownerId: 'logox', kind: 'director',
      title: activityId, status: 'completed', stage: 'Completed', detail: '', startedAt: now - 500, finishedAt: now});
    store.message(sessionId, 'logox', 'user', 'Check ' + activityId, {activityId, inputKind: 'human'});
    store.message(sessionId, 'logox', 'assistant', 'Reviewed.', {activityId});
    capture('extend settled prefix ' + activityId, 'logox', 96, open);
  }
  store.purgeActivity(sessionId, 'oldest');
  assert.ok(!capture('trim prefix', 'logox', 96, open).some(row => row.text.includes('oldest')));
  capture('return after trim', 'techne', 48, open);
  store.clearTimeline(sessionId);
  capture('cleared');
  for (const check of checks) check();
});

test('incremental buildStageDocument matches cold document and cold stage rows across active approvals, questions, scripts, external reports, scroll, layout updates and window switches', t => {
  t.mock.timers.enable({apis: ['Date'], now});
  loadThemePresets();
  const id = 'active-interactions-diff';
  const store = new RuntimeStore();
  type Responses = NonNullable<Parameters<typeof buildStageDocument>[6]>;

  // Settled historical rounds (including an external report in the settled prefix)
  for (let r = 0; r < 4; r++) {
    const aid = 'past-' + r;
    store.activities.create({sessionId: id, activityId: aid, ownerId: 'logox', kind: 'director',
      title: 'Past ' + r, status: 'completed', stage: 'Completed', detail: '', startedAt: now - 10_000 + r * 500, finishedAt: now - 9_600 + r * 500});
    store.message(id, 'logox', 'user', 'Historical prompt ' + r, {activityId: aid, inputKind: 'human', time: now - 10_000 + r * 500});
    if (r === 1) {
      store.system({id: 'ext-prefix', sessionId: id, ownerId: 'logox', time: now - 9_900 + r * 500, presentation: 'timeline',
        title: 'Prefix audit', text: 'Verified earlier step.', externalReport: {source: 'orca', sender: 'Orca Prefix', key: 'prefix-k'}});
    }
    store.message(id, 'logox', 'assistant', 'Historical reply ' + r + '.\n\n<synopsis>Done ' + r + '</synopsis>', {activityId: aid, time: now - 9_700 + r * 500});
  }
  // Historical settled round in Techne's own window so Techne also has a settled prefix
  store.activities.create({sessionId: id, activityId: 'techne-past', ownerId: 'techne', kind: 'actor', inputKind: 'human',
    title: 'Past techne', status: 'completed', stage: 'Completed', detail: '', startedAt: now - 8_000, finishedAt: now - 7_500});
  store.message(id, 'techne', 'user', 'Earlier Techne task', {activityId: 'techne-past', inputKind: 'human', time: now - 8_000});
  store.message(id, 'techne', 'assistant', 'Finished earlier Techne task.', {activityId: 'techne-past', time: now - 7_600});

  // Live concurrent Director + Techne + Kalon round
  store.activities.create({sessionId: id, activityId: 'd-live', ownerId: 'logox', kind: 'director', inputKind: 'human',
    title: 'Active review', status: 'running', stage: 'Working', detail: '', startedAt: now - 2_000});
  store.activities.create({sessionId: id, activityId: 't-live', ownerId: 'techne', kind: 'actor', inputKind: 'director',
    rootActivityId: 'd-live', parentActivityId: 'd-live', title: 'Patch stage', taskTitle: 'Patch stage', batchId: 'b1',
    status: 'running', stage: 'Working', detail: '', startedAt: now - 1_900});
  store.activities.create({sessionId: id, activityId: 'k-live', ownerId: 'kalon', kind: 'actor', inputKind: 'director',
    rootActivityId: 'd-live', parentActivityId: 'd-live', title: 'Audit UI', taskTitle: 'Audit UI', batchId: 'b1',
    status: 'running', stage: 'Working', detail: '', startedAt: now - 1_800});
  store.message(id, 'logox', 'user', 'Fix active approvals and audit UI', {activityId: 'd-live', inputKind: 'human', time: now - 2_000});
  store.message(id, 'techne', 'user', 'Patch stage.ts', {activityId: 't-live', inputKind: 'director', source: 'logox', time: now - 1_900});
  store.message(id, 'kalon', 'user', 'Audit layout', {activityId: 'k-live', inputKind: 'director', source: 'logox', time: now - 1_800});

  const kalonSteps = new Steps(store, {sessionId: id, activityId: 'k-live', ownerId: 'kalon'});
  const kalonThought = kalonSteps.thinking();
  const kalonReply = store.message(id, 'kalon', 'assistant', 'Kalon checking ', {activityId: 'k-live', time: now - 1_700});

  const docs = new Map<string, RowDocument>();
  const checks: Array<() => void> = [];
  let coldSeq = 0;
  let activeTheme = 'logox-dark';
  const setTheme = (name: string) => {activeTheme = name; applyThemePreset(name);};

  const docRows = (doc: RowDocument): SceneRow[] => {
    const out: SceneRow[] = [];
    for (let i = 0; i < doc.blocks.length; i++) {
      const start = doc.bit.prefixSum(i);
      const rows = doc.blockRows(i);
      for (let j = 0; j < rows.length; j++) out.push(doc.rowAt(start + j)!);
    }
    return out;
  };
  const snapshotFrame = (source: RowDocument | readonly SceneRow[], width: number, hovered: string | null, anchor: Anchor | null) => {
    const rows = source instanceof Array ? source : docRows(source as RowDocument);
    const encode = (row: SceneRow, i: number) =>
      encodeRow(decorateRow(row, now), i, null, width, row.hover?.foldId === hovered);
    const scroller = stageScrollerIndex(source);
    const rounds = scroller?.rounds.map(r => [r.index, r.startRow, r.endRow, r.headerMessageId, r.prompt, r.synopsis]);
    const tail = overlayView({rows: source, width, height: 10, anchor: null, baseline: 4});
    const scrolled = overlayView({rows: source, width, height: 10, anchor, baseline: 4});
    return {
      totalRows: scroller?.totalRows,
      rounds,
      foldIds: stageFoldIds(rows),
      tail: {start: tail.start, following: tail.following, overlay: tail.overlay, rows: tail.rows.map((r, i) => encode(r as SceneRow, tail.start + i))},
      scrolled: {start: scrolled.start, following: scrolled.following, overlay: scrolled.overlay, rows: scrolled.rows.map((r, i) => encode(r as SceneRow, scrolled.start + i))},
      rows: rows.map((row, i) => ({
        messageId: row.messageId, line: row.line, text: row.text, tone: row.tone, foldHead: row.foldHead,
        action: row.action, hover: row.hover, hits: row.hits,
        selectionCells: row.selectionCells, sourceCells: row.sourceCells,
        encoded: encode(row, i),
      })),
    };
  };

  const verify = (
    label: string,
    opts: {
      view?: string; width?: number; folds?: Record<string, boolean>; hovered?: string | null;
      responses?: Responses; controls?: StageControls; focusReqId?: string;
    } = {},
  ) => {
    store.flush();
    const view = opts.view ?? 'logox';
    const width = opts.width ?? 96;
    const folds = opts.folds ?? {};
    const hovered = opts.hovered ?? null;
    const responses = opts.responses ?? {};
    const controls = opts.controls ?? {};
    const theme = activeTheme;
    const snap = store.getSnapshot();
    const doc = buildStageDocument(snap, id, view, width, folds, hovered, responses, undefined, controls, docs.get(view));
    docs.set(view, doc);

    const idxDoc = opts.focusReqId ? doc.findIndex(r => r.messageId === opts.focusReqId) : -1;
    const anchor: Anchor | null = idxDoc >= 0 ? {messageId: '__top__', line: Math.max(0, idxDoc - 1)} : {messageId: '__top__', line: 2};
    const actual = snapshotFrame(doc, width, hovered, anchor);
    const kDoc = 'cold-doc-' + coldSeq++;
    const kRows = 'cold-rows-' + coldSeq++;
    const focusReqId = opts.focusReqId;
    // Replay cold builds after the warm sequence so cold session keys do not evict lastProjections.
    checks.push(() => {
      applyThemePreset(theme);
      const freshDoc = buildStageDocument(coldSnapshot(snap, kDoc), kDoc, view, width, folds, hovered, responses, undefined, controls);
      const freshRows = buildStageRows(coldSnapshot(snap, kRows), kRows, view, width, folds, hovered, responses, undefined, controls);
      if (focusReqId) {
        const idxColdDoc = freshDoc.findIndex(r => r.messageId === focusReqId);
        const idxColdRows = freshRows.findIndex(r => r.messageId === focusReqId);
        assert.equal(idxDoc, idxColdDoc, `${label}: focusRequest findIndex(${focusReqId}) vs cold doc`);
        assert.equal(idxDoc, idxColdRows, `${label}: focusRequest findIndex(${focusReqId}) vs cold rows`);
      }
      const expDoc = snapshotFrame(freshDoc, width, hovered, anchor);
      const expRows = snapshotFrame(freshRows, width, hovered, anchor);

      assert.equal(actual.rows.length, expDoc.rows.length, `${label} vs cold doc row count`);
      actual.rows.forEach((row, i) => assert.deepEqual(row, expDoc.rows[i], `${label} vs cold doc row ${i}`));
      assert.deepEqual(actual.rounds, expDoc.rounds, `${label} vs cold doc scroller rounds`);
      assert.equal(actual.totalRows, expDoc.totalRows, `${label} vs cold doc totalRows`);
      assert.deepEqual(actual.foldIds, expDoc.foldIds, `${label} vs cold doc foldIds`);
      assert.deepEqual(actual.tail, expDoc.tail, `${label} vs cold doc tail overlay`);
      assert.deepEqual(actual.scrolled, expDoc.scrolled, `${label} vs cold doc scrolled overlay`);

      assert.equal(actual.rows.length, expRows.rows.length, `${label} vs cold rows row count`);
      actual.rows.forEach((row, i) => assert.deepEqual(row, expRows.rows[i], `${label} vs cold rows row ${i}`));
      assert.deepEqual(actual.rounds, expRows.rounds, `${label} vs cold rows scroller rounds`);
      assert.deepEqual(actual.foldIds, expRows.foldIds, `${label} vs cold rows foldIds`);
      assert.deepEqual(actual.tail.rows, expRows.tail.rows, `${label} vs cold rows tail overlay rows`);
      assert.equal(actual.tail.start, expRows.tail.start, `${label} vs cold rows tail start`);
      assert.equal(actual.tail.overlay.sticky, expRows.tail.overlay.sticky, `${label} vs cold rows tail sticky`);
      assert.deepEqual(actual.scrolled.rows, expRows.scrolled.rows, `${label} vs cold rows scrolled overlay rows`);
      assert.equal(actual.scrolled.start, expRows.scrolled.start, `${label} vs cold rows scrolled start`);
      assert.equal(actual.scrolled.overlay.sticky, expRows.scrolled.overlay.sticky, `${label} vs cold rows scrolled sticky`);
    });
    return doc;
  };

  try {
    setTheme('logox-dark');
    // 1. Cold baseline (before approvals)
    const baseDoc = verify('baseline');
    const prefixBlock = baseDoc.blocks[0];
    const techneBase = verify('techne baseline', {view: 'techne'});
    const technePrefix = techneBase.blocks[0];

    // 2. Open permission approval on Techne (even when Techne card was explicitly folded!)
    const perm1 = store.interactions.open({sessionId: id, ownerId: 'techne', activityId: 't-live', kind: 'permission',
      title: 'Run tests', tool: 'Shell', arguments: {command: 'npm test -- --filter timeline', description: 'Run timeline test suite'}, reason: 'Execute shell command'});
    const foldsClosed = {'t-live': false, 'k-live': true};
    let d = verify('open techne approval', {folds: foldsClosed, focusReqId: perm1.requestId});
    assert.ok(docRows(d).some(r => r.text.includes('Run timeline test suite') || r.text.includes('npm test -- --filter timeline')));
    const stablePrefix = d.blocks[0];

    // 3. Hover approval option, move hover, clear hover — exact doc reuse
    const hoverOpt1 = interactionOptionId(perm1.requestId, 1);
    const hoverOpt2 = interactionOptionId(perm1.requestId, 2);
    const dHover1 = verify('hover option 1', {folds: foldsClosed, hovered: hoverOpt1, focusReqId: perm1.requestId});
    assert.equal(dHover1, d);
    assert.equal(dHover1.blocks[0], stablePrefix);
    const dHover2 = verify('hover option 2', {folds: foldsClosed, hovered: hoverOpt2, focusReqId: perm1.requestId});
    assert.equal(dHover2, d);
    const dHoverClear = verify('hover clear', {folds: foldsClosed, hovered: null, focusReqId: perm1.requestId});
    assert.equal(dHoverClear, d);

    // 4. Selection move, deny note typing, error, and explicit shortcut focus
    const rSel = {[perm1.requestId]: {questionIndex: 0, selected: 1, text: '', error: ''}};
    d = verify('approval selection move', {folds: foldsClosed, responses: rSel, controls: {activeShortcutsId: perm1.requestId}, focusReqId: perm1.requestId});
    assert.equal(d.blocks[0], stablePrefix);
    const rDeny = {[perm1.requestId]: {questionIndex: 0, selected: 2, text: 'Run targeted test instead', noting: true, error: 'Explain before denying'}};
    d = verify('approval deny note + error', {folds: foldsClosed, responses: rDeny, controls: {activeShortcutsId: perm1.requestId}, focusReqId: perm1.requestId});
    assert.equal(d.blocks[0], stablePrefix);
    assert.ok(docRows(d).some(r => r.text.includes('Run targeted test instead')));
    assert.ok(docRows(d).some(r => r.text.includes('Explain before denying')));

    // 5. Concurrent companion streaming (text, thinking, drafting, phase) + Director prose after actor card with pending approval
    store.appendMessage(kalonReply, 'details ');
    d = verify('concurrent kalon stream while approval active', {folds: foldsClosed, responses: rDeny, controls: {activeShortcutsId: perm1.requestId}, focusReqId: perm1.requestId});
    assert.equal(d.blocks[0], stablePrefix);
    kalonSteps.drafting(kalonThought, {tool: 'Edit', target: 'stage.ts', chars: 320});
    d = verify('concurrent kalon drafting', {folds: foldsClosed, responses: rDeny, controls: {activeShortcutsId: perm1.requestId}});
    assert.equal(d.blocks[0], stablePrefix);
    kalonSteps.phase('tool');
    d = verify('concurrent kalon phase', {folds: foldsClosed, responses: rDeny, controls: {activeShortcutsId: perm1.requestId}});
    assert.equal(d.blocks[0], stablePrefix);
    const directorProse = store.message(id, 'logox', 'assistant', 'Monitoring approval while Kalon works.', {activityId: 'd-live', time: now - 1_500});
    d = verify('director prose after actor approval', {folds: foldsClosed, responses: rDeny, controls: {activeShortcutsId: perm1.requestId}});
    assert.equal(d.blocks[0], stablePrefix);
    store.appendMessage(directorProse, ' Ready.');
    d = verify('director prose stream while approval active', {folds: foldsClosed, responses: rDeny, controls: {activeShortcutsId: perm1.requestId}});
    assert.equal(d.blocks[0], stablePrefix);

    // 6. Second pending approval (top-level Director approval -> multi 1/2 & 2/2 with cycle controls)
    const perm2 = store.interactions.open({sessionId: id, ownerId: 'logox', activityId: 'd-live', kind: 'permission',
      title: 'Edit file', tool: 'Edit', arguments: {file_path: 'src/tui/timeline/stage.ts', old_string: 'a', new_string: 'b'}, reason: 'Modify stage.ts'});
    d = verify('two concurrent approvals', {folds: foldsClosed, responses: rDeny, controls: {activeShortcutsId: perm2.requestId}, focusReqId: perm2.requestId});
    assert.equal(d.blocks[0], stablePrefix);
    assert.ok(docRows(d).some(r => r.text.includes('1/2')));
    assert.ok(docRows(d).some(r => r.text.includes('2/2')));

    // 7. External report arriving in tail while approvals active (folded and expanded)
    store.system({id: 'ext-tail', sessionId: id, ownerId: 'logox', time: now - 1_400, presentation: 'timeline',
      title: 'External check', text: '## Report\n\nAll invariants verified.', externalReport: {source: 'orca', sender: 'Orca Reviewer', key: 'tail-k'}});
    d = verify('external report in tail folded', {folds: foldsClosed, responses: rDeny, focusReqId: perm2.requestId});
    assert.equal(d.blocks[0], stablePrefix);
    const extOpenFolds = {...foldsClosed, [expanderId('ext-tail')]: true};
    d = verify('external report in tail expanded', {folds: extOpenFolds, responses: rDeny, focusReqId: perm2.requestId});
    assert.ok(docRows(d).some(r => r.text.includes('All invariants verified.')));
    const postExtPrefix = d.blocks[0];

    // 8. Script tool with nested scriptCallId permission inside Kalon's open actor card
    const scriptId = kalonSteps.tool({id: 'sc-1', name: 'Script', arguments: JSON.stringify({description: 'Inspect layout', code: 'return 1'})});
    kalonSteps.start(scriptId);
    kalonSteps.script(scriptId, [{wave: 0, state: 'waiting', elapsedMs: 10, call: {id: 'sc-child-1', name: 'Shell', arguments: '{"command":"echo hi"}'}, text: ''}]);
    const permScript = store.interactions.open({sessionId: id, ownerId: 'kalon', activityId: 'k-live', kind: 'permission',
      title: 'Run script child', tool: 'Shell', arguments: {command: 'echo hi'}, reason: 'Nested script approval', scriptCallId: 'sc-child-1'});
    d = verify('nested script approval inside actor card', {folds: extOpenFolds, responses: rDeny, focusReqId: permScript.requestId});
    assert.equal(d.blocks[0], postExtPrefix);
    assert.equal(docRows(d).filter(r => r.messageId === permScript.requestId).length, 1, 'script approval must render once, never duplicated');

    // 9. Active AskUserQuestion: inline (options, custom input, review, hover), docked (focusedQuestionId), and on explicitly folded actor card
    const qReq = store.interactions.open({sessionId: id, ownerId: 'kalon', activityId: 'k-live', kind: 'question', title: 'Choose strategy',
      questions: [
        {id: 'q0', header: 'Scope', question: 'Which scope?', options: [{id: 'o0', label: 'Minimal', description: 'Small patch'}, {id: 'o1', label: 'Broad', description: 'Full pass'}]},
        {id: 'q1', header: 'Checks', question: 'Which checks?', multiSelect: true, options: [{id: 'o0', label: 'Unit', description: 'Unit tests'}, {id: 'o1', label: 'Diff', description: 'Differential'}]},
      ]});
    const qCustom: Responses = {...rDeny, [qReq.requestId]: {questionIndex: 0, selected: 2, text: 'Targeted slice', error: ''}};
    d = verify('question inline custom input', {folds: extOpenFolds, responses: qCustom, focusReqId: qReq.requestId});
    assert.equal(d.blocks[0], postExtPrefix);
    const qReview: Responses = {...rDeny, [qReq.requestId]: {questionIndex: 1, selected: 0, text: '', error: '', review: true,
      answers: {q0: {type: 'text', text: 'Targeted slice'}, q1: {type: 'options', optionIds: ['o0', 'o1']}}}};
    d = verify('question inline review + hover', {folds: extOpenFolds, hovered: qReq.requestId + '-review-0', responses: qReview, focusReqId: qReq.requestId});
    assert.equal(d.blocks[0], postExtPrefix);
    d = verify('question docked above composer', {folds: extOpenFolds, responses: qReview, controls: {focusedQuestionId: qReq.requestId}});
    assert.equal(d.blocks[0], postExtPrefix);
    assert.equal(docRows(d).some(r => r.messageId === qReq.requestId), false, 'focused question hides from timeline');

    // Pending question on explicitly folded actor card falls through to bottom of timeline
    store.interactions.cancel(permScript.requestId);
    const foldedKalon = {...extOpenFolds, 'k-live': false};
    d = verify('question on folded actor falls through', {folds: foldedKalon, responses: qCustom, focusReqId: qReq.requestId});
    assert.equal(docRows(d).filter(r => r.messageId === qReq.requestId).length, 1);

    // 10. Window switching across Director and companion roles while approvals/questions are active
    const techneDoc = verify('switch to techne window', {view: 'techne', responses: rDeny, controls: {activeShortcutsId: perm1.requestId}, focusReqId: perm1.requestId});
    assert.equal(techneDoc.blocks[0], technePrefix, 'techne window preserves its own settled prefix across approval');
    store.appendMessage(kalonReply, ' bg');
    const techneAfterBg = verify('techne window ignores background kalon stream', {view: 'techne', responses: rDeny, controls: {activeShortcutsId: perm1.requestId}, focusReqId: perm1.requestId});
    assert.equal(techneAfterBg, techneDoc, 'background stream on another actor reuses techne RowDocument');
    verify('switch to kalon window', {view: 'kalon', responses: qCustom, focusReqId: qReq.requestId});
    const backToDirector = verify('return to director window', {view: 'logox', folds: foldedKalon, responses: qCustom, focusReqId: perm2.requestId});
    assert.equal(backToDirector.blocks[0], d.blocks[0], 'director window preserves its settled prefix across window switch');

    // 11. Width resize and theme switch while approvals and questions are active
    const dNarrow = verify('narrow width with active approvals', {width: 52, folds: foldedKalon, responses: qCustom, focusReqId: perm1.requestId});
    assert.equal(dNarrow, backToDirector, 'width change reuses mounted RowDocument in place');
    setTheme('tokyo-night');
    const dTheme = verify('theme switch with active approvals', {width: 52, folds: foldedKalon, responses: qCustom, focusReqId: perm1.requestId});
    assert.equal(dTheme, backToDirector, 'theme switch reuses mounted RowDocument in place');
    setTheme('logox-dark');
    verify('restore width and theme', {width: 96, folds: foldedKalon, responses: qCustom, focusReqId: perm1.requestId});
    verify('techne window after theme cycle', {view: 'techne', responses: rDeny, controls: {activeShortcutsId: perm1.requestId}, focusReqId: perm1.requestId});

    // 12. Answer (respond) and cancel all pending interactions -> returns cleanly to folded state & keeps prefix
    const beforeSettlePrefix = docs.get('logox')!.blocks[0];
    assert.deepEqual(store.interactions.respond({requestId: perm1.requestId, sessionId: id, activityId: 't-live', ownerId: 'techne', kind: 'permission', decision: 'allow_once'}), {ok: true});
    assert.deepEqual(store.interactions.respond({requestId: qReq.requestId, sessionId: id, activityId: 'k-live', ownerId: 'kalon', kind: 'question',
      answers: {q0: {type: 'text', text: 'Targeted slice'}, q1: {type: 'options', optionIds: ['o0', 'o1']}}}), {ok: true});
    assert.equal(store.interactions.cancel(perm2.requestId), true);
    const settled = verify('all interactions settled', {folds: foldedKalon});
    assert.equal(settled.blocks[0], beforeSettlePrefix, 'settling active interactions preserves settled prefix');
    assert.ok(prefixBlock !== undefined);
    for (const check of checks) check();
  } finally {
    applyThemePreset('logox-dark');
  }
});

test('buildStageDocument reuses mounted RowDocument in place across activeShortcutsId and response draft updates without a settled prefix', () => {
  loadThemePresets();
  applyThemePreset('logox-dark');
  const store = new RuntimeStore();
  const sessionId = 'no-prefix-approval-reuse';
  for (let i = 0; i < 45; i++) store.message(sessionId, 'logox', 'assistant', 'history row ' + i);
  const perm = store.interactions.open({
    sessionId, ownerId: 'techne', activityId: 'a', kind: 'permission',
    title: 'Write file', tool: 'Write', arguments: {}, reason: 'Approval needed',
  });
  const snap = store.getSnapshot();
  const doc1 = buildStageDocument(snap, sessionId, 'logox', 78, {}, null, {}, undefined, {});
  const approvalIdx = doc1.findIndex(r => r.messageId === perm.requestId);
  const anchor: Anchor = {messageId: '__top__', line: Math.max(0, approvalIdx - 1)};
  const vBefore = viewport(doc1, 20, anchor);

  // Focusing shortcuts (Tab) and editing approval selection/deny note reuse the exact mounted RowDocument.
  const doc2 = buildStageDocument(snap, sessionId, 'logox', 78, {}, null, {}, undefined, {activeShortcutsId: perm.requestId}, doc1);
  assert.equal(doc2, doc1, 'activeShortcutsId toggle must reuse mounted RowDocument in place');
  const vFocused = viewport(doc2, 20, anchor);
  assert.equal(vFocused.start, vBefore.start, 'viewport stays anchored across activeShortcutsId toggle');
  assert.ok(vFocused.rows.some(r => r.text.includes('y n shortcuts')));

  const draft = {[perm.requestId]: {questionIndex: 0, selected: 1, text: 'Not now', noting: true, error: ''}};
  const doc3 = buildStageDocument(snap, sessionId, 'logox', 78, {}, null, draft, undefined, {activeShortcutsId: perm.requestId}, doc2);
  assert.equal(doc3, doc1, 'response draft edit must reuse mounted RowDocument in place');
  const cold = buildStageRows(snap, sessionId, 'logox', 78, {}, null, draft, undefined, {activeShortcutsId: perm.requestId});
  assert.deepEqual(doc3.sliceRows(0, Infinity).map(r => r.text), cold.map(r => r.text));
});
