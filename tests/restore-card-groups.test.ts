import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config/config.js';
import {Journal} from '../src/store/journal.js';
import {cardGroups} from '../src/runtime/card-groups.js';
import {createTestApplication, projectData} from './runtime-fixture.js';
import type {Provider} from '../src/runtime/messages.js';

const provider: Provider = {async respond() {return {message: {role: 'assistant', text: 'Done'}, stop: 'complete'};}};

test('a restored session keeps the plan node of its activities, so the card groups match the live ones', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-restore-nodes-')));
  const sessionId = 'restore-card-groups';
  try {
    const journal = new Journal(join(await projectData(cwd, cwd), 'state', 'sessions'));
    const base = {ownerId: 'techne', source: 'logox', status: 'completed' as const, rootActivityId: 'root', parentActivityId: 'root', inputKind: 'director' as const, stopReason: 'completed' as const, planNode: 'n1'};
    // One attempt only has a checkpoint; the other also has a ledger entry.
    await journal.checkpoint(sessionId, {...base, activityId: 'a1', prompt: 'first try', time: 1000});
    await journal.checkpoint(sessionId, {...base, activityId: 'a2', prompt: 'second try', time: 2000});
    await journal.append({version: 1, sessionId, time: 2001, ownerId: 'techne', role: 'user', activityId: 'a2', source: 'logox', inputKind: 'director',
      text: 'second try', message: {role: 'user', text: 'second try'}});
    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
    const app = await createTestApplication({cwd, config, provider, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'), sessionId, resume: true});
    try {
      const activities = app.store.getSnapshot().activities.filter(activity => activity.ownerId === 'techne');
      assert.deepEqual(activities.map(activity => activity.planNode).sort(), ['n1', 'n1']);
      const groups = cardGroups(activities);
      assert.equal(groups.size, 2);
      assert.deepEqual(groups.get('a1')?.attempts, ['a1', 'a2']);
      assert.equal(groups.get('a2')?.latest, true);
    } finally {await app.close();}
  } finally {await rm(cwd, {recursive: true, force: true});}
});
