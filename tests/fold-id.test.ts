import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import test from 'node:test';
import {
  activityLookupId, cardRowId, copyTargetId, demoActorFoldId, demoAnsweredFoldId, demoDispatchFoldId, demoEditFoldId,
  demoQuestionFoldId, demoReadFoldId, demoSampleFoldIds, expanderId, faultFoldId, goalFoldId, healedNoticeFoldId,
  imageFoldId, interactionOptionId, isCopyTargetFor, isFaultFold, isFoldRow, isJobFoldFor, jobFoldId, messageHeaderId, noticeFoldId,
  outageGroupFoldId, peerBlockId, peerBodyId, replyFoldId, resultId, reworkId, speakerHeaderId, stageLineId, synopsisFoldId,
  taskDetailFoldId, toolGroupFoldId, toolRunFoldId, turnHeaderId, turnMessageId, unseenMessageId,
} from '../src/tui/timeline/fold-id.js';

test('fold and related row IDs preserve their existing keys', () => {
  const id = 'm:1';
  assert.deepEqual([
    expanderId(id), replyFoldId(id), expanderId(replyFoldId(id)), goalFoldId(id), imageFoldId(id), noticeFoldId(id),
    healedNoticeFoldId(id), synopsisFoldId(id), reworkId(id), taskDetailFoldId(id), faultFoldId(resultId(id)),
    expanderId(faultFoldId(jobFoldId(id, 2))), outageGroupFoldId('provider'), toolGroupFoldId(id), toolRunFoldId(id),
    turnHeaderId(id), speakerHeaderId(id), peerBlockId(id, 0, 1), peerBlockId(id, 1, 2), copyTargetId(id, 18),
    interactionOptionId(id, 2), cardRowId(id, 'top'), cardRowId(id, 'bottom'), cardRowId(id, 'task'), cardRowId(id, 'status'),
  ], [
    'm:1-more', 'm:1-reply', 'm:1-reply-more', 'm:1-goal', 'm:1-image', 'm:1',
    'm:1-heal', 'm:1-synopsis', 'm:1-rework', 'm:1-task-detail', 'm:1-result-fault',
    'm:1-job-2-fault-more', 'outage-group-provider', 'm:1-group', 'm:1-run',
    'm:1-who', 'm:1-speaker', 'm:1', 'm:1:1', 'm:1:copy:18',
    'm:1-option-2', 'm:1-top', 'm:1-bottom', 'm:1-task', 'm:1-status',
  ]);
  assert.deepEqual([
    demoActorFoldId('kalon'), demoQuestionFoldId('techne'), demoAnsweredFoldId('history-techne-question', 'permission'),
    demoAnsweredFoldId('main-kalon', 'question'), demoDispatchFoldId(id), demoEditFoldId(id), demoReadFoldId(2),
    ...Object.values(demoSampleFoldIds),
  ], [
    'main-kalon', 'history-techne-question', 'permission-done-history-techne-question', 'question-done-main-kalon',
    'dispatch-m:1', 'techne-edit-m:1', 'aletheia-read-2', 'main-thinking', 'main-tool', 'main-aletheia-reads', 'main-memory',
  ]);
  assert.equal(demoDispatchFoldId(7), 'dispatch-7');
  assert.equal(demoEditFoldId(7), 'techne-edit-7');
});

test('fold lookup removes one matching suffix and retains the existing prefix checks', () => {
  for (const [id, expected] of [
    ['task-more', 'task'], ['task-image', 'task'], ['task-task-detail', 'task'],
    ['task-task-detail-more', 'task-task-detail'], ['task-image-more', 'task-image'], ['task-fault-more', 'task-fault'],
    ['task-fault', 'task-fault'], ['task-more-other', 'task-more-other'], ['-more', ''],
  ] as const) assert.equal(activityLookupId(id), expected);
  assert.equal(turnMessageId('turn-who-who'), 'turn-who');
  assert.equal(turnMessageId('turn-who-other'), 'turn-who-other');
  assert.equal(isFaultFold('task-fault'), true);
  assert.equal(isFaultFold('task-fault-more'), false);
  assert.equal(isJobFoldFor('task-job-1-fault-more', 'task'), true);
  assert.equal(isJobFoldFor('other-task-job-1', 'task'), false);
  assert.equal(isCopyTargetFor('task:copy:12', 'task'), true);
  assert.equal(isCopyTargetFor('task:copycat:12', 'task'), false);
  assert.equal(isFoldRow('task-body-1', 'task'), true);
  assert.equal(isFoldRow('other-task-body-1', 'task'), false);
});

test('unseen messages count the same row variants under the original key', () => {
  const key = 'task:1';
  assert.deepEqual([turnHeaderId(key), stageLineId(key), peerBodyId(key), expanderId(key), messageHeaderId(key)], [
    'task:1-who', 'task:1-stage', 'task:1-body', 'task:1-more', 'task:1:header',
  ]);
  for (const row of [turnHeaderId, stageLineId, peerBodyId, expanderId, messageHeaderId]) {
    assert.equal(unseenMessageId(row(key)), key);
  }
  assert.equal(unseenMessageId('task-who-more'), 'task-who');
  assert.equal(unseenMessageId('task-body-1'), 'task-body-1');
});

test('timeline code owns fold key syntax in fold-id.ts', () => {
  const src = resolve('src');
  const owner = join(src, 'tui', 'timeline', 'fold-id.ts');
  const rawKey = /['"`]-(?:more|fault(?:-more)?|image|task-detail|who|job-|synopsis|reply|goal|result|rework|heal|group|run|speaker|option-|stage|body)['"`]|\/-who\$\/|\/-\(more\||who\|stage\|body\|more|['"`](?::header|outage-group-|:copy:|history-(?:techne|kalon)-question|main-(?:techne|kalon|aletheia))['"`]/;
  const violations: string[] = [];
  for (const file of readdirSync(src, {recursive: true, withFileTypes: true})) {
    if (!file.isFile() || !/\.tsx?$/.test(file.name)) continue;
    const path = join(file.parentPath, file.name);
    if (path === owner) continue;
    const lines = readFileSync(path, 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      if (rawKey.test(line)) violations.push(relative(src, path) + ':' + (index + 1) + ' ' + line.trim());
    }
  }
  assert.deepEqual(violations, []);
});
