import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Ensemble} from '../src/actors/ensemble.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Journal} from '../src/store/journal.js';

test('independent, linked and resumed tasks do not turn assistant prose into progress metadata', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'logox-actor-label-'));
  const journal = new Journal(directory), store = new RuntimeStore();
  const seen: string[] = [];
  const ensemble = new Ensemble('s', store, journal, async (prompt, context) => {
    seen.push(prompt);
    context.say('⏵ Inspecting layout');
  });
  try {
    const first = ensemble.dispatch('techne', 'first'); await first.done;
    await ensemble.dispatch('techne', 'independent').done;
    await ensemble.dispatch('techne', 'related', 'logox', {parentActivityId: first.activityId}).done;
    await ensemble.dispatch('techne', 'resume', 'logox', {resumeTaskId: first.activityId}).done;
    assert.equal(seen.length, 4);
    const tasks = await journal.tasks('s');
    assert.equal(tasks.length, 4);
    assert.ok(tasks.every(task => !('progress' in task)));
    assert.ok(store.getSnapshot().activities.every(activity => !('progress' in activity)));
  } finally {await ensemble.close(); await rm(directory, {recursive: true, force: true});}
});