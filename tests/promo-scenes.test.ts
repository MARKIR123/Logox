import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {sandbox, sceneApplication, SCENE_PROMPTS} from './promo/script.js';
import {waitForSnapshot} from './runtime-fixture.js';
import {answerEnvelope} from '../src/runtime/interactions.js';
import type {Answer} from '../src/runtime/contracts.js';

test('promo scene "team": Kalon draws the pelican, Techne builds the page and animates it, they talk, and the plan closes', async () => {
  const box = await sandbox('team');
  const app = await sceneApplication(box, {speed: 0});
  try {
    await app.submit(SCENE_PROMPTS.team);
    await waitForSnapshot(app.store, state => state.messages.some(message => message.ownerId === 'logox' && message.text.startsWith('完成了')), 30000);
    await waitForSnapshot(app.store, state => state.activities.every(item => item.status === 'completed'), 30000);
    const svg = await readFile(join(box.cwd, 'pelican.svg'), 'utf8');
    assert.match(svg, /id="wheel-front"/); assert.match(svg, /@keyframes spin/); assert.doesNotMatch(svg, /<!-- motion -->/);
    assert.match(await readFile(join(box.cwd, 'index.html'), 'utf8'), /src="pelican.svg"/);
    const snapshot = app.store.getSnapshot();
    const failed = snapshot.messages.filter(message => message.kind === 'tool' && message.step?.state === 'failed');
    assert.deepEqual(failed.map(message => message.text), [], 'no refused close and no failed tool');
    // Each companion ran one activity: the peer message reached them mid-task, not as a wake-up after their report.
    assert.deepEqual(['kalon', 'techne'].map(owner => snapshot.activities.filter(item => item.ownerId === owner).length), [1, 1]);
  } finally {await app.close(); await rm(box.root, {recursive: true, force: true});}
});

test('promo scene "recruit": two question pages, the confirm page, and the new member joins the roster', async () => {
  const box = await sandbox('recruit');
  const app = await sceneApplication(box, {speed: 0});
  try {
    await app.submit(SCENE_PROMPTS.recruit);
    const answer = async (answers: Record<string, Answer>) => {
      await waitForSnapshot(app.store, state => state.interactions.some(item => item.status === 'pending'), 30000);
      const pending = app.store.interactions.list().find(item => item.status === 'pending')!;
      assert.equal(pending.kind, 'question');
      const outcome = app.store.interactions.respond(answerEnvelope(pending, {kind: 'question', answers}));
      assert.ok(outcome.ok, JSON.stringify(outcome) + ' ' + JSON.stringify(pending.kind === 'question' ? pending.questions.map(q => [q.id, q.multiSelect, q.options?.map(o => o.id)]) : pending));
      await waitForSnapshot(app.store, state => !state.interactions.some(item => item.requestId === pending.requestId && item.status === 'pending'));
    };
    await answer({q0: {type: 'option', optionId: 'o0'}, q1: {type: 'options', optionIds: ['o0', 'o1']}, q2: {type: 'option', optionId: 'o0'}, q3: {type: 'option', optionId: 'o0'}});
    await answer({q0: {type: 'option', optionId: 'o1'}, q1: {type: 'option', optionId: 'o1'}, q2: {type: 'option', optionId: 'o1'}});
    await answer({confirm: {type: 'option', optionId: 'create'}});
    await waitForSnapshot(app.store, state => state.activities.filter(item => item.ownerId === 'logox').every(item => item.status === 'completed'), 30000);
    const member = app.actors.find('grammateus');
    assert.equal(member?.name, 'Grammateus'); assert.equal(member?.color, '#B48EAD'); assert.equal(member?.symbol, '✎');
    assert.match(await readFile(join(box.cwd, '.logox', 'actors', 'grammateus.md'), 'utf8'), /title: Archivist/);
  } finally {await app.close(); await rm(box.root, {recursive: true, force: true});}
});
