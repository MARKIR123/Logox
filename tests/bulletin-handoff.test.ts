import assert from 'node:assert/strict';
import {link, mkdir, mkdtemp, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {boardHandoff} from '../src/actors/bulletin-handoff.js';
import {PermissionEngine} from '../src/permissions/engine.js';
import {Tools} from '../src/tools/tools.js';
import {rowText, toolFixture} from './tool-fixture.js';
import type {ActorContext} from '../src/actors/ensemble.js';

const topic = `## [handoff:team-learning] 团队工具如何成长
- Aliases: 技能晋升, skill promotion
- Decision: [Kurios](memory/team-learning.md)
- Open: 何时值得扩大试用？
- Proposal: DO NOT INCLUDE
`;
const record = `---
name: team-learning
description: independent axes
metadata:
  type: project
---
共同维护。

跨项目另议。

**Why:** DO NOT INCLUDE`;

async function setup(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'logox-handoff-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const memory = join(cwd, '.logox', 'memory'), source = join(memory, 'team-learning.md'), board = join(cwd, '.logox', 'bulletin.md');
  await mkdir(memory, {recursive: true});
  await writeFile(board, topic);
  await writeFile(source, record);
  return {cwd, memory, source, board, ask: (query = '继续谈技能晋升吧') => boardHandoff(cwd, query)};
}

test('only a linked, oversized decision adds a model note to successful Write and Edit receipts', async t => {
  const {cwd, source, ask, board} = await setup(t);
  const tools = new Tools(cwd, undefined, new PermissionEngine(cwd, 'creative'), {home: join(cwd, 'home')});
  const context: ActorContext = {sessionId: 'board', ownerId: 'logox', activityId: 'write', history: [], signal: new AbortController().signal,
    report() {}, say() {}, async record() {}, async ask() {return {status: 'cancelled', reason: 'Unused'};}, async permission() {return false;}};
  const run = (name: string, args: object) => tools.execute({id: name, name, arguments: JSON.stringify({file_path: source, ...args})}, context);
  const fact = '实'.repeat(400);
  const content = record.replace('共同维护。\n\n跨项目另议。', fact + '!') + 'x'.repeat(2000);
  await rm(source);
  const write = await run('Write', {content});
  assert.equal(write.fileWritten, true);
  const card = toolFixture('Write', {file_path: source, content}, write.text, 'completed', 0, write.facts).rows().map(rowText).join('\n');
  assert.match(card, /team-learning/);
  assert.doesNotMatch(card, /Board handoff unavailable/);
  assert.match(write.text, /Created\.\n.*1201\/1200 UTF-8 bytes.*\*\*Why:\*\*/);
  assert.deepEqual((await ask())?.paths, []);
  const edit = (old_string: string, new_string: string) => run('Edit', {old_string, new_string});
  assert.equal((await edit(fact + '!', fact)).text, 'Applied.');
  assert.equal((await ask())?.paths.length, 1);
  assert.match((await edit(fact, fact + '   !')).text, /1202\/1200 UTF-8 bytes/);
  await writeFile(board, topic + topic);
  assert.equal((await edit('   !', '   !!')).text, 'Applied.');
  await writeFile(board, topic.replace('memory/team-learning.md', 'memory/other.md'));
  assert.equal((await edit('!!', '!!!')).text, 'Applied.');
  await writeFile(board, topic);
  assert.equal((await edit('type: project', 'type: user')).text, 'Applied.');
});

test('first request gets a current, attributed decision and open question only', async t => {
  const {ask, source, board} = await setup(t);
  const first = await ask();
  assert.ok(first);
  assert.deepEqual(first.paths, [source]);
  assert.match(first.text, /Kurios.*共同维护。.*跨项目另议。/);
  assert.match(first.text, /何时值得扩大试用？/);
  assert.match(first.text, /\.logox\/memory\/team-learning\.md/);
  assert.doesNotMatch(first.text, /DO NOT INCLUDE/);
  for (const query of ['[[team-learning]]', '谈谈团队工具如何成长', 'SKILL promotion?']) assert.deepEqual(await ask(query), first);
  await writeFile(board, topic + '\n## unrelated\ntext');
  assert.deepEqual(await ask(), first);
  await writeFile(source, record.replace('共同维护', '先试用'));
  const next = await ask();
  assert.notEqual(next?.version, first.version);
  assert.match(next!.text, /先试用/);
  await writeFile(board, topic.replace('何时', '谁来'));
  assert.notEqual((await ask())?.version, next!.version);
});

test('no guessing from unrelated, negated, ambiguous or example-only mentions', async t => {
  const {ask, board} = await setup(t);
  for (const query of ['继续', '画骑车的鹈鹕', 'skill promotions', 'upskill promotion', '不要谈技能晋升', 'Skip skill promotion', '不谈 [[team-learning]]']) {
    assert.equal(await ask(query), undefined, query);
  }
  for (const sample of ['```md\n' + topic + '```', '<!--\n' + topic + '-->', topic.replace('[handoff:team-learning]', '[old]')]) {
    await writeFile(board, sample);
    assert.equal(await ask(), undefined);
  }
  await writeFile(board, topic + topic.replace('handoff:team-learning', 'handoff:other').replace('团队工具如何成长', '另外议题'));
  assert.equal(await ask(), undefined);
  assert.equal((await ask('[[team-learning]]'))?.paths.length, 1);
  assert.equal(await ask('[[team-learning]] [[other]]'), undefined);
  await writeFile(board, topic + topic);
  assert.equal(await ask(), undefined);
});

test('unavailable sources disclose neither a path nor a stale decision', async t => {
  const {ask, source, board} = await setup(t);
  async function check() {
    const result = await ask('[[team-learning]]');
    assert.match(result!.text, /source unavailable/);
    assert.deepEqual(result!.paths, []);
    assert.doesNotMatch(result!.text, /共同|何时|private|memory|Kurios/);
  }
  for (const path of ['../private.md', 'memory/../../private.md', '/private.md', 'memory\\private.md', 'https://private.md']) {
    await writeFile(board, topic.replace('memory/team-learning.md', path));
    await check();
  }
  await writeFile(board, topic);
  for (const body of ['bad yaml', record.replace('project', 'user'), record.replace('team-learning', 'another'),
    record.replace('metadata:', 'visible_scope: private\nmetadata:'), record.replace('metadata:', 'scope: user\nmetadata:'),
    record.replace('共同', '字'.repeat(400)), record + 'x'.repeat(32768)]) {
    await writeFile(source, body);
    await check();
  }
  await rm(source);
  await check();
  await writeFile(board, topic + 'x'.repeat(131072));
  await check();
  await rm(board);
  await check();
});

test('linked directories and multiply linked records are not team sources', async t => {
  const {ask, cwd, memory, source} = await setup(t);
  const alias = join(cwd, 'copy.md');
  await link(source, alias);
  assert.deepEqual((await ask())?.paths, []);
  await rm(alias);
  const outside = join(cwd, 'elsewhere');
  await rename(memory, outside);
  await symlink(outside, memory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await ask())?.paths, []);
});
