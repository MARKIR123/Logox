import assert from 'node:assert/strict';
import test from 'node:test';
import {receiptId} from '../src/runtime/system-events.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {actionAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {buildStageDocument, buildStageRows} from '../src/tui/timeline/stage.js';
import {clickTimeline} from '../src/tui/timeline/timeline-click.js';
import {viewport, type Anchor} from '../src/tui/timeline/viewport.js';
import {displayWidth} from '../src/tui/terminal/text.js';

function conversation() {
  const store = new RuntimeStore();
  const ids = {sessionId: 's', ownerId: 'logox', activityId: 'main'};
  store.activities.create({...ids, kind: 'director', status: 'running', title: 'Review', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Check the date rule.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, ids);
  const id = steps.tool({name: 'External', id: 'send', arguments: '{}'});
  steps.start(id);
  steps.finish(id, 'completed', 'External\nAccepted', undefined, undefined, undefined, {
    outbound: {service: 'Relay', to: 'Opus, Neon', message: 'UTC or local time?'},
    pluginReceipt: {source: 'relay', receipt: 'private'},
  });
  store.activities.update('s', 'main', {status: 'completed'});
  const target = {activityId: 'main', callId: 'send'};
  const reply = (key: string, sender: string, source = 'relay', replyTo: typeof target & {receiptId?: string} | null = {...target, receiptId: receiptId('private')}) =>
    store.system({id: key, sessionId: 's', ownerId: 'logox', presentation: 'timeline', title: 'Date boundary', time: Date.now(),
      text: 'Evidence ' + key, externalReport: {sender, source, key, ...replyTo && {replyTo}}});
  return {store, reply, id};
}

function jump(row: SceneRow, folds: Record<string, boolean> = {}): Anchor {
  const {startCol, endCol} = row.hover!;
  const action = actionAt(row, endCol - 1)!;
  assert.equal(action.kind, 'jump_message');
  assert.deepEqual(actionAt(row, startCol), action);
  assert.equal(actionAt(row, endCol), undefined);
  let destination!: Anchor;
  clickTimeline({setAnchor: (anchor: Anchor) => {destination = anchor;},
    setScene: (update: (scene: {folds: typeof folds}) => {folds: typeof folds}) => Object.assign(folds, update({folds}).folds),
  } as unknown as Parameters<typeof clickTimeline>[0],
    action, row, {} as Parameters<typeof clickTimeline>[3]);
  return destination;
}
const links = (rows: readonly SceneRow[]) => rows.filter(row => row.hits?.some(hit => hit.action.kind === 'jump_message'));

test('one reference per matching reply; the bodies remain at arrival even when the send is open', () => {
  const {store, reply, id} = conversation();
  reply('one', 'Opus');
  reply('another', 'Opus', 'unrelated');
  reply('two', 'Neon');
  reply('unknown', 'Opus', 'relay', null);
  reply('wrong-call', 'Opus', 'relay', {activityId: 'main', callId: 'other'});
  reply('wrong-round', 'Opus', 'relay', {activityId: 'other', callId: 'send'});
  reply('three', 'Opus');
  for (const width of [26, 38, 88]) for (const open of [false, true]) {
    const rows = buildStageRows(store.getSnapshot(), 's', 'logox', width, {[id]: open}, null);
    const refs = links(rows);
    assert.deepEqual(refs.map(row => jump(row).messageId), ['one', 'two', 'three']);
    assert.match(refs[0]!.text, /1\. Opus/);
    assert.match(refs[2]!.text, /3\. Opus/);
    assert.ok(refs.every(row => !row.text.includes('Evidence') && displayWidth(row.text) <= width));
    assert.ok(rows.indexOf(refs.at(-1)!) < rows.findIndex(row => row.messageId === 'one'));
    for (const ref of refs) {
      const anchor = jump(ref);
      assert.equal(viewport(rows, 1, anchor).rows[0]?.messageId, anchor.messageId);
    }
  }
});

test('jump reveals just the chosen reply, even twice and on a short shared-title screen', () => {
  const {store, reply} = conversation();
  reply('one', 'Orca · antigravity (Logox 设计顾问方案评估)');
  reply('two', 'Orca · claude (基建设计)');
  for (const width of [26, 38]) {
    const folds = {unrelated: true};
    const rows = () => buildStageRows(store.getSnapshot(), 's', 'logox', width, folds, null);
    const refs = links(rows());
    assert.match(refs[0]!.text, /antigravity/);
    assert.match(refs[1]!.text, /claude/);
    for (let i = 0; i < 2; i++) {
      const anchor = jump(links(rows())[1]!, folds);
      assert.equal(anchor.messageId, 'two');
      const text = viewport(rows(), 40, anchor).rows.map(row => row.text).join('\n');
      assert.match(text, /Evidence two/);
      assert.doesNotMatch(text, /Evidence one/);
      assert.equal(folds.unrelated, true);
    }
  }
});

test('reused call ids need the exact receipt; ambiguous and wrong matches stay unlinked', () => {
  const {store, reply, id} = conversation();
  const target = {activityId: 'main', callId: 'send'};
  reply('identified', 'Opus');
  reply('ambiguous', 'Opus', 'relay', target);
  reply('wrong', 'Opus', 'relay', {...target, receiptId: receiptId('different')});
  const snapshot = store.getSnapshot(), send = snapshot.messages.find(m => m.id === id)!;
  const other = {...send, id: 'other', step: {...send.step!, facts: {...send.step!.facts, pluginReceipt: {source: 'relay', receipt: 'second'}}}};
  const rows = buildStageRows({...snapshot, messages: [other, ...snapshot.messages]}, 's', 'logox', 50, {}, null);
  assert.deepEqual(links(rows).map(row => jump(row).messageId), ['identified']);
  assert.ok(rows.indexOf(links(rows)[0]!) > rows.findIndex(r => r.messageId === id));
});

test('late replies refresh an earlier settled request in a live long document and on replay', () => {
  const {store, reply, id} = conversation();
  for (let n = 0; n < 210; n++) {
    store.message('s', 'user', 'user', 'Question ' + n, {inputKind: 'human'});
    store.message('s', 'logox', 'assistant', 'Answer ' + n);
  }
  let doc = buildStageDocument(store.getSnapshot(), 's', 'logox', 38, {}, null, {});
  const read = () => links(doc.blockRows(doc.blockFor(id)!));
  assert.equal(read().length, 0);
  for (const key of ['first', 'next']) {
    reply(key, 'Opus');
    doc = buildStageDocument(store.getSnapshot(), 's', 'logox', 38, {}, null, {}, undefined, {}, doc);
    const anchor = jump(read().at(-1)!);
    assert.equal(anchor.messageId, key);
    assert.equal(viewport(doc, 1, anchor).rows[0]?.messageId, key);
  }
  const snapshot = store.getSnapshot();
  const replay = {...snapshot, messages: snapshot.messages.map(m => m.id === id ? {...m, id: 'restored'} : m)};
  const restored = buildStageRows(replay, 's', 'logox', 38, {}, null);
  assert.deepEqual(links(restored).map(row => jump(row).messageId), ['first', 'next']);
});
