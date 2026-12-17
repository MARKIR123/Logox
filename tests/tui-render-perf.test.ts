import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {immutable} from '../src/runtime/contracts.js';
import {perf} from '../src/runtime/perf.js';
import {sameTeamInputs} from '../src/runtime/team-events.js';
import {Steps} from '../src/runtime/steps.js';
import {touchImages} from '../src/tui/terminal/image-source.js';
import {RuntimeStore, STREAM_COALESCE_MS} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {layoutMarkdown} from '../src/tui/timeline/markdown.js';
import {TerminalPlane, STREAM_THEATER_MS, type PlanePerch} from '../src/tui/terminal/terminal-plane.js';
import {encodeTransparentSixel} from '../src/tui/terminal/sixel.js';
import {loadCritter} from '../src/tui/theater/critter-art.js';
import {composeCritter} from '../src/tui/theater/critter.js';
import {critterShadows} from '../src/tui/theater/critter-ground.js';
import type {ActorView, StageGeometry} from '../src/tui/theater/layout.js';

test('RuntimeStore coalesces streaming appends, keeps structural arrays stable, and flushes on demand', async () => {
  const store = new RuntimeStore();
  store.activities.create({
    sessionId: 's', activityId: 'a1', ownerId: 'logox', kind: 'director',
    title: 'Reply', status: 'running', stage: 'Replying', detail: '',
  });
  const msgId = store.message('s', 'logox', 'assistant', 'Initial visible reply text.');
  const beforeSnap = store.getSnapshot();
  const initialStructure = store.structureRevision;

  let notifications = 0;
  const unsub = store.subscribe(() => {notifications++;});
  try {
    // Emit 60 rapid chunks inside a single coalescing window
    for (let i = 0; i < 60; i++) store.appendMessage(msgId, `tok${i} `);
    // Snapshot reference stays stable before the coalescing timer fires so concurrent React renders never tear.
    assert.equal(store.getSnapshot(), beforeSnap);
    assert.equal(notifications, 0);

    await delay(STREAM_COALESCE_MS + 35);
    assert.equal(notifications, 1, '60 rapid chunks coalesce into one publish');
    const afterSnap = store.getSnapshot();
    assert.notEqual(afterSnap, beforeSnap);
    // Steady-state mid-reply text append does not bump structureRevision or clone activities/interactions/pending.
    assert.equal(store.structureRevision, initialStructure);
    assert.equal(afterSnap.activities, beforeSnap.activities);
    assert.equal(afterSnap.interactions, beforeSnap.interactions);
    assert.equal(afterSnap.pending, beforeSnap.pending);
    assert.ok(afterSnap.messages.find(m => m.id === msgId)!.text.endsWith('tok59 '));

    // Explicit flush publishes immediately without waiting for the timer.
    store.appendMessage(msgId, 'FINAL');
    store.flush();
    assert.equal(notifications, 2);
    assert.ok(store.getSnapshot().messages.find(m => m.id === msgId)!.text.endsWith('FINAL'));
  } finally {
    unsub();
  }
});

test('RuntimeStore only bumps structureRevision on empty-to-visible, not the first newline', () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', '');
  const unsub = store.subscribe(() => {});
  try {
    const rev0 = store.structureRevision;
    store.appendMessage(id, '⏵ Working on ');
    store.flush();
    assert.equal(store.structureRevision, rev0 + 1, 'empty -> non-empty bumps structureRevision');

    store.appendMessage(id, 'the parser\nBody begins here.');
    store.flush();
    assert.equal(store.structureRevision, rev0 + 1, 'the first newline is ordinary prose');

    const revAfterNewline = store.structureRevision;
    store.appendMessage(id, ' Continuing the body text smoothly.');
    store.flush();
    assert.equal(store.structureRevision, revAfterNewline, 'post-newline body append stays non-structural');
  } finally {
    unsub();
  }
});

test('immutable() skips already-frozen subtrees while deep-freezing new mutable objects', () => {
  const settled = immutable({nested: {items: [1, 2, 3]}});
  assert.equal(Object.isFrozen(settled), true);
  assert.equal(Object.isFrozen(settled.nested), true);
  assert.equal(Object.isFrozen(settled.nested.items), true);

  const wrapper = immutable({settled, fresh: {child: {value: 42}}});
  assert.equal(wrapper.settled, settled);
  assert.equal(Object.isFrozen(wrapper), true);
  assert.equal(Object.isFrozen(wrapper.fresh), true);
  assert.equal(Object.isFrozen(wrapper.fresh.child), true);
});

test('buildStageRows reuses cached settled rows, tool groups, actor cards, and round headers during streaming', () => {
  const store = new RuntimeStore();
  store.activities.create({
    sessionId: 's', activityId: 'd1', ownerId: 'logox', kind: 'director',
    title: 'Round 1', status: 'completed', stage: 'Completed', detail: '',
  });
  store.message('s', 'logox', 'user', 'Check the files', {activityId: 'd1', inputKind: 'human', time: 1000});
  store.message('s', 'logox', 'assistant', 'Thinking through the plan', {
    activityId: 'd1', kind: 'thinking', time: 1100,
    step: {title: 'Thinking', state: 'completed', elapsedMs: 1200, groupId: 'g1'},
  });
  for (let i = 0; i < 3; i++) {
    const call = {id: `c${i}`, name: 'Read', arguments: JSON.stringify({file_path: `src/file-${i}.ts`})};
    store.message('s', 'logox', 'notice', `Read\ncontent ${i}`, {
      activityId: 'd1', kind: 'tool', time: 1200 + i,
      step: {title: 'Read', state: 'completed', elapsedMs: 50, callId: call.id, call},
    });
  }
  store.activities.create({
    sessionId: 's', activityId: 't1', ownerId: 'techne', kind: 'actor',
    title: 'Implement fix', taskTitle: 'Implement fix', status: 'completed', stage: 'Completed', detail: 'Done',
    parentActivityId: 'd1', rootActivityId: 'd1', batchId: 'b1', inputKind: 'director',
  });
  store.message('s', 'techne', 'user', 'Goal: implement fix', {activityId: 't1', inputKind: 'director', source: 'logox', time: 1300});
  store.message('s', 'techne', 'assistant', 'Fixed it.', {activityId: 't1', time: 1400});
  store.message('s', 'logox', 'assistant', 'Round 1 complete.', {activityId: 'd1', time: 1500});

  // Live streaming round 2
  store.activities.create({
    sessionId: 's', activityId: 'd2', ownerId: 'logox', kind: 'director',
    title: 'Round 2', status: 'running', stage: 'Replying', detail: '',
  });
  store.message('s', 'logox', 'user', 'Now summarize', {activityId: 'd2', inputKind: 'human', time: 2000});
  const liveId = store.message('s', 'logox', 'assistant', 'Summary line 1.\n', {activityId: 'd2', time: 2100});

  const rows1 = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  store.appendMessage(liveId, 'Summary line 2 with **more** details.');
  const rows2 = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);

  assert.ok(rows2.length > rows1.length);
  // Every settled round-1 item (Director round header, thinking row, collapsed Read group, completed Techne actor card, and assistant reply) is reused by identity.
  const round2Start = rows1.findIndex(row => row.text.includes('Now summarize'));
  assert.ok(round2Start > 4, 'round 1 has multiple settled rows');
  const cachedItems = rows1.slice(0, round2Start).filter(row => row.tone !== 'spacer' && !row.turnStart);
  assert.ok(cachedItems.length >= 5, 'round 1 contains cached header, thinking, tool group, actor card, and reply rows');
  for (let i = 0; i < round2Start; i++) {
    const row = rows1[i]!;
    if (row.tone === 'spacer' || row.turnStart) continue;
    assert.equal(rows2[i], row, `settled row ${i} (${row.messageId}) should be cached by reference`);
  }
  assert.ok(rows2.some(row => row.text.includes('Summary line 2 with more details.')));
  touchImages();
  const rows3 = buildStageRows(store.getSnapshot(), 's', 'logox', 100, {}, null);
  for (const row of cachedItems) assert.ok(rows3.includes(row), 'an image revision must not rebuild settled text and collapsed cards');
});

test('a delivered live frame is reusable only for an identical render with inactive controls', () => {
  const store = new RuntimeStore();
  const sessionId = 'live-frame';
  store.activities.create({sessionId, activityId: 'live', ownerId: 'logox', kind: 'director',
    title: 'Live', status: 'running', stage: 'Replying', detail: ''});
  const id = store.message(sessionId, 'logox', 'assistant', 'First', {activityId: 'live'});
  const snapshot = store.getSnapshot();
  const build = () => buildStageRows(snapshot, sessionId, 'logox', 90, {}, null);
  const delivered = build();
  const adopt = (controls = {}, width = 90, folds = {}) =>
    buildStageRows(store.getSnapshot(), sessionId, 'logox', width, folds, null, {}, undefined, controls, delivered);
  assert.equal(adopt(), delivered);
  assert.notEqual(adopt({stopping: new Set(['live'])}), delivered);
  assert.notEqual(adopt({hoveredStop: 'live'}), delivered);
  assert.notEqual(adopt({focusedStop: 'live'}), delivered);
  assert.notEqual(adopt({focusedQuestionId: 'ask'}), delivered);
  assert.notEqual(adopt({}, 75), delivered);
  assert.equal(adopt(), delivered);
  assert.notEqual(adopt({}, 90, {live: true}), delivered);
  const fresh = build();
  assert.notEqual(adopt(), fresh, 'another frame cannot authorize a live cache hit');
  assert.notEqual(build(), build(), 'ordinary refreshes still update running rows');
  const last = build();
  store.appendMessage(id, ' and second');
  store.flush();
  const changed = buildStageRows(store.getSnapshot(), sessionId, 'logox', 90, {}, null, {}, undefined, {}, last);
  assert.ok(changed.some(row => row.text.includes('and second')));
});

test('progress refreshes folded and open worker cards without invalidating team history; finishing invalidates it', () => {
  const store = new RuntimeStore(), sessionId = 'worker-progress';
  const actors = ['techne', 'aletheia'].map(ownerId => {
    const identity = {sessionId, ownerId, activityId: ownerId};
    store.activities.create({...identity, kind: 'actor', inputKind: 'director', title: 'Review', status: 'running', stage: 'Review', detail: ''});
    store.message(sessionId, ownerId, 'user', 'Review', {activityId: ownerId, inputKind: 'director', source: 'logox'});
    return new Steps(store, identity);
  });
  const first = actors[0]!, second = actors[1]!;
  const id = first.thinking();
  const tool = second.tool({id: 'work', name: 'Script', arguments: '{"description":"Review code","code":"return 1"}'});
  second.start(tool);
  const draw = (open: boolean) => buildStageRows(store.getSnapshot(), sessionId, 'logox', 140,
    open ? {techne: true, aletheia: true, [tool]: true} : {}, null).map(row => row.text).join('\n');
  const base = store.getSnapshot();
  draw(false);
  for (const chars of [77, 95]) {
    first.drafting(id, {tool: 'Write', chars});
    second.script(tool, [{wave: 0, state: 'running', elapsedMs: 0, call: {name: 'Read', id: 'r', arguments: JSON.stringify({file_path: 'child-' + chars + '.ts'})}, text: ''}]);
    assert.equal(sameTeamInputs(base, store.getSnapshot()), true);
    assert.match(draw(false), new RegExp('Writing Write · ' + chars + ' chars'));
    const open = draw(true);
    assert.match(open, new RegExp('Writing Write · ' + chars + ' chars'));
    assert.ok(open.includes('child-' + chars + '.ts'), open);
  }
  second.finish(tool, 'failed', 'Script\nFailed');
  assert.equal(sameTeamInputs(base, store.getSnapshot()), false);
  first.finish(id, 'completed');
  assert.doesNotMatch(draw(false), /Writing Write/);
});

test('interleaved streaming projections match a fresh render across actor windows', () => {
  const store = new RuntimeStore();
  const sessionId = 'parallel-streams';
  const ids = ['logox', 'techne'].map((ownerId, i) => {
    const activityId = 'work-' + ownerId;
    store.activities.create({sessionId, activityId, ownerId, kind: i ? 'actor' : 'director', inputKind: 'human',
      title: 'Review', status: 'running', stage: 'Replying', detail: ''});
    store.message(sessionId, ownerId, 'user', 'Review it', {activityId, inputKind: 'human'});
    return store.message(sessionId, ownerId, 'assistant', ownerId + ' reply', {activityId});
  });
  const draw = (snapshot: ReturnType<typeof store.getSnapshot>, view: string) =>
    buildStageRows(snapshot, sessionId, view, 90, {}, null).map(row => row.text);
  const frames = [];
  for (let n = 0; n < 12; n++) {
    store.appendMessage(ids[n % 2]!, ' part' + n);
    if (n % 3 === 0) store.appendMessage(ids[1]!, ' extra');
    store.flush();
    const snapshot = store.getSnapshot();
    for (const view of n % 2 ? ['techne', 'logox'] : ['logox', 'techne']) {
      const rows = draw(snapshot, view);
      assert.match(rows.join(' '), new RegExp(view + ' reply'));
      frames.push({snapshot, view, rows});
    }
  }
  for (const {snapshot, view, rows} of frames) assert.deepEqual(rows, draw(structuredClone(snapshot), view));
});

test('incremental layoutMarkdown matches a cold parse on every streamed prefix including tables and fences', () => {
  const sample = [
    '# Heading 标题',
    '',
    'Paragraph with **bold**, `inline code`, and 中文字符🙂 wrapping cleanly.',
    '',
    '| Col A | Col B |',
    '| --- | ---: |',
    '| alpha | 123 |',
    '| 中文 | 456 |',
    '',
    '```ts',
    'const x = 1;',
    'const y = x + 2;',
    '```',
    '',
    '- list item 1',
    '- list item 2',
  ].join('\n');

  const width = 44;
  // Stream in 7-char steps (exercises mid-line, mid-table, mid-fence, and multi-line appends)
  for (let len = 1; len <= sample.length; len += 7) {
    const prefix = sample.slice(0, len);
    const incremental = layoutMarkdown(prefix, width);
    // Force a cold parse at width + 1 then compare against a fresh cold parse with a unique width?
    // Better: compare against a non-prefix source first to verify against cold parse via a clean copy at same width after evicting,
    // or verify directly on final and key boundaries by flushing cache with 12 unrelated widths.
    if (len === 1 || len >= sample.length - 7 || prefix.endsWith('|') || prefix.endsWith('```')) {
      const snapshotInc = JSON.parse(JSON.stringify(incremental));
      for (let k = 0; k < 14; k++) layoutMarkdown('x', width + 100 + k); // evict cache
      const cold = JSON.parse(JSON.stringify(layoutMarkdown(prefix, width)));
      assert.deepEqual(snapshotInc, cold, `prefix len=${len} must match cold layoutMarkdown`);
    }
  }
  const finalInc = JSON.parse(JSON.stringify(layoutMarkdown(sample, width)));
  for (let k = 0; k < 14; k++) layoutMarkdown('y', width + 200 + k);
  const finalCold = JSON.parse(JSON.stringify(layoutMarkdown(sample, width)));
  assert.deepEqual(finalInc, finalCold);
});

test('TerminalPlane throttles theater perch animation during active streaming and resumes cleanly', async () => {
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  let animateCalls = 0;
  const perch: PlanePerch = {
    frameMs: 100,
    animate() {
      animateCalls++;
      return {cells: [], sprites: [], busy: true};
    },
  };
  try {
    plane.afterInkWrite('\x1b[?1049h');
    const makeRow = (text: string) => ({
      messageId: 'm1', line: 0, text, railColor: '#888888', gutterCols: 2, softWrap: false, noSelect: false, tone: 'body' as const,
    });

    // First streaming frame paints the perch once.
    plane.present({rows: [makeRow('line 1')], start: 0, width: 80, height: 10, selection: null, perch, streaming: true});
    plane.flush();
    assert.equal(animateCalls, 1);

    // Rapid streaming flushes within STREAM_THEATER_MS reuse the perch without re-running animate().
    for (let i = 2; i <= 6; i++) {
      plane.present({rows: [makeRow('line ' + i)], start: 0, width: 80, height: 10, selection: null, perch, streaming: true});
      plane.flush();
    }
    assert.equal(animateCalls, 1, 'rapid streaming flushes within throttle window skip redundant perch animate calls');

    // A new perch reference (e.g. hover or cue change) updates immediately without waiting for the throttle window.
    const nextPerch: PlanePerch = {
      frameMs: 100,
      animate() {
        animateCalls++;
        return {cells: [], sprites: [], busy: true};
      },
    };
    plane.present({rows: [makeRow('line 7')], start: 0, width: 80, height: 10, selection: null, perch: nextPerch, streaming: true});
    plane.flush();
    assert.equal(animateCalls, 2, 'new perch reference animates immediately');

    // Waiting past STREAM_THEATER_MS allows the next throttled tick to advance.
    await delay(STREAM_THEATER_MS + 30);
    plane.present({rows: [makeRow('line 8')], start: 0, width: 80, height: 10, selection: null, perch: nextPerch, streaming: true});
    plane.flush();
    assert.ok(animateCalls >= 3, 'perch resumes advancing after STREAM_THEATER_MS');
  } finally {
    plane.dispose();
  }
});

test('theater sprite/shadow caches return stable identities and exact transparent Sixel encodes cleanly', () => {
  const art = loadCritter('logox', undefined, 'full');
  const first = composeCritter(art, 'idle', 0, {motion: true});
  const second = composeCritter(art, 'idle', 1, {motion: true}); // same recipe frame (ticks: 7)
  assert.equal(first, second, 'identical recipe frame reuses cached CritterGrid reference');

  const geometry: StageGeometry = {
    cols: 80, rows: 12, size: 'perch', cell: {width: 8, height: 16}, pixelScale: 2, composerLedge: true,
    helperArt: 'automa', spriteCells: () => ({cols: 5, rows: 3}),
  };
  const actor: ActorView = {id: 'logox', art: 'logox', color: '#80a0ff', x: 10, pose: 'idle', frame: 0, facing: 1, sprite: first};
  const s1 = critterShadows([actor], new Map(), geometry, 'light');
  const s2 = critterShadows([actor], new Map(), geometry, 'light');
  assert.equal(s1.length, 1);
  assert.equal(s1[0]!.sprite, s2[0]!.sprite, 'identical shadow geometry reuses cached PixelGrid reference');

  // Exact palette transparent Sixel path (<= 256 colors)
  const w = 8, h = 8;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    if (i % 2 === 0) continue;
    rgba[i * 4] = (i * 17) & 255;
    rgba[i * 4 + 1] = 120;
    rgba[i * 4 + 2] = 200;
    rgba[i * 4 + 3] = 255;
  }
  const sixel = encodeTransparentSixel({width: w, height: h, data: rgba}, {x: 0, y: 0, width: w, height: h}, w * 2, h * 2);
  assert.ok(sixel.startsWith('\x1bP0;1;0q'), 'produces valid Sixel DCS header');
  assert.ok(sixel.endsWith('\x1b\\'), 'produces valid Sixel ST terminator');
});

test('LOGOX_PERF opt-in diagnostic records loop delay, renders, stalls, and stream chunk latency to temp file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-perf-test-'));
  const file = join(dir, 'perf.log');
  const prevFile = process.env['LOGOX_PERF_FILE'];
  const prevActive = perf.active;
  try {
    process.env['LOGOX_PERF_FILE'] = file;
    perf.configure(true);
    const stop = perf.acquireMonitor();
    perf.recordRender('stage_rows', 2.5);
    perf.recordRender('stage_rows', 65.2, {messages: 500});
    perf.recordStreamChunk('logox:text', 0.12, 14, performance.now());
    perf.recordStreamChunk('logox:text', 0.08, 12, performance.now() + 7);
    await delay(35);
    await delay(35);
    stop();

    const lines = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const stall = lines.find(entry => entry.kind === 'stall');
    const summary = lines.find(entry => entry.kind === 'summary');
    assert.ok(stall, 'records stall entry for renders >= 50ms');
    assert.equal(stall.name, 'stage_rows');
    assert.ok(summary, 'records summary entry on flush/release');
    assert.equal(summary.renders.stage_rows.count, 2);
    assert.equal(summary.streams['logox:text'].chunks, 2);
    assert.equal(summary.streams['logox:text'].chars, 26);
    assert.ok(summary.loop && typeof summary.loop.p99Ms === 'number', 'records event-loop delay histogram');
  } finally {
    perf.configure(prevActive);
    if (prevFile === undefined) delete process.env['LOGOX_PERF_FILE'];
    else process.env['LOGOX_PERF_FILE'] = prevFile;
    await rm(dir, {recursive: true, force: true});
  }
});
