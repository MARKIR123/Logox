import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {digest} from '../src/context/budget.js';
import {ProviderError} from '../src/providers/http.js';
import {loadConfig} from '../src/config/config.js';
import type {ModelRequest, ModelTurn, Provider} from '../src/runtime/messages.js';
import {createTestApplication} from './runtime-fixture.js';
import {waitFor} from './wait-for.js';

const question = '继续谈技能晋升吧。';
const original = '共同维护与跨项目适用分开判断。';
const correction = '共同维护与跨项目适用独立评估。';
const open = '何时值得扩大试用？';
const board = `## [handoff:team-learning] 团队工具如何成长
- Aliases: 技能晋升, skill promotion
- Decision: [Kurios](memory/team-learning.md)
- Open: ${open}
`;
const reply: ModelTurn = {stop: 'complete', message: {role: 'assistant', text: 'Discussion finished.'}};
const messages = (request: ModelRequest) => request.messages.map(m => m.text).join('\n');
const occurrences = (text: string, part: string) => text.split(part).length - 1;

type Submit = (text: string) => Promise<ModelRequest[]>;
type Session = (id: string, task: (submit: Submit, ledger: () => Promise<string>, app: Awaited<ReturnType<typeof createTestApplication>>) => Promise<void>, first?: ModelTurn | (() => Promise<never>)) => Promise<void>;

async function project(run: (session: Session, revise: (body: string) => Promise<void>) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'logox-test-board-')));
  const cwd = join(root, 'project'), home = join(root, 'home'), dir = join(cwd, '.logox');
  try {
    await mkdir(home); await mkdir(join(dir, 'memory'), {recursive: true});
    const revise = (body: string) => writeFile(join(dir, 'memory', 'team-learning.md'),
      `---\nname: team-learning\ndescription: How the team learns\nmetadata:\n  type: project\n---\n${body}\n`);
    await writeFile(join(dir, 'bulletin.md'), board); await revise(original);
    const config = await loadConfig(cwd, {permissions: {mode: 'creative'}, provider: {model: 'fixture', context_window: 131072}, kernel: {request_fingerprints: true, max_retries: 1}}, {}, home, root);
    // No async memory selection: even a one-answer conversation must receive the handoff.
    await run(async (sessionId, task, first) => {
      const requests: ModelRequest[] = [];
      const provider: Provider = {async respond(request) {
        requests.push(request);
        if (requests.length !== 1 || !first) return reply;
        return typeof first === 'function' ? first() : first;
      }};
      const app = await createTestApplication({cwd, config, sessionId, provider, resourceOptions: {home, boundary: root}, env: {}, authPath: join(root, 'auth.json')});
      try {
        await task(async text => {
          const start = requests.length;
          await app.submit(text);
          await waitFor(() => requests.length > start && !app.ensemble.isBusy(), Boolean, {label: 'board conversation finished'});
          return requests.slice(start);
        }, async () => (await app.journal.load(sessionId, 'logox')).map(entry => entry.text).join('\n'), app);
      } finally {await app.close();}
    }, revise);
  } finally {await rm(root, {recursive: true, force: true});}
}

function delivered(request: ModelRequest, decision: string) {
  assert.equal(occurrences(messages(request), decision), 1, 'one copy of the linked decision');
  const card = request.messages.find(m => m.role === 'context' && m.text.includes(decision));
  assert.ok(card, 'delivered as context, not a human instruction');
  assert.ok(card.text.includes(open));
  assert.match(card.text, /memory[\\/]team-learning\.md/);
  assert.ok(!request.system.includes(decision) && !request.system.includes(open));
}

for (const owner of ['logox', 'techne']) {
  test(`a fresh ${owner} gets the decision, question and source in the only provider request`, () => project(async session => {
    await session('fresh', async submit => {
      const requests = await submit(owner === 'logox' ? question : '@techne ' + question);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.fingerprint?.ownerId, owner);
      delivered(requests[0]!, original);
    });
  }));
}

test('the assignment itself selects a handoff for the first Techne request', () => project(async session => {
  const args = {briefCheck: 'skip', tasks: [{ownerId: 'techne', title: 'Discuss the project', prompt: question}]};
  await session('dispatch', async submit => {
    const requests = await submit('请同伴讨论项目。');
    const techne = requests.find(r => r.fingerprint?.ownerId === 'techne');
    assert.ok(techne, 'Actor actually dispatched');
    assert.ok(!messages(requests[0]!).includes(original));
    delivered(techne, original);
  }, {stop: 'tools', message: {role: 'assistant', text: '', toolCalls: [{id: 'delegate', name: 'Actor', arguments: JSON.stringify(args)}]}});
}));

test('neither an unrelated task nor a vague continuation receives board content', () => project(async session => {
  for (const [i, text] of ['画一只骑车的鹈鹕', '继续'].entries()) {
    await session('control-' + i, async submit => {
      const requests = await submit(text);
      assert.equal(requests.length, 1);
      const all = requests[0]!.system + messages(requests[0]!);
      assert.ok(!all.includes(original) && !all.includes(open));
    });
  }
}));

test('a folded card is restored once to the actual provider projection without rewriting the ledger', () => project(async session => {
  await session('fold', async (submit, ledger, app) => {
    delivered((await submit(question))[0]!, original);
    const entries = await app.journal.load('fold', 'logox');
    await app.journal.saveContext({version: 1, sessionId: 'fold', ownerId: 'logox', sourceLength: entries.length,
      sourceHash: digest(entries), folded: [0], archives: []});
    const next = (await submit(question))[0]!;
    assert.ok(next.messages.some(m => m.role === 'context' && m.kind === 'ledger'), 'the previous round really folded');
    delivered(next, original);
    delivered((await submit(question))[0]!, original);
    assert.equal(occurrences(await ledger(), original), 2);
  });
}));

test('a retry after a correction carries the new board version', () => project(async (session, revise) => {
  await session('retry', async (submit, ledger) => {
    const attempts = await submit(question);
    assert.equal(attempts.length, 2);
    delivered(attempts[0]!, original);
    delivered(attempts[1]!, correction);
    assert.equal(occurrences(await ledger(), correction), 1);
  }, async () => {
    await revise(correction);
    throw new ProviderError('Temporary service unavailable', true, 'temporary', {status: 503});
  });
}));

test('an unchanged handoff stays single; editing only the linked record reaches the next relevant request', () => project(async (session, revise) => {
  await session('versions', async (submit, ledger) => {
    const first = (await submit(question))[0]!;
    const same = (await submit('再谈技能晋升。'))[0]!;
    await revise(correction);
    const unrelated = (await submit('画一只骑车的鹈鹕'))[0]!;
    const changed = (await submit('继续 [[team-learning]]'))[0]!;
    const again = (await submit(question))[0]!;
    delivered(first, original); delivered(same, original);
    assert.ok(!messages(unrelated).includes(correction), 'old history is not a fresh query');
    delivered(changed, correction); delivered(again, correction);
    const history = await ledger();
    assert.equal(occurrences(history, original), 1, 'unchanged cards must not accumulate behind the projection');
    assert.equal(occurrences(history, correction), 1);
  });
  await session('versions', async (submit, ledger) => {
    delivered((await submit(question))[0]!, correction);
    assert.equal(occurrences(await ledger(), correction), 1, 'restore keeps the visible version');
  });
}));
