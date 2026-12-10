import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PermissionEngine} from '../src/permissions/engine.js';
import {PermissionGuard, extractJsonObject, parseVerdict} from '../src/permissions/guard.js';
import type {ActorContext} from '../src/actors/ensemble.js';
import type {ModelTurn} from '../src/runtime/messages.js';

const reply = (text: string): ModelTurn => ({stop: 'complete', message: {role: 'assistant', text}, usage: {input: 1, output: 1}});

test('verdict parsing accepts fences, surrounding prose and braces inside strings', () => {
  assert.deepEqual(parseVerdict('{"decision":"allow","reason":"ok"}'), {decision: 'allow', reason: 'ok'});
  assert.equal(parseVerdict('```json\n{"decision":"danger","reason":"wipes data"}\n```').decision, 'danger');
  assert.equal(parseVerdict('Verdict follows: {"decision":"allow","reason":"a } b { c"} Thanks.').reason, 'a } b { c');
  assert.equal(extractJsonObject('no json here'), undefined);
  assert.throws(() => parseVerdict('nothing'), /^Error: invalid verdict: no JSON/);
  assert.throws(() => parseVerdict('{"decision":"maybe","reason":"x"}'), /invalid verdict: decision/);
});

async function fixture(respond: () => Promise<ModelTurn>, questions: string[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-verdict-'));
  const engine = new PermissionEngine(cwd, 'auto', undefined, undefined, join(cwd, 'mode.json'));
  const guard = new PermissionGuard(engine, {reviewer: () => ({model: 'm', provider: {respond} as never})});
  const context: ActorContext = {sessionId: 's', activityId: 'a', ownerId: 'logox', history: [], signal: new AbortController().signal,
    reviewMessages: () => [{role: 'user', text: 'do it'}], say() {}, report() {}, record: async () => {},
    permission: async () => false,
    ask: async request => {questions.push(request.kind === 'question' ? request.questions[0]!.question : ''); return {status: 'cancelled', reason: 'fixture'};}};
  return {guard, context, cleanup: () => rm(cwd, {recursive: true, force: true})};
}

test('fenced and prose-wrapped verdicts allow the operation', async () => {
  for (const text of ['```json\n{"decision":"allow","reason":"fine"}\n```', 'Sure! {"decision":"allow","reason":"fine"}']) {
    const f = await fixture(async () => reply(text), []);
    try {assert.equal(await f.guard.authorize({tool: 'unknown', paths: [], risky: false}, {}, f.context), true);}
    finally {await f.cleanup();}
  }
});

test('an unusable verdict is denied without asking: the reason names the failure and the record keeps it', async () => {
  const questions: string[] = [];
  const f = await fixture(async () => reply('I cannot decide'), questions);
  try {
    const target = {tool: 'Shell', command: 'rm -rf build && npm run build', paths: [], risky: false};
    const result = await f.guard.authorizeDetailed(target, {command: target.command, description: 'Rebuild the project from scratch'}, f.context);
    assert.equal(result.allowed, false); assert.match(result.reason!, /could not be confirmed.*invalid verdict: no JSON object/);
    const record = f.guard.snapshot().at(-1)!;
    assert.equal(record.decision, 'deny'); assert.equal(record.source, 'failure'); assert.match(record.reason, /invalid verdict/);
  } finally {await f.cleanup();}
  const failing = await fixture(async () => {throw new Error('offline');}, questions);
  try {
    assert.match((await failing.guard.authorizeDetailed({tool: 'unknown', paths: [], risky: false}, {}, failing.context)).reason!, /provider error: offline/);
  } finally {await failing.cleanup();}
  const incomplete = await fixture(async () => ({...reply('{}'), stop: 'length'}), questions);
  try {
    assert.match((await incomplete.guard.authorizeDetailed({tool: 'unknown', paths: [], risky: false}, {}, incomplete.context)).reason!, /incomplete turn/);
  } finally {await incomplete.cleanup();}
  assert.deepEqual(questions, []);
});
