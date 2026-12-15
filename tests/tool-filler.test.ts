import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PlanBoard} from '../src/store/plans.js';
import {executePlan, normalizePlanInput, PLAN_OP_FIELDS, type PlanArgs} from '../src/tools/coordination/PlanTool/PlanTool.js';
import {normalizeToolInput} from '../src/tools/normalize.js';
import {dropEmpty, onlyFields} from '../src/tools/filler.js';
import {normalizeAutomaInput} from '../src/tools/orchestration/AutomaTool/AutomaTool.js';
import {schemas, validateToolCall} from '../src/tools/index.js';
import {sendMessageSchema} from '../src/tools/coordination/SendMessageTool/SendMessageTool.js';

async function withBoard<T>(run: (board: PlanBoard) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-filler-'));
  try {return await run(new PlanBoard({cwd, sessionId: 's1', work: () => [], knownOwners: () => ['logox', 'kalon', 'techne', 'aletheia']}));}
  finally {await rm(cwd, {recursive: true, force: true, maxRetries: 50, retryDelay: 50});}
}

/** The way a call travels: validate (schema after normalisation), then execute with the parsed data. */
async function plan(board: PlanBoard, args: unknown) {
  const checked = validateToolCall({id: 'c', name: 'Plan', arguments: JSON.stringify(args)});
  if (!checked.valid) return {text: checked.error, isError: true};
  const parsed = schemas.Plan.parse(normalizeToolInput('Plan', args)) as PlanArgs;
  return executePlan(parsed, {caller: 'logox', board});
}

const FILLER = {parent: 'x', id: 'x', owner: 'x', after: [], acceptance: [], note: '', evidence: [], ops: []};

test('the recorded Plan call that was refused three times creates the plan with its nodes', async () => {
  await withBoard(async board => {
    const recorded = {op: 'create', title: 'Theme preview', nodes: [
      {title: 'Design', owner: 'kalon', after: [], acceptance: ['palette renders'], nodes: []},
      {title: 'Ship', owner: 'techne', after: [], acceptance: ['npm run check passes'], nodes: []}], ...FILLER};
    const result = await plan(board, recorded);
    assert.equal(result.isError, false, result.text);
    assert.match(board.describe(), /Design/);
    assert.match(board.describe(), /Ship/);
  });
});

test('filler on every op type is ignored, whatever the placeholder', async () => {
  await withBoard(async board => {
    assert.equal((await plan(board, {op: 'create', title: 'Work', nodes: [{title: 'One', owner: 'kalon'}, {title: 'Two', owner: 'techne'}], ...FILLER})).isError, false);
    const steps: Record<string, unknown>[] = [
      {op: 'add', parent: '1', nodes: [{title: 'Child', owner: 'kalon', after: [], acceptance: [], nodes: []}], id: 'x', owner: 'x', title: '', note: 'x', evidence: ['x'], after: [], acceptance: []},
      {op: 'update', id: '2', title: 'Two renamed', parent: 'x', nodes: [], evidence: ['x'], owner: '', after: [], acceptance: [], note: ''},
      {op: 'accept', id: '1.1', evidence: ['it works'], parent: 'x', title: 'x', owner: 'x', nodes: [{title: 'x'}], note: 'x', after: ['x'], acceptance: ['x']},
      {op: 'reopen', id: '1.1', parent: 'x', title: 'x', owner: 'x', evidence: ['x'], note: 'x', nodes: []},
      {op: 'remove', id: '1.1', parent: 'x', title: 'x', owner: 'x', evidence: ['x'], note: 'x', nodes: [], after: ['x']},
      {op: 'abandon', id: '2', parent: 'x', title: 'x', owner: 'x', evidence: ['x'], note: 'x', nodes: [], after: ['x']},
    ];
    for (const step of steps) {
      const result = await plan(board, {...step, ops: []});
      assert.equal(result.isError, false, `${step.op}: ${result.text}`);
    }
    assert.match(board.describe(), /Two renamed/);
  });
});

test('filler inside ops items and an empty ops list beside a single op are ignored', async () => {
  await withBoard(async board => {
    const result = await plan(board, {ops: [
      {op: 'create', title: 'Batch', nodes: [{title: 'A', owner: 'kalon'}], parent: 'x', id: 'x', note: '', evidence: []},
      {op: 'add', parent: '1', nodes: [{title: 'B', owner: 'techne', after: [], nodes: []}], id: 'x', owner: 'x'}]});
    assert.equal(result.isError, false, result.text);
    assert.match(board.describe(), /B/);
  });
});

test('real Plan errors still refuse with the field and the value', async () => {
  await withBoard(async board => {
    assert.equal((await plan(board, {op: 'create', title: 'Work', nodes: [{title: 'One', owner: 'kalon'}]})).isError, false);
    const noId = await plan(board, {op: 'update', title: 'x', parent: 'x'});
    assert.equal(noId.isError, true); assert.match(noId.text, /"update" needs id/);
    const unknown = await plan(board, {op: 'accept', id: '9', evidence: ['x'], ops: []});
    assert.equal(unknown.isError, true); assert.match(unknown.text, /9/);
    const unknownOwner = await plan(board, {op: 'update', id: '1', owner: 'nobody', note: ''});
    assert.equal(unknownOwner.isError, true); assert.match(unknownOwner.text, /nobody/);
    const noNodes = await plan(board, {op: 'add', parent: '1', nodes: []});
    assert.equal(noNodes.isError, true); assert.match(noNodes.text, /"add" needs nodes/);
    const both = await plan(board, {op: 'create', title: 'T', ops: [{op: 'remove', id: '1'}, {op: 'remove', id: '2'}]});
    assert.equal(both.isError, true);
    assert.match(both.text, /op is "create" and ops holds 2 ops/);
    const stray = await plan(board, {parent: 'x', title: 'T'});
    assert.equal(stray.isError, true); assert.match(stray.text, /parent="x"/);
  });
});

test('a bare update may still clear a note and a node keeps nothing the op does not name', async () => {
  await withBoard(async board => {
    await plan(board, {op: 'create', title: 'Work', nodes: [{title: 'One', owner: 'kalon'}]});
    assert.equal((await plan(board, {op: 'update', id: '1', note: 'remember'})).isError, false);
    assert.match(board.describe(), /remember/);
    assert.equal((await plan(board, {op: 'update', id: '1', note: ''})).isError, false);
    assert.doesNotMatch(board.describe(), /remember/);
  });
  assert.deepEqual(Object.keys(PLAN_OP_FIELDS).sort(), ['abandon', 'accept', 'add', 'close', 'create', 'remove', 'reopen', 'update']);
});

test('the helpers read [], "" and null as absent and keep what the caller names', () => {
  assert.deepEqual(dropEmpty({a: '', b: [], c: null, d: 0, e: false, f: ' ', g: 'x'}), {d: 0, e: false, g: 'x'});
  assert.deepEqual(dropEmpty({new_string: '', x: ''}, ['new_string']), {new_string: ''});
  assert.deepEqual(onlyFields({a: 1, b: 2}, ['b', 'c']), {b: 2});
});

test('audited tools accept filler for fields they do not use', () => {
  const actor = schemas.Actor.safeParse(normalizeToolInput('Actor', {tasks: [{ownerId: 'techne', prompt: 'do it', title: '', owns: [], acceptance: [], after: [], node: '', resumeTask: ''}], resumeBatch: '', briefCheck: '', continueAct: null}));
  assert.ok(actor.success, JSON.stringify(actor.error?.issues));
  const resume = schemas.Actor.safeParse(normalizeToolInput('Actor', {tasks: [], resumeBatch: 'b1', briefCheck: ''}));
  assert.ok(resume.success, JSON.stringify(resume.error?.issues));

  const send = sendMessageSchema.safeParse(normalizeToolInput('SendMessage', {to: 'logox', message: 'hi', type: '', mode: '', summary: '', wake: null}));
  assert.ok(send.success, JSON.stringify(send.error?.issues));

  const ask = schemas.AskUserQuestion.safeParse(normalizeToolInput('AskUserQuestion', {questions: [{question: 'Which?', header: 'Pick', options: [], multiSelect: null}]}));
  assert.ok(ask.success, JSON.stringify(ask.error?.issues));
  const choice = schemas.AskUserQuestion.safeParse(normalizeToolInput('AskUserQuestion', {questions: [{question: 'Which?', header: 'Pick', options: [{label: 'A', description: ''}, {label: 'B', description: ''}]}]}));
  assert.ok(choice.success, JSON.stringify(choice.error?.issues));

  const edit = schemas.Edit.safeParse(normalizeToolInput('Edit', {file_path: '/a.ts', old_string: 'x', new_string: '', replace_all: null}));
  assert.ok(edit.success, JSON.stringify(edit.error?.issues));
  assert.equal((edit.data as {new_string: string}).new_string, '', 'an empty replacement is a deletion, not filler');

  const cancel = schemas.CancelActor.safeParse(normalizeToolInput('CancelActor', {actor: 'techne', scope: 'tool', tool_id: '', reason: 'stuck'}));
  assert.ok(cancel.success, JSON.stringify(cancel.error?.issues));

  const automa = schemas.Automa.safeParse(normalizeAutomaInput({jobs: [], wait: ['T1'], release: [], context: '', style: '', mode: '', continueAct: null}));
  assert.ok(automa.success, JSON.stringify(automa.error?.issues));
});

test('validateToolCall applies the same normalisation', () => {
  const check = validateToolCall({id: 'c', name: 'Actor', arguments: JSON.stringify({tasks: [{ownerId: 'techne', prompt: 'do it', owns: [], node: ''}], resumeBatch: ''})});
  assert.equal(check.valid, true);
});

test('Plan lenient input regressions: the four v17 refused shapes all apply as intended without dropping op-level fields', async () => {
  // 1. create with title-fragment `after`
  await withBoard(async board => {
    const createCall = {
      op: 'create',
      title: '鹈鹕骑车 SVG 动画（单文件 HTML）',
      nodes: [
        {title: '场景美术：鹈鹕与自行车静态 SVG 编排', owner: 'kalon', acceptance: ['清晰剪影']},
        {title: '动画引擎：滚动、踏频、IK 与视差', owner: 'techne', after: ['美术'], acceptance: ['单 rAF 同步']},
        {title: '独立审计与缺陷分级', owner: 'aletheia', after: ['引擎'], acceptance: ['缺陷分级']},
      ],
    };
    assert.deepEqual(normalizePlanInput(normalizePlanInput(createCall)), normalizePlanInput(createCall), 'idempotent');
    const created = await plan(board, createCall);
    assert.equal(created.isError, false, created.text);
    const active = board.active()!;
    assert.deepEqual(active.nodes.find(n => n.id === '2')!.after, ['1']);
    assert.deepEqual(active.nodes.find(n => n.id === '3')!.after, ['2']);

    // 2. ops items with no `op` (and bare top-level `op: "add"`), plus flat `title/owner/after/acceptance`
    const call2 = {
      op: 'add',
      ops: [
        {title: '角色辨识度定向返工', owner: 'kalon', after: ['1'], acceptance: ['60% 可读']},
        {title: '动效回归与速度线修正', owner: 'techne', after: ['1', '4'], acceptance: ['运动连贯']},
        {title: '返工面复查', owner: 'aletheia', after: ['4', '5'], acceptance: ['交付结论']},
      ],
    };
    assert.deepEqual(normalizePlanInput(normalizePlanInput(call2)), normalizePlanInput(call2), 'call2 idempotent');
    const added2 = await plan(board, call2);
    assert.equal(added2.isError, false, added2.text);
    assert.equal(board.active()!.nodes.length, 6);
    assert.equal(board.active()!.nodes.find(n => n.id === '4')!.owner, 'kalon');
    assert.deepEqual(board.active()!.nodes.find(n => n.id === '5')!.after, ['1', '4']);
    assert.deepEqual(board.active()!.nodes.find(n => n.id === '6')!.acceptance, ['交付结论']);
  });

  // 2b. ops items without `op` and with NO top-level `op`
  await withBoard(async board => {
    await plan(board, {op: 'create', title: 'P', nodes: [{title: 'Art', owner: 'kalon'}]});
    const callNoOp = {
      ops: [
        {title: 'Rework art', owner: 'kalon', after: ['1'], acceptance: ['sharp silhouette']},
        {title: 'Verify rework', owner: 'aletheia', after: ['Rework'], acceptance: ['shippable']},
      ],
    };
    assert.deepEqual(normalizePlanInput(normalizePlanInput(callNoOp)), normalizePlanInput(callNoOp), 'idempotent');
    const res = await plan(board, callNoOp);
    assert.equal(res.isError, false, res.text);
    const active = board.active()!;
    assert.deepEqual(active.nodes.find(n => n.id === '2')!.after, ['1']);
    assert.deepEqual(active.nodes.find(n => n.id === '3')!.after, ['2']);
    assert.deepEqual(active.nodes.find(n => n.id === '3')!.acceptance, ['shippable']);
  });

  // 3. flat `{op: "add", title, owner, after, acceptance}` (no `nodes`)
  await withBoard(async board => {
    await plan(board, {op: 'create', title: 'P', nodes: [{title: 'First', owner: 'kalon'}]});
    const flatAdd = {
      ops: [
        {op: 'add', title: 'Second', owner: 'techne', after: ['1'], acceptance: ['smooth motion']},
        {op: 'add', title: 'Third', owner: 'aletheia', after: ['2'], acceptance: ['looks right']},
      ],
    };
    assert.deepEqual(normalizePlanInput(normalizePlanInput(flatAdd)), normalizePlanInput(flatAdd), 'flatAdd idempotent');
    const res = await plan(board, flatAdd);
    assert.equal(res.isError, false, res.text);
    const active = board.active()!;
    assert.equal(active.nodes.find(n => n.id === '2')!.owner, 'techne');
    assert.deepEqual(active.nodes.find(n => n.id === '2')!.after, ['1']);
    assert.deepEqual(active.nodes.find(n => n.id === '2')!.acceptance, ['smooth motion']);
    assert.deepEqual(active.nodes.find(n => n.id === '3')!.after, ['2']);
  });

  // 4. mixed `{op: "add", nodes: [{title}], owner, after, acceptance}` merges op-level fields without dropping them; node's own value wins
  await withBoard(async board => {
    await plan(board, {op: 'create', title: 'P', nodes: [{title: 'Base', owner: 'kalon'}]});
    const mixed = {
      ops: [
        {op: 'add', nodes: [{title: 'Rework'}], owner: 'kalon', after: ['1'], acceptance: ['clean outline']},
        {op: 'add', nodes: [{title: 'Override', owner: 'aletheia'}], owner: 'techne', after: ['2'], acceptance: ['verified']},
      ],
    };
    assert.deepEqual(normalizePlanInput(normalizePlanInput(mixed)), normalizePlanInput(mixed), 'mixed idempotent');
    const res = await plan(board, mixed);
    assert.equal(res.isError, false, res.text);
    const active = board.active()!;
    assert.equal(active.nodes.find(n => n.id === '2')!.owner, 'kalon');
    assert.deepEqual(active.nodes.find(n => n.id === '2')!.after, ['1']);
    assert.deepEqual(active.nodes.find(n => n.id === '2')!.acceptance, ['clean outline']);
    assert.equal(active.nodes.find(n => n.id === '3')!.owner, 'aletheia', 'node own owner wins over op-level owner');
    assert.deepEqual(active.nodes.find(n => n.id === '3')!.after, ['2']);
    assert.deepEqual(active.nodes.find(n => n.id === '3')!.acceptance, ['verified']);

    // Multi-node `add` with op-level node fields is refused with a clear fix (never silently dropped)
    const multiMixed = await plan(board, {
      op: 'add',
      nodes: [{title: 'One'}, {title: 'Two'}],
      owner: 'techne',
      after: ['1'],
    });
    assert.equal(multiMixed.isError, true);
    assert.match(multiMixed.text, /2 nodes and op-level owner, after/);
    assert.match(multiMixed.text, /Fix:/);
  });
});

test('Plan schema validation failure returns one plain sentence plus one minimal example instead of raw Zod text', () => {
  const cases = [
    {ops: [{id: '1'}]}, // missing op with id (cannot infer add)
    {op: 'bogus'}, // invalid op enum
    {op: 'create', title: 'T', nodes: [{owner: 'techne'}]}, // node missing title
    {op: 'create', title: 'T', nodes: [{title: 'A', after: '1'}]}, // after not array
    {op: 'create', title: 'T', nodes: 'not-a-list'}, // nodes not array
    {foo: 'bar'}, // unknown key without op
  ];
  for (const args of cases) {
    const check = validateToolCall({id: 'c', name: 'Plan', arguments: JSON.stringify(args)});
    assert.equal(check.valid, false, JSON.stringify(args));
    if (check.valid) continue;
    assert.match(check.error, /Example: \{/, check.error);
    assert.doesNotMatch(check.error, /Parameter validation failed|Invalid option|expected one of|Unrecognized key|ops\.0\.op/, check.error);
    assert.ok(!check.error.includes('\n'), 'single-line plain refusal: ' + check.error);
  }
});

test('Plan accepts an exact echo of the first batch step and rejects divergent evidence', async () => {
  await withBoard(async board => {
    const start = await plan(board, {op: 'create', title: 'Link', nodes: [{title: 'Verify', owner: 'logox'}]});
    assert.equal(start.isError, false, start.text);
    const first = {op: 'accept', id: '1', title: 'Verify', nodes: [], after: [], acceptance: [], parent: '1', owner: 'logox', note: '', evidence: ['reply received']};
    const ops = [first, {...first, op: 'close', evidence: []}];
    assert.match((await plan(board, {...first, evidence: ['different'], ops})).text, /either op or ops/);
    assert.equal(board.active()!.status, 'active');
    const accepted = await plan(board, {...first, ops});
    assert.equal(accepted.isError, false, accepted.text);
    assert.equal(board.peek()!.status, 'closed');
  });
});
