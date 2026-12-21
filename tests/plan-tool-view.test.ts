import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {planBlocks} from '../src/tools/coordination/PlanTool/UI.js';
import {executePlan} from '../src/tools/coordination/PlanTool/PlanTool.js';
import {PlanBoard} from '../src/store/plans.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {setLivePlans} from '../src/tui/timeline/live-plan.js';
import {toolFixture, rowText} from './tool-fixture.js';

const CREATED = [
  'Plan p2 "Voxel terrarium index.html" [active] 0/2 accepted',
  '  1 Build the single-file voxel terrarium [ready] techne',
  '  2 Polish visuals and check the seasons [pending] kalon after 1',
].join('\n');
const bodyText = (name: string, args: Record<string, unknown>, result: string) => {
  const {id, rows} = toolFixture(name, args, result);
  const all = rows();
  return {header: rowText(all.find(row => row.messageId === id)!), body: all.filter(row => row.messageId !== id).map(rowText)};
};
const ids = (text: string) => /\bp\d+\b|(?<![\d.])\d+\.\d+(?![\d.s])|^\s*[○●✓]\s*\d+ /m.test(text);

test('Plan view: a created plan is one card, titled by the plan, with the full outline when expanded - no ids', () => {
  const args = {op: 'create', title: 'Voxel terrarium index.html', nodes: [{title: 'Build the single-file voxel terrarium', owner: 'techne'}, {title: 'Polish visuals and check the seasons', owner: 'kalon', after: ['1']}]};
  const {header, body} = bodyText('Plan', args, CREATED);
  assert.match(header, /Plan · "Voxel terrarium index.html"/);
  const text = body.join('\n');
  assert.match(text, /Voxel terrarium index\.html/);
  assert.match(text, /◌ Build the single-file voxel terrarium · Techne/);
  assert.match(text, /○ Polish visuals and check the seasons · Kalon · after "Build the single-file voxel terrarium"/);
  assert.ok(!ids(text), text);
  assert.ok(!/top-level|p2/.test(header + text));
});

test('Plan view: the outline read shows status glyphs, nesting, progress, acceptance and evidence', () => {
  const outline = [
    'Plan p1 "Ship it" [active] 1/2 accepted',
    '  1 Build [accepted] techne 2/2',
    '    - accepted by logox: tests pass',
    '    1.1 Core [accepted] techne',
    '    1.2 Edge cases [accepted] automa',
    '  2 Review [pending] kalon after 1',
    '    - acceptance: no visual regressions',
    '    - note: waits for the build',
  ].join('\n');
  const {header, body} = bodyText('Plan', {op: 'create', title: 'Ship it'}, outline);
  const text = body.join('\n');
  assert.match(header, /· 1 of 2 done/);
  assert.match(text, /^ *Ship it *$/m);
  assert.match(text, /✓ Build · Techne · 2 of 2 done/);
  assert.match(text, /Accepted by Logox: tests pass/);
  assert.match(text, /^ {4}✓ Core · Techne/m);
  assert.match(text, /○ Review · Kalon · after "Build"/);
  assert.match(text, /Done when: no visual regressions/);
  assert.match(text, /Note: waits for the build/);
  assert.ok(!ids(text), text);
});

test('Plan view: every op reads as a sentence-free human row', () => {
  const cases: [string, string, RegExp][] = [
    ['Added 3 Fix bug (techne); 3.1 Sub (techne).', 'Added to the plan', /○ Fix bug · Techne/],
    ['Updated 2 Review (aletheia).', 'Updated', /○ Review · Aletheia/],
    ['Removed 2 Review (kalon) and 2 below it.', 'Removed, with 2 below it', /– Review · Kalon · removed/],
    ['Accepted 1 Build (techne).', 'Accepted', /✓ Build · Techne/],
    ['Reopened 1 Build (techne).', 'Reopened', /○ Build · Techne/],
    ['Abandoned 1 Build (techne).', 'Dropped', /– Build · Techne · dropped/],
    ['Abandoned plan p1 "Ship it".', 'Plan dropped: Ship it', /Plan dropped: Ship it/],
  ];
  for (const [result, heading, row] of cases) {
    const text = bodyText('Plan', {op: 'create', title: 'T'}, result + '\nPlan p1 is active: 1/2 top-level nodes accepted.').body.join('\n');
    assert.ok(text.includes(heading), result + ' -> ' + text);
    assert.match(text, row);
    assert.ok(!ids(text), text);
  }
});

test('Plan view: a multi-op result keeps its order, deduplicates consecutive headings, and unknown lines stay readable', () => {
  const {blocks, progress} = planBlocks('Accepted 1 A (techne).\nAccepted 2 B (kalon).\nAdded 3 C (aletheia).\nSomething else.\nPlan p1 is done: 2/2 top-level nodes accepted.');
  assert.deepEqual(blocks.map(block => block.kind), ['heading', 'step', 'step', 'heading', 'step', 'text']);
  assert.equal(blocks.filter(block => block.kind === 'heading' && block.text === 'Accepted').length, 1, 'no repeated Accepted heading');
  assert.equal(progress, 'all done');
});

test('Plan view: a long step title wraps under itself', () => {
  const title = 'Build the entire single-file voxel terrarium with scene, flora and fauna, four seasons and interaction';
  const {body} = bodyText('Plan', {op: 'create', title: 'T'}, `Created plan p1 "T" with 1 ${title} (techne).\nPlan p1 is active: 0/1 top-level nodes accepted.`);
  const rows = body.filter(row => /voxel|seasons|interaction/.test(row));
  assert.ok(rows.length >= 2, body.join('|'));
  assert.ok(rows.slice(1).every(row => row.startsWith('  ') && !row.startsWith('  ○')));
});

test('Read: an image row opens a detail with path, format, pixel size and file size', () => {
  const dir = mkdtempSync(join(tmpdir(), 'logox-test-'));
  try {
    const png = Buffer.alloc(64); Buffer.from('89504e470d0a1a0a', 'hex').copy(png); png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'latin1'); png.writeUInt32BE(1280, 16); png.writeUInt32BE(720, 20);
    const file = join(dir, 'p.png'); writeFileSync(file, png);
    const {id, rows} = toolFixture('Read', {file_path: file}, 'Image read.', 'completed', 0,
      {read: {kind: 'image', mimeType: 'image/png', bytes: 86016, width: 1280, height: 720}});
    const open = rows();
    const header = open.find(row => row.messageId === id)!;
    assert.ok(header.action, 'the image row can be toggled');
    const text = open.filter(row => row.messageId !== id).map(rowText).join('\n');
    assert.match(text, /Path\s+.*p\.png/);
    assert.match(text, /Format\s+PNG/);
    assert.match(text, /Dimensions\s+1280 × 720 pixels/);
    assert.match(text, /Size\s+84\.0 KB \(86,016 bytes\)/);
    const closed = rows({[id]: false});
    assert.ok(!closed.some(row => /Dimensions/.test(rowText(row))), 'folded: no detail rows');
  } finally {rmSync(dir, {recursive: true, force: true});}
});

test('Plan create and update return the full plan outline including status and acceptance lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logox-plan-result-'));
  try {
    const board = new PlanBoard({cwd: dir, sessionId: 's', work: () => [], knownOwners: () => ['logox', 'techne', 'kalon']});
    const created = await executePlan({
      op: 'create', title: 'Ship it',
      nodes: [
        {title: 'Build core', owner: 'techne', acceptance: ['npm run build passes', 'zero warnings']},
        {title: 'Verify UI', owner: 'kalon', after: ['1'], acceptance: ['screenshots clean']},
      ],
    }, {caller: 'logox', board});
    assert.equal(created.isError, false);
    assert.equal(created.text, board.describe());
    assert.match(created.text, /1 Build core \[ready\] techne/);
    assert.match(created.text, /- acceptance: npm run build passes/);
    assert.match(created.text, /- acceptance: zero warnings/);
    assert.match(created.text, /2 Verify UI \[pending\] kalon after 1/);
    assert.match(created.text, /- acceptance: screenshots clean/);

    const updated = await executePlan({
      op: 'update', id: '2', acceptance: ['screenshots clean', 'no duplicate cards'], note: 'check timeline',
    }, {caller: 'logox', board});
    assert.equal(updated.isError, false);
    assert.equal(updated.text, board.describe());
    assert.match(updated.text, /- acceptance: no duplicate cards/);
    assert.match(updated.text, /- note: check timeline/);
    assert.match(updated.text, /1 Build core \[ready\] techne/);
  } finally {rmSync(dir, {recursive: true, force: true});}
});

test('Only the Director\'s create draws a Plan card; reads, updates, adds and accepts draw nothing', () => {
  const outline = [
    'Plan p1 "Ship it" [active] 0/2 accepted',
    '  1 Build [ready] techne',
    '    - acceptance: builds cleanly',
    '  2 Review [pending] kalon after 1',
    '    - acceptance: looks good',
  ].join('\n');
  for (const args of [{}, {op: 'update', id: '1', note: 'x'}, {op: 'add', nodes: [{title: 'More'}]}, {op: 'accept', id: '1'}, {ops: [{op: 'accept', id: '1'}, {op: 'reopen', id: '1'}]}, {op: 'close'}]) {
    const fixture = toolFixture('Plan', args, outline);
    assert.equal(fixture.rows().filter(row => row.messageId.startsWith(fixture.id)).length, 0, JSON.stringify(args) + ' draws nothing');
  }
  const create = toolFixture('Plan', {op: 'create', title: 'Ship it'}, outline);
  const folded = create.rows({[create.id]: false});
  const header = folded.find(row => row.messageId === create.id)!;
  assert.ok(header.action && header.action.kind === 'toggle_fold', 'the card is expandable');
  assert.match(rowText(header), /▮ Plan · "Ship it"/);
  assert.equal(folded.filter(row => row.messageId.startsWith(create.id + '-b-')).length, 0, 'no body lines when collapsed');
  const body = create.rows().filter(row => row.messageId !== create.id).map(rowText).join('\n');
  assert.match(body, /◌ Build · Techne/);
  assert.match(body, /Done when: builds cleanly/);
});

test('Plan card is live: it draws the plan as it stands now, companion steps and statuses included; later Plan calls add no rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logox-plan-live-'));
  try {
    const board = new PlanBoard({cwd: dir, sessionId: 's', work: () => [], knownOwners: () => ['logox', 'kalon', 'techne', 'aletheia']});
    setLivePlans(board);
    const store = new RuntimeStore();
    store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
    store.message('s', 'user', 'user', 'Build it.', {activityId: 'main', inputKind: 'human'});
    const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
    const call = async (callId: string, args: Record<string, unknown>, caller = 'logox') => {
      const id = steps.tool({id: callId, name: 'Plan', arguments: JSON.stringify(args)});
      steps.start(id);
      const res = await executePlan(args as never, {caller, board});
      steps.finish(id, res.isError ? 'failed' : 'completed', 'Plan\n' + res.text, res.isError ? 'error' : undefined, res.planOutline);
      return {id, res};
    };
    const rows = (folds: Record<string, boolean> = {}) => buildStageRows(store.getSnapshot(), 's', 'logox', 120, folds, null);
    const created = await call('c1', {op: 'create', title: 'Pelican ride', nodes: [{title: 'Scene art', owner: 'kalon'}, {title: 'Motion engine', owner: 'techne', after: ['1']}]});
    assert.equal(created.res.isError, false);
    const before = rows({[created.id]: true}).filter(r => r.messageId !== created.id && r.messageId.startsWith(created.id + '-b-')).map(rowText).join('\n');
    assert.match(before, /◌ Scene art · Kalon/);
    assert.match(rowText(rows().find(r => r.messageId === created.id)!), /Plan · "Pelican ride" · 0 of 2 done/);

    // A companion splits its node and the Director accepts: neither call draws, the one card shows both.
    const added = await call('c2', {op: 'add', parent: '1', nodes: [{title: 'Draw wheels', owner: 'kalon'}]}, 'kalon');
    assert.equal(added.res.isError, false);
    const accepted = await call('c3', {op: 'accept', id: '1.1', evidence: ['wheels drawn']});
    assert.equal(accepted.res.isError, false);
    assert.equal(accepted.res.text, 'Accepted 1.1; p1 active · 1/2 top-level accepted.');
    assert.match(accepted.res.planOutline!, /accepted by logox: wheels drawn/);
    const view = await call('c4', {}, 'kalon');
    const all = rows({[created.id]: true});
    for (const later of [added, accepted, view]) assert.equal(all.filter(r => r.messageId.startsWith(later.id)).length, 0, 'later calls draw nothing');
    const text = all.filter(r => r.messageId.startsWith(created.id + '-b-')).map(rowText).join('\n');
    assert.match(text, /^ {2}○ Draw wheels|✓ Draw wheels · Kalon/m, 'the companion sub-step shows');
    assert.match(text, /Accepted by Logox: wheels drawn/);
    assert.match(rowText(rows().find(r => r.messageId === created.id)!), /Plan · "Pelican ride" · 0 of 2 done|1 of 2 done/);

    // Close once everything is settled: the same card says so.
    const batch = await call('c5', {ops: [{op: 'accept', id: '1', evidence: ['done']}, {op: 'accept', id: '2', evidence: ['done']}]});
    assert.match(batch.res.text, /^Accepted 1, 2; p1 done · 2\/2 top-level accepted\./);
    // A board edit outside the transcript must invalidate the live card even on a patched snapshot.
    const reply = store.message('s', 'logox', 'assistant', 'Finishing', {activityId: 'main'});
    rows();
    store.appendMessage(reply, ' up.');
    store.flush();
    const delivered = rows();
    assert.doesNotMatch(rowText(delivered.find(r => r.messageId === created.id)!), /closed/);
    const sameSnapshot = store.getSnapshot();
    await executePlan({op: 'close'} as never, {caller: 'logox', board});
    assert.equal(store.getSnapshot(), sameSnapshot);
    const refreshed = buildStageRows(sameSnapshot, 's', 'logox', 120, {}, null, {}, undefined, {}, delivered);
    assert.match(rowText(refreshed.find(r => r.messageId === created.id)!), /closed/);
    assert.equal(refreshed.find(r => r.messageId === reply), delivered.find(r => r.messageId === reply),
      'a board mutation preserves unrelated message layouts');
    assert.ok(!ids(all.map(rowText).join('\n')), 'no internal ids');
  } finally {setLivePlans(undefined); rmSync(dir, {recursive: true, force: true});}
});

test('finished work that nobody accepted reads ◉ awaiting review, never a check mark; every step is one target that opens its detail page', () => {
  const outline = [
    'Plan p1 "Ship it" [active] 0/2 accepted',
    '  1 Build [done] techne',
    '    - acceptance: builds cleanly',
    '  2 Review [running] kalon after 1',
  ].join('\n');
  const {id, rows} = toolFixture('Plan', {op: 'create', title: 'Ship it'}, outline);
  const body = rows().filter(row => row.messageId !== id);
  const text = body.map(rowText).join('\n');
  assert.match(text, /◉ Build · Techne · awaiting review/);
  assert.doesNotMatch(text, /✓/);
  assert.match(text, /● Review · Kalon · after "Build" · working/);
  const targets = (title: string) => {
    const first = body.findIndex(row => rowText(row).includes(title));
    const action = body[first]!.hits?.[0]?.action;
    return {action, rows: body.filter(row => row.hits?.some(hit => hit.action.foldId === action?.foldId)).length};
  };
  const build = targets('Build ·');
  assert.deepEqual([build.action?.kind, build.action?.value], ['open_plan_task', '1']);
  assert.equal(build.rows, 2, 'the step row and its Done when row are one target');
  assert.equal(targets('Review ·').action?.value, '2');
});

test('a refused Plan call keeps one quiet line; abandon keeps one line; nothing else draws', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
  const make = (callId: string, args: Record<string, unknown>, state: 'completed' | 'failed', text: string) => {
    const id = steps.tool({id: callId, name: 'Plan', arguments: JSON.stringify(args)});
    steps.start(id); steps.finish(id, state, 'Plan\n' + text, state === 'failed' ? 'error' : undefined);
    return id;
  };
  const f1 = make('f1', {ops: [{id: '1'}]}, 'failed', 'Every item in Plan "ops" needs a valid op.');
  const f2 = make('f2', {op: 'add'}, 'failed', 'Plan op "add" needs nodes. Fix: send it with that field.');
  const ok = make('ok', {op: 'add', nodes: [{title: 'Two', owner: 'techne'}]}, 'completed', 'Added 2 Two (techne).\nPlan p1 is active: 0/2 top-level nodes accepted.');
  const gone = make('gone', {op: 'abandon'}, 'completed', 'Abandoned plan p1 "Ship".');
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 140, {}, null);
  for (const id of [f1, f2]) {
    const mine = rows.filter(r => r.messageId === id || r.messageId === id + '-fault');
    assert.equal(mine.length, 2, 'the title row and its one corner per refusal (no folding into later calls)');
    assert.match(rowText(mine[0]!), /▮ Plan\s*$/);
    assert.match(rowText(mine[1]!), /⎿ Refused · /);
  }
  assert.match(rows.filter(r => r.messageId === f1 + '-fault').map(rowText).join(''), /valid op/);
  assert.equal(rows.filter(r => r.messageId === ok).length, 0, 'a successful add draws nothing');
  const abandoned = rows.filter(r => r.messageId === gone);
  assert.equal(abandoned.length, 1);
  assert.match(rowText(abandoned[0]!), /Plan · abandoned/);
});
