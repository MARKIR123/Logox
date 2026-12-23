import {test} from 'node:test';
import assert from 'node:assert/strict';
import {delegationFixture} from './delegation-fixture.js';
import {executeEchoes} from '../src/tools/coordination/EchoesTool/EchoesTool.js';
import {realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {Journal} from '../src/store/journal.js';
import {SessionManager} from '../src/store/sessions.js';
import {filterEntries, searchTerms} from '../src/tui/panels/echoes-layout.js';

const identity = {sessionId: 's', ownerId: 'logox', signal: new AbortController().signal};
const call = (args: object) => ({name: 'Echoes', id: 'lookup', arguments: JSON.stringify(args)});
const query = async (journal: Journal, args: object) => JSON.parse((await executeEchoes(journal, identity, args)).text);
async function sample(journal: Journal, activityId: string, prompt: string, answer: string, ownerId = 'logox') {
  const entry = {version: 1 as const, sessionId: 's', ownerId, activityId};
  await journal.append({...entry, role: 'user', inputKind: 'human', text: prompt});
  await journal.append({...entry, role: 'assistant', text: answer, message: {role: 'assistant', text: answer, reasoning: 'private reason'}});
  await journal.finishRecord('s', ownerId, activityId, 'completed');
}

test('real Echoes dispatch: alternative wordings, attribution and actual lines; neither recall nor synopsis is a new instruction', async t => {
  const results: string[] = [];
  const f = await delegationFixture(async (_prompt, ctx, services) => {
    for (const args of [{queries: ['淡出']}, {queries: ['淡出', '熄灭 LED']}, {queries: ['批准'], humanOnly: true}, {queries: ['批准']},
      {queries: ['候选结论']}, {round: 1}, {queries: ['private', 'hidden']}, {ownerId: 'kalon'}]) {
      const r = await services.execute(call(args), ctx);
      results.push(r.isError ? 'error' : r.text);
    }
  });
  t.after(() => f.close());
  const prompt = '灯光慢慢熄灭。先试做。', answer = 'LED：未批准。';
  await sample(f.journal, 'demo', prompt, answer + '\n<synopsis title="演示">候选结论</synopsis>');
  await sample(f.journal, 'elsewhere', 'hidden', 'hidden', 'kalon');
  await f.ensemble.dispatch('logox', 'hidden', 'logox', {inputKind: 'human'}).done;
  assert.equal(results.length, 8);
  const [none, expanded, human, all, synopsis, read, privateData] = results.slice(0, -1).map(text => JSON.parse(text));
  assert.deepEqual(none.hits, []);
  const hit = expanded.hits[0];
  assert.deepEqual(hit.fields, ['human', 'assistant']);
  assert.equal(hit.query, '熄灭 LED');
  assert.equal(hit.excerpt.line, 1);
  assert.equal(filterEntries([{number: 1, headerId: 'a', title: '演示', owner: 'logox', answer, prompt, summary: '候选结论'}], searchTerms(hit.query))[0]!.number, hit.round);
  assert.deepEqual(human.hits, []);
  assert.equal(all.hits[0].excerpt.by, 'assistant');
  assert.equal(synopsis.hits[0].excerpt.by, 'synopsis');
  assert.deepEqual(read.page, [{by: 'human', line: 1, text: prompt}, {by: 'assistant', line: 2, text: answer}]);
  assert.deepEqual(privateData.hits, []);
  assert.equal(results.at(-1), 'error');
});

test('Echoes follows the active branch and pages visible wording only, even around an emoji or a hidden raw span', async t => {
  const f = await delegationFixture(async () => {});
  t.after(() => f.close());
  const j = f.journal;
  await sample(j, 'one', 'keep', 'example');
  await sample(j, 'two', 'removed', 'old');
  await j.fork('s', ['logox'], ['two']);
  const text = '字'.repeat(3599) + '🧭 Only';
  await sample(j, 'three', text, 'reply');
  assert.deepEqual((await query(j, {queries: ['removed']})).hits, []);
  const {hits} = await query(j, {queries: ['Only']});
  assert.equal(hits[0].excerpt.line, 5);
  const first = await query(j, {round: hits[0].round});
  const rest = await query(j, {round: hits[0].round, offset: first.nextOffset});
  assert.equal(first.nextOffset, 3599);
  assert.equal(first.page[0].text + rest.page[0].text, text);
  assert.equal(rest.page[1].line, 6);
  assert.ok(rest.page[0].text.startsWith('🧭'));
  assert.equal(rest.nextOffset, undefined);
  for (let i = 0; i < 10; i++) await sample(j, 'extra' + i, 'retry', 'done');
  const page = await query(j, {queries: ['retry']});
  assert.equal(page.hits.length, 8);
  assert.equal((await query(j, {queries: ['retry'], before: page.before})).hits.length, 2);
  await assert.rejects(executeEchoes(j, {...identity, signal: AbortSignal.abort()}, {}), {name: 'AbortError'});
});

test('Echoes never represents injected text as a human, and honors the service denial', async t => {
  const results: string[] = [];
  const f = await delegationFixture(async (_prompt, ctx, services) => {
    const r = await services.execute(call({}), ctx);
    results.push(r.disposition ?? r.text);
  }, {authorize: async () => false});
  t.after(() => f.close());
  const entry = {version: 1 as const, sessionId: 's', ownerId: 'logox', activityId: 'fake'};
  await f.journal.append({...entry, role: 'user', text: 'FYI', inputKind: 'human'});
  await f.journal.append({...entry, role: 'user', text: 'hidden', inputKind: 'collaboration'});
  await f.journal.append({...entry, role: 'tool', text: 'hidden'});
  for (const marker of [{memoryOnly: true}, {textToolCall: true}, {contextExcluded: true}] as const) {
    await f.journal.append({...entry, role: 'assistant', text: 'hidden', message: {role: 'assistant', text: 'hidden', ...marker}});
  }
  await f.journal.finishRecord('s', 'logox', 'fake', 'failed');
  assert.deepEqual((await query(f.journal, {queries: ['hidden']})).hits, []);
  assert.deepEqual((await query(f.journal, {round: 1})).page, [{by: 'human', text: 'FYI', line: 1}]);
  await f.ensemble.dispatch('logox', 'check', 'logox', {inputKind: 'human'}).done;
  assert.deepEqual(results, ['denied']);
});

test('Echoes follows a single registered source, not another owner, a hidden branch, an open round or a leftover ledger', async t => {
  const f = await delegationFixture(async () => {});
  t.after(() => f.close());
  const root = await realpath(f.directory);
  const manager = SessionManager.forData(root, root, {writable: true});
  const j = new Journal(join(manager.directory, 'sessions'));
  const source = {sessionId: 'prior'};
  const read = async (args: object) => JSON.parse((await executeEchoes(f.journal, identity, {...source, ...args}, manager)).text);
  const append = async (activityId: string, text: string, ownerId = 'logox', open = false) => {
    await j.append({version: 1, ...source, ownerId, activityId, role: 'user', inputKind: 'human', text});
    if (!open) await j.finishRecord(source.sessionId, ownerId, activityId, 'completed');
  };
  await sample(f.journal, 'local', 'same number here', 'local');
  await append('one', 'source wording');
  await append('two', 'discarded');
  await j.fork(source.sessionId, ['logox'], ['two']);
  await append('other', 'another actor', 'kalon');
  await append('open', 'still running', 'logox', true);
  await assert.rejects(read({}), /Source session unavailable/);
  await manager.touch(source.sessionId, 'title does not belong in the results');
  const args = {queries: ['source', 'discarded', 'another actor', 'still running'], humanOnly: true};
  assert.deepEqual((await query(f.journal, args)).hits, []);
  const found = await read(args);
  assert.equal(found.sessionId, source.sessionId);
  assert.deepEqual(found.hits.map((h: {round: number}) => h.round), [1]);
  assert.equal((await read({round: 1})).page[0].text, 'source wording');
  assert.equal((await query(f.journal, {round: 1})).page[0].text, 'same number here');
  await assert.rejects(read({ownerId: 'kalon'}));
  await assert.rejects(read({sessionId: 'prio'}), /Source session unavailable/);
  await assert.rejects(executeEchoes(f.journal, identity, source, SessionManager.forData(root, join(root, 'other'))), /Source session unavailable/);
  await j.savePending(source.sessionId, {target: 'one', activities: ['one']});
  await assert.rejects(read({round: 1}), /Source session unavailable/);
  await j.savePending(source.sessionId, null);
  let checks = 0;
  const dropping = {directory: manager.directory, async info(id: string) {return ++checks === 1 ? manager.info(id) : undefined;}};
  await assert.rejects(executeEchoes(f.journal, identity, source, dropping), /Source session unavailable/);
  await manager.remove(source.sessionId);
  await assert.rejects(read({}), /Source session unavailable/);
});
