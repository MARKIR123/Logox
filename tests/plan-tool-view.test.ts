import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isPlanRead, planBlocks, planStory} from '../src/tools/coordination/PlanTool/UI.js';
import {executePlan} from '../src/tools/coordination/PlanTool/PlanTool.js';
import {PlanBoard} from '../src/store/plans.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {toolFixture, rowText} from './tool-fixture.js';

const CREATED = [
  'Created plan p2 "Voxel terrarium index.html" with 1 Build the single-file voxel terrarium (techne); 2 Polish visuals and check the seasons (kalon).',
  'Plan p2 is active: 0/2 top-level nodes accepted.',
].join('\n');
const bodyText = (name: string, args: Record<string, unknown>, result: string) => {
  const {id, rows} = toolFixture(name, args, result);
  const all = rows();
  return {header: rowText(all.find(row => row.messageId === id)!), body: all.filter(row => row.messageId !== id).map(rowText)};
};
const ids = (text: string) => /\bp\d+\b|(?<![\d.])\d+\.\d+(?![\d.s])|^\s*[○●✓]\s*\d+ /m.test(text);

test('Plan view: a created plan is a one-line story header and expanded full outline - no ids', () => {
  const args = {op: 'create', title: 'Voxel terrarium index.html', nodes: [{title: 'Build the single-file voxel terrarium', owner: 'techne'}, {title: 'Polish visuals and check the seasons', owner: 'kalon', after: ['1']}]};
  const {header, body} = bodyText('Plan', args, CREATED);
  assert.match(header, /Plan · created "Voxel terrarium index\.html" · 2 steps/);
  const text = body.join('\n');
  assert.match(text, /Voxel terrarium index\.html/);
  assert.match(text, /○ Build the single-file voxel terrarium · Techne/);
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
  const {header, body} = bodyText('Plan', {}, outline);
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
    const text = bodyText('Plan', {op: 'update', id: '2'}, result + '\nPlan p1 is active: 1/2 top-level nodes accepted.').body.join('\n');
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
    const {id, rows} = toolFixture('Read', {file_path: file}, `[Image file: ${file}, size: 86016 bytes, format: image/png. Visual content presented to model.]`);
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

test('Plan no-argument read renders as one compact expandable row while create and update keep the full card', () => {
  const outline = [
    'Plan p1 "Ship it" [active] 0/2 accepted',
    '  1 Build [ready] techne',
    '    - acceptance: builds cleanly',
    '  2 Review [pending] kalon after 1',
    '    - acceptance: looks good',
  ].join('\n');
  assert.equal(isPlanRead({}), true);
  assert.equal(isPlanRead({op: 'create', title: 'Ship it'}), false);
  assert.equal(isPlanRead({op: 'update', id: '1', note: 'x'}), false);

  // Collapsed no-argument read: one compact expandable row `▸ Plan · viewed`, no body rows.
  const read = toolFixture('Plan', {}, outline);
  const foldedRead = read.rows({[read.id]: false});
  const readHeader = foldedRead.find(row => row.messageId === read.id)!;
  assert.ok(readHeader.action && readHeader.action.kind === 'toggle_fold', 'compact read row is expandable on click');
  assert.match(rowText(readHeader), /▸ Plan · viewed/);
  assert.doesNotMatch(rowText(readHeader), /0 of 2 done/);
  assert.equal(foldedRead.filter(row => row.messageId.startsWith(read.id + '-b-')).length, 0, 'no body lines when collapsed');

  // Expanded on click: shows `▾ Plan · viewed`, progress, and the full plan body.
  const openRead = read.rows({[read.id]: true});
  assert.match(rowText(openRead.find(row => row.messageId === read.id)!), /▾ Plan · viewed · 0 of 2 done/);
  const openBody = openRead.filter(row => row.messageId !== read.id).map(rowText).join('\n');
  assert.match(openBody, /○ Build · Techne/);
  assert.match(openBody, /Done when: builds cleanly/);

  // Create and update show their one-line story headers when collapsed and the full outline when expanded.
  const createMut = toolFixture('Plan', {op: 'create', title: 'Ship it'}, outline);
  const createHeader = rowText(createMut.rows({[createMut.id]: false}).find(row => row.messageId === createMut.id)!);
  assert.match(createHeader, /▮ Plan · created "Ship it" · 2 steps/);
  assert.doesNotMatch(createHeader, /viewed/);
  const createBody = createMut.rows({[createMut.id]: true}).filter(row => row.messageId !== createMut.id).map(rowText).join('\n');
  assert.match(createBody, /Done when: builds cleanly/);

  const updateMut = toolFixture('Plan', {op: 'update', id: '1', note: 'ok'}, outline);
  const updateHeader = rowText(updateMut.rows({[updateMut.id]: false}).find(row => row.messageId === updateMut.id)!);
  assert.match(updateHeader, /▮ Plan · updated Build · 0 of 2 done/);
  assert.doesNotMatch(updateHeader, /viewed/);
  const updateBody = updateMut.rows({[updateMut.id]: true}).filter(row => row.messageId !== updateMut.id).map(rowText).join('\n');
  assert.match(updateBody, /Done when: builds cleanly/);
});

test('Plan story: collapsed lines for create, add (chain vs parallel), accept, and full-outline expand with evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logox-plan-story-'));
  try {
    const board = new PlanBoard({cwd: dir, sessionId: 's', work: () => [], knownOwners: () => ['logox', 'kalon', 'techne', 'aletheia']});
    const store = new RuntimeStore();
    store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
    store.message('s', 'user', 'user', 'Build it.', {activityId: 'main', inputKind: 'human'});
    const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});

    const runCall = async (callId: string, args: Record<string, unknown>) => {
      const id = steps.tool({id: callId, name: 'Plan', arguments: JSON.stringify(args)});
      steps.start(id);
      const res = await executePlan(args as never, {caller: 'logox', board});
      steps.finish(id, res.isError ? 'failed' : 'completed', 'Plan\n' + res.text, res.isError ? 'error' : undefined, res.planOutline);
      return {id, res};
    };

    // 1. Create 3 steps
    const c1 = await runCall('c1', {
      op: 'create',
      title: 'Pelican ride',
      nodes: [
        {title: 'Scene art', owner: 'kalon', acceptance: ['clear silhouette', 'no clipped elements']},
        {title: 'Motion engine', owner: 'techne', after: ['Scene'], acceptance: ['smooth pedaling']},
        {title: 'Audit', owner: 'aletheia', after: ['Motion'], acceptance: ['no blockers']},
      ],
    });
    assert.equal(c1.res.isError, false);

    // 2. Add 3 chained steps
    const c2 = await runCall('c2', {
      op: 'add',
      nodes: [
        {title: 'Rework head', owner: 'kalon', after: ['1'], acceptance: ['reads as pelican']},
        {title: 'Speed lines', owner: 'techne', after: ['Rework head'], acceptance: ['clean wrap']},
        {title: 'Re-check', owner: 'aletheia', after: ['Speed lines'], acceptance: ['ready to ship']},
      ],
    });
    assert.equal(c2.res.isError, false);
    assert.ok(c2.res.planOutline, 'add carries full outline for UI while keeping model text compact');
    assert.doesNotMatch(c2.res.text, /Scene art/, 'model text stays compact');

    // 3. Accept all 6 steps
    const c3 = await runCall('c3', {
      ops: [
        {op: 'accept', id: '1', evidence: ['static svg clean']},
        {op: 'accept', id: '2', evidence: ['ik smooth']},
        {op: 'accept', id: '3', evidence: ['no severe defects']},
        {op: 'accept', id: '4', evidence: ['pelican silhouette fixed']},
        {op: 'accept', id: '5', evidence: ['speed lines wrap off-screen']},
        {op: 'accept', id: '6', evidence: ['ready to ship']},
      ],
    });
    assert.equal(c3.res.isError, false);
    assert.ok(c3.res.planOutline, 'accept carries full outline for UI');

    // Collapsed timeline: one line per Plan call
    const collapsed = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {}, null);
    const h1 = rowText(collapsed.find(r => r.messageId === c1.id)!);
    const h2 = rowText(collapsed.find(r => r.messageId === c2.id)!);
    const h3 = rowText(collapsed.find(r => r.messageId === c3.id)!);
    assert.match(h1, /▮ Plan · created "Pelican ride" · 3 steps/);
    assert.match(h2, /▮ Plan · added 3 steps \(Rework head → Speed lines → Re-check\) · 0 of 6 done/);
    assert.match(h3, /▮ Plan · accepted 6 steps · all done/);
    assert.ok(!ids(h1 + '\n' + h2 + '\n' + h3), 'no internal ids in collapsed headers');

    // Non-chain add uses comma-separated titles, not arrows
    const parallelStory = planStory(
      {op: 'add', nodes: [{title: 'Alpha', owner: 'kalon'}, {title: 'Beta', owner: 'techne'}, {title: 'Gamma', owner: 'aletheia'}]},
      'Added 4 Alpha (kalon); 5 Beta (techne); 6 Gamma (aletheia).\nPlan p1 is active: 0/6 top-level nodes accepted.',
    );
    assert.equal(parallelStory.title, 'Plan · added 3 steps (Alpha, Beta, Gamma)');

    // Expanded accept card shows the WHOLE plan (all 6 steps) with evidence and NO repeated "Accepted" headings
    const openAccept = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {[c3.id]: true}, null);
    const acceptBody = openAccept.filter(r => r.messageId.startsWith(c3.id + '-b-')).map(rowText).join('\n');
    assert.match(acceptBody, /Pelican ride/);
    assert.match(acceptBody, /✓ Scene art · Kalon/);
    assert.match(acceptBody, /Done when: clear silhouette; no clipped elements/);
    assert.match(acceptBody, /Accepted by Logox: static svg clean/);
    assert.match(acceptBody, /✓ Re-check · Aletheia/);
    assert.match(acceptBody, /Accepted by Logox: ready to ship/);
    assert.doesNotMatch(acceptBody, /^ *Accepted *$/m, 'no repeated Accepted headings');
    assert.ok(!ids(acceptBody), 'no internal ids in expanded body');
    // Acceptance collapses multiple checks to one faint line per step
    assert.equal(acceptBody.split('Done when:').length - 1, 6, 'one Done when line per step');
  } finally {rmSync(dir, {recursive: true, force: true});}
});

test('Plan retry folding: 2 failures + success fold into one line with (2 retries); unresolved failure stays one red line', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});

  const f1 = steps.tool({id: 'f1', name: 'Plan', arguments: JSON.stringify({ops: [{id: '1'}]})});
  steps.start(f1); steps.finish(f1, 'failed', 'Plan\nEvery item in Plan "ops" needs a valid op.', 'error');
  const f2 = steps.tool({id: 'f2', name: 'Plan', arguments: JSON.stringify({op: 'add'})});
  steps.start(f2); steps.finish(f2, 'failed', 'Plan\nPlan op "add" needs nodes. Fix: send it with that field.', 'error');
  const outline = 'Plan p1 "Ship" [active] 0/2 accepted\n  1 One [ready] kalon\n  2 Two [pending] techne after 1';
  const ok = steps.tool({id: 'ok', name: 'Plan', arguments: JSON.stringify({op: 'add', nodes: [{title: 'Two', owner: 'techne', after: ['1']}]})});
  steps.start(ok); steps.finish(ok, 'completed', 'Plan\nAdded 2 Two (techne).\nPlan p1 is active: 0/2 top-level nodes accepted.', undefined, outline);

  // Collapsed: only one line for the 3 calls, with `(2 retries)` and NO error text visible
  const collapsed = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {}, null);
  assert.equal(collapsed.find(r => r.messageId === f1), undefined, 'first failure folded');
  assert.equal(collapsed.find(r => r.messageId === f2), undefined, 'second failure folded');
  const okHeader = rowText(collapsed.find(r => r.messageId === ok)!);
  assert.match(okHeader, /Plan · added 1 step \(Two\) · 0 of 2 done \(2 retries\)/);
  const allCollapsed = collapsed.map(rowText).join('\n');
  assert.doesNotMatch(allCollapsed, /needs a valid op|needs nodes/);

  // Expanded: shows full outline AND both retry errors
  const expanded = buildStageRows(store.getSnapshot(), 's', 'logox', 120, {[ok]: true}, null);
  const expBody = expanded.filter(r => r.messageId.startsWith(ok + '-b-')).map(rowText).join('\n');
  assert.match(expBody, /○ One · Kalon/);
  assert.match(expBody, /○ Two · Techne · after "One"/);
  assert.match(expBody, /Retried \(2 retries\):/);
  assert.match(expBody, /Every item in Plan "ops" needs a valid op\./);
  assert.match(expBody, /Plan op "add" needs nodes/);

  // Unresolved failure (not followed by a success): one red line with the plain-sentence error
  const orphan = steps.tool({id: 'f3', name: 'Plan', arguments: JSON.stringify({op: 'bogus'})});
  steps.start(orphan); steps.finish(orphan, 'failed', 'Plan\nPlan "op" must be create, add, update, remove, accept, reopen, or abandon. Example: {"op":"create"}', 'error');
  const afterOrphan = buildStageRows(store.getSnapshot(), 's', 'logox', 140, {}, null);
  const orphanRows = afterOrphan.filter(r => r.messageId === orphan);
  assert.equal(orphanRows.length, 1, 'unresolved failure is one line');
  assert.match(rowText(orphanRows[0]!), /▮ Plan · Plan "op" must be create, add, update, remove, accept, reopen, or abandon/);
});
