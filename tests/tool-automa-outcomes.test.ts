import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('../../scripts/automa-outcomes.mjs', import.meta.url));

test('Automa analysis reads old and current session records without counting workers twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-automa-outcomes-'));
  try {
    const dir = join(root, 'projects', 'fixture', 'state', 'sessions', 'sample');
    await mkdir(join(dir, 'subagents'), {recursive: true});
    const lines = (entries: object[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
    const usage = (input: number, cost: number) => ({input, cost, currency: 'USD'});
    const contextSignal = {mode: 'shadow', tokens: 12_401, batches: 2, threshold: 12_000, tier: 'tiered',
      contextTokens: 43_000, dispatcherModel: 'fixture/full', readModel: 'fixture/read'};
    const dispatch = (callId: string, dispatchId?: string) => ({role: 'tool', activityId: 'a', message: {callId}, step: {swarm: {dispatchId, jobs: [{id: 'L1'}]}}});
    await writeFile(join(dir, 'director.jsonl'), lines([
      {ownerId: 'logox', role: 'assistant', usage: usage(100, 2)}, {ownerId: 'logox', role: 'assistant', usage: usage(300, 2)},
      dispatch('old'), dispatch('old', 'new'), {ownerId: 'logox', activityId: 'a', role: 'tool', step: {automaContextSignal: contextSignal}},
    ]));
    await writeFile(join(dir, 'subagents', 'techne.jsonl'), lines([{ownerId: 'techne', role: 'assistant', usage: usage(400, 2)}]));
    await writeFile(join(dir, 'usage.jsonl'), lines([{category: 'summary', usage: usage(50, 1)}]));
    const event = (fields: object) => ({parentActivityId: 'a', jobIndex: 0, ...fields});
    await writeFile(join(dir, 'subagents', 'automa.jsonl'), lines([
      event({event: 'start', id: 'L1'}), event({event: 'message', usage: usage(200, 1)}),
      event({event: 'end', status: 'done', model: 'fixture/read', route: 'read'}),
      event({event: 'start', dispatchId: 'new', id: 'L1'}), event({event: 'message', dispatchId: 'new', usage: usage(100, 1)}),
      event({event: 'end', dispatchId: 'new', status: 'done', model: 'fixture/read', route: 'vision'}),
      event({event: 'message', dispatchId: 'fork', kind: 'fork', usage: usage(500, 1)}),
      event({event: 'end', dispatchId: 'fork', kind: 'fork', status: 'done', model: 'fixture/full', route: 'read'}),
      event({event: 'start', id: 'B1', title: 'Check dispatch briefs'}),
      event({event: 'message', usage: usage(100, 2)}),
      event({event: 'end', id: 'B1', status: 'done', model: 'fixture/read', route: 'code'}),
    ]) + '{torn\n');
    for (const input of [dir, join(root, 'projects')]) {
      const report = JSON.parse(execFileSync(process.execPath, [script, input, '--json'], {encoding: 'utf8'}));
      assert.equal(report.sessions.length, 1);
      const [row] = report.sessions;
      assert.deepEqual([row.dispatches, row.jobs, row.briefChecks, row.workerReplies], [2, 2, 1, 3]);
      assert.deepEqual(row.jobsByRoute, {read: 1, code: 0, vision: 1});
      assert.equal(row.workerCostShare, 4 / 12);
      assert.equal(row.byActor.logox.averageContextTokens, 200);
      assert.equal(row.byActor.techne.averageContextTokens, 400);
      assert.deepEqual(row.contextSignals, [{actor: 'logox', activityId: 'a', ...contextSignal}]);
      assert.equal(report.outcomesByModel['fixture/read'].done, 3);
    }
  } finally {await rm(root, {recursive: true, force: true});}
});
