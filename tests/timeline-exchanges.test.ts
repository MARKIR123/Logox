import test from 'node:test';
import assert from 'node:assert/strict';
import {actorAttempts} from '../src/runtime/activity-status.js';
import type {Activity, Message} from '../src/runtime/contracts.js';
import {formatEventHeader, formatPeerEnvelope, formatQuestionEnvelope, formatReportEnvelope} from '../src/runtime/envelope.js';
import {projectExchanges} from '../src/tui/timeline/exchanges.js';

const work = (activityId: string, ownerId: string, more: Partial<Activity> = {}) => ({activityId, ownerId, sessionId: 's', kind: 'actor', status: 'running', title: activityId, stage: '', ...more}) as Activity;
const run = {...work('run', 'logox'), kind: 'director'} as unknown as Activity;
let count = 0;
const row = (id: string, ownerId: string, role: Message['role'], text: string, more: Partial<Message> = {}) => ({id, ownerId, role, text, sessionId: 's', time: ++count, ...more}) as Message;
const send = (id: string, from: string, activityId: string, to: string, type: string, message: string, state = 'completed') =>
  row(id, from, 'notice', '', {kind: 'tool', activityId, step: {state, call: {name: 'SendMessage', id, arguments: JSON.stringify({to, type, message})}} as unknown as NonNullable<Message['step']>});
const got = (id: string, to: string, from: string, activityId: string, text: string, kind: 'message' | 'reply' = 'message', ask = false) =>
  row(id, to, 'user', formatPeerEnvelope({kind, from}, ask ? formatQuestionEnvelope(from, text) : text), {activityId, source: from, inputKind: 'collaboration'});
const project = (messages: Message[], activities: Activity[]) => projectExchanges(messages, activities, actorAttempts(activities), 'logox');
const brief = (blocks: ReturnType<typeof project>['blocks'], id: string) => (blocks.get(id) ?? []).map(item => [item.id, item.from, item.kind].join(' '));

test('a companion with two dispatches: each message goes to the one it was sent from', () => {
  const {blocks, arrivals} = project([send('m1', 'techne', 'b', 'logox', 'inform', 'Half way.'), got('c1', 'logox', 'techne', 'run', 'Half way.'),
    send('m2', 'techne', 'a', 'logox', 'inform', 'Other half.')], [run, work('a', 'techne'), work('b', 'techne')]);
  assert.deepEqual(brief(blocks, 'b'), ['c1 techne inform']); assert.deepEqual(brief(blocks, 'a'), ['m2 techne inform']);
  assert.deepEqual(arrivals.get('c1'), {anchor: 'b', exchangeId: 'c1', from: 'techne'}); assert.equal(arrivals.size, 1);
});

test('what Logox sends joins the block only once a dispatch received it', () => {
  const activities = [run, work('a', 'techne'), work('b', 'techne')], out = send('m1', 'logox', 'run', 'techne', 'inform', 'By hand wins.');
  const before = project([out], activities); assert.equal(before.blocks.size, 0); assert.equal(before.sent.size, 0);
  const after = project([out, got('c1', 'techne', 'logox', 'b', 'By hand wins.')], activities);
  assert.deepEqual(brief(after.blocks, 'b'), ['m1 logox inform']); assert.ok(after.sent.has('m1')); assert.equal(after.arrivals.size, 0);
});

test('one reply closes every open question of that person, and only theirs', () => {
  const activities = [run, work('a', 'techne'), work('b', 'techne'), work('k', 'kalon')];
  const {blocks} = project([send('q1', 'techne', 'a', 'logox', 'ask', 'One?'), send('q2', 'techne', 'b', 'logox', 'ask', 'Two?'), send('q3', 'kalon', 'k', 'logox', 'ask', 'Three?'),
    send('r', 'logox', 'run', 'techne', 'reply', 'Yes.'), got('c', 'techne', 'logox', 'b', 'Yes.', 'reply')], activities);
  assert.equal(blocks.get('a')![0]!.open, false); assert.equal(blocks.get('b')![0]!.open, false); assert.equal(blocks.get('k')![0]!.open, true);
  assert.deepEqual(brief(blocks, 'b'), ['q2 techne ask', 'r logox reply']); assert.deepEqual(brief(blocks, 'a'), ['q1 techne ask']);
});

test('a report and the brief of a retried dispatch stay in the first block', () => {
  const activities = [run, work('a', 'techne', {status: 'failed'}), work('a2', 'techne', {resumeTaskId: 'a'})];
  const {blocks, arrivals} = project([row('b1', 'techne', 'user', 'Find out.', {activityId: 'a', source: 'logox', inputKind: 'director'}),
    row('rep', 'logox', 'user', formatReportEnvelope({from: 'techne', title: 'Detect', body: 'SSH never answers.'}), {activityId: 'run', source: 'techne', inputKind: 'collaboration', reportOf: 'a'}),
    row('b2', 'techne', 'user', 'Give up after a second.', {activityId: 'a2', source: 'logox', inputKind: 'director'})], activities);
  assert.deepEqual(brief(blocks, 'a'), ['rep techne report', 'b2 logox rework']); assert.equal(blocks.get('a')![0]!.text, 'SSH never answers.');
  assert.equal(blocks.has('a2'), false); assert.equal(arrivals.get('rep')?.anchor, 'a');
});

test('messages that came together in one wake each find their own dispatch', () => {
  const wake = [['e1', 'a', 'Same words.'], ['e2', 'b', 'Same words.']].map(([id, activity, text]) =>
    formatEventHeader({id: id!, kind: 'collaboration', source: 'techne', sourceActivityId: activity, rootActivityId: 'run'}) + '\n' + formatPeerEnvelope({kind: 'message', from: 'techne'}, text!)).join('\n\n');
  const {arrivals} = project([send('m2', 'techne', 'b', 'logox', 'inform', 'Same words.'), send('m1', 'techne', 'a', 'logox', 'inform', 'Same words.'),
    row('w', 'logox', 'user', wake, {activityId: 'run', source: 'techne', inputKind: 'collaboration'})], [run, work('a', 'techne'), work('b', 'techne')]);
  assert.deepEqual([...arrivals].map(([id, item]) => id + ' ' + item.anchor).sort(), ['w:0 a', 'w:1 b']);
});

test('what cannot be proven is left alone', () => {
  const {blocks, arrivals, sent} = project([send('f', 'techne', 'a', 'logox', 'inform', 'Failed.', 'failed'), send('all', 'techne', 'a', 'all', 'inform', 'Everyone.'),
    send('peer', 'techne', 'a', 'kalon', 'ask', 'Between us.'), send('lost', 'techne', 'gone', 'logox', 'inform', 'No such work.'), got('x', 'logox', 'techne', 'run', 'No record of sending.'),
    row('rep', 'logox', 'user', formatReportEnvelope({from: 'techne', title: 'Old', body: 'Done.'}), {reportOf: 'elsewhere', source: 'techne', inputKind: 'collaboration'})], [run, work('a', 'techne')]);
  assert.equal(blocks.size + arrivals.size + sent.size, 0);
});

test('a withdrawn question is no longer open', () => {
  const {blocks} = project([send('q', 'techne', 'a', 'logox', 'ask', 'One?'), send('w', 'techne', 'a', 'logox', 'withdraw', 'Never mind.')], [run, work('a', 'techne')]);
  assert.deepEqual(blocks.get('a')!.map(item => item.open), [false]);
});

test('a question and a notice with the same words are told apart', () => {
  const activities = [run, work('a', 'techne'), work('b', 'techne')];
  const {blocks} = project([send('q', 'logox', 'run', 'techne', 'ask', 'Is it dark?'), send('n', 'logox', 'run', 'techne', 'inform', 'Is it dark?'),
    got('c1', 'techne', 'logox', 'a', 'Is it dark?'), got('c2', 'techne', 'logox', 'b', 'Is it dark?', 'message', true)], activities);
  assert.deepEqual(brief(blocks, 'a'), ['n logox inform']); assert.deepEqual(brief(blocks, 'b'), ['q logox ask']);
});

test('equal messages with a copy missing are not guessed: they stay on their own', () => {
  const activities = [run, work('a', 'techne'), work('b', 'techne')], twice = [send('n1', 'logox', 'run', 'techne', 'inform', 'Go on.'), send('n2', 'logox', 'run', 'techne', 'inform', 'Go on.')];
  assert.equal(project([...twice, got('c', 'logox', 'techne', 'b', 'Go on.')], activities).sent.size, 0);
  assert.deepEqual([...project([...twice, got('c1', 'techne', 'logox', 'a', 'Go on.'), got('c2', 'techne', 'logox', 'b', 'Go on.')], activities).sent], ['n1', 'n2']);
  // From two dispatches with one arrival: both are in their own block, but which one arrived is unknown, so the arrival keeps its own row.
  const both = project([send('m1', 'techne', 'a', 'logox', 'inform', 'Done.'), send('m2', 'techne', 'b', 'logox', 'inform', 'Done.'), got('c', 'logox', 'techne', 'run', 'Done.')], activities);
  assert.equal(both.blocks.size, 2); assert.equal(both.arrivals.size, 0);
});

test('crosses ignores unrelated traffic after an unpaired send and catches real boundary crossings', () => {
  const activities = [run, work('a', 'techne'), work('b', 'techne'), work('k', 'kalon')];
  const withUnpairedSend = project([send('old', 'logox', 'run', 'techne', 'inform', 'Old unpaired.')], activities);
  assert.equal(withUnpairedSend.crosses(send('new', 'logox', 'run', 'techne', 'inform', 'Unrelated new.')), false);
  assert.equal(withUnpairedSend.crosses(got('unrelatedCopy', 'techne', 'logox', 'a', 'Different text.')), false);
  assert.equal(withUnpairedSend.crosses(got('matchingCopy', 'techne', 'logox', 'a', 'Old unpaired.')), true);

  const withWaitingCopy = project([got('early', 'logox', 'techne', 'run', 'Arrived early.')], activities);
  assert.equal(withWaitingCopy.crosses(send('otherSend', 'techne', 'a', 'logox', 'inform', 'Other text.')), false);
  assert.equal(withWaitingCopy.crosses(send('matchSend', 'techne', 'a', 'logox', 'inform', 'Arrived early.')), true);
  assert.equal(withWaitingCopy.crosses(send('failedMatch', 'techne', 'a', 'logox', 'inform', 'Arrived early.', 'failed')), false);

  const withOpenAsk = project([send('q', 'techne', 'a', 'logox', 'ask', 'Need a call?')], activities);
  assert.equal(withOpenAsk.crosses(send('info', 'logox', 'run', 'techne', 'inform', 'FYI.')), false);
  assert.equal(withOpenAsk.crosses(send('wrongPeer', 'logox', 'run', 'kalon', 'reply', 'Yes.')), false);
  assert.equal(withOpenAsk.crosses(send('reply', 'logox', 'run', 'techne', 'reply', 'Yes.')), true);
  assert.equal(withOpenAsk.crosses(send('withdraw', 'techne', 'a', 'logox', 'withdraw', 'Never mind.')), true);
  assert.equal(withOpenAsk.crosses(send('failedReply', 'logox', 'run', 'techne', 'reply', 'Yes.', 'failed')), false);

  const withSenderWake = project([send('ws', 'techne', 'a', 'logox', 'inform', 'Half way.')], activities);
  const titledWake = (activity: string, body: string) => row('w', 'logox', 'user',
    formatEventHeader({id: 'e1', kind: 'collaboration', source: 'techne', sourceActivityId: activity, rootActivityId: 'run'}) + '\n' +
    formatPeerEnvelope({kind: 'message', from: 'techne'}, body), {activityId: 'run', source: 'techne', inputKind: 'collaboration'});
  assert.equal(withSenderWake.crosses(titledWake('b', 'Title\nOther words.')), false);
  assert.equal(withSenderWake.crosses(titledWake('a', 'Title\nHalf way.')), true);

  assert.equal(withSenderWake.crosses(row('rep', 'logox', 'user', formatReportEnvelope({from: 'techne', title: 'Done', body: 'Report.'}), {reportOf: 'a', source: 'techne', inputKind: 'collaboration'})), true);
  assert.equal(withSenderWake.crosses(row('dirRep', 'logox', 'user', formatReportEnvelope({from: 'logox', title: 'Done', body: 'Report.'}), {reportOf: 'run', source: 'logox', inputKind: 'collaboration'})), false);
});
