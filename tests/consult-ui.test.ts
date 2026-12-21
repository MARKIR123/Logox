import assert from 'node:assert/strict';
import test from 'node:test';
import {stepSchema, type Message} from '../src/runtime/contracts.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {pairSendMessages, sendBoundary} from '../src/tools/coordination/SendMessageTool/pairing.js';
import {expanderId, replyFoldId} from '../src/tui/timeline/fold-id.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {rowText} from './tool-fixture.js';

const answer = ['Use blue.', ...Array.from({length: 15}, (_, i) => `Note ${i}`), 'Last detail.'].join('\n');
function fixture(failed = false) {
  const store = new RuntimeStore();
  const ids = {sessionId: 's', ownerId: 'logox', activityId: 'main'};
  store.activities.create({...ids, kind: 'director', status: 'running', title: 'Review', stage: 'x', detail: ''});
  store.message('s', 'logox', 'user', 'Check the artwork', {activityId: 'main'});
  const steps = new Steps(store, ids);
  const id = steps.tool({name: 'SendMessage', id: 'a', arguments: JSON.stringify({type: 'ask', to: 'kalon', message: 'Which colour?'})});
  steps.start(id);
  if (failed) steps.finish(id, 'failed', 'SendMessage\nConsultation unavailable', 'error');
  else steps.finish(id, 'completed', 'SendMessage\nPrivate receipt', undefined, undefined, undefined, {consultation: {answer, model: 'local/test'}});
  const snapshot = store.getSnapshot();
  const ask = snapshot.messages.find(m => m.id === id)!;
  const view = (item: Message, open = false) => buildStageRows({...snapshot, messages: snapshot.messages.map(m => m.id === id ? item : m)},
    's', 'logox', 60, {[expanderId(replyFoldId(id))]: open}, null).map(rowText).join('\n');
  return {ask, view};
}

test('a consultation renders once under the ask, with the same reply fold after step serialization', () => {
  const {ask, view} = fixture();
  const saved = {...ask, step: stepSchema.parse(JSON.parse(JSON.stringify(ask.step)))};
  for (const item of [ask, saved]) {
    const folded = view(item);
    assert.match(folded, /Ask → ✧ Kalon · answered/);
    assert.match(folded, /Which colour\?\s+⎿ ✧ Kalon · reply/);
    assert.doesNotMatch(folded, /awaiting reply|no reply|Private receipt|Last detail/);
    assert.match(folded, /more lines/);
    const expanded = view(item, true);
    assert.equal(expanded.split('Use blue.').length, 2);
    assert.match(expanded, /Last detail/);
  }
});

test('an immediate answer neither waits for a delivery nor claims a later reply with identical text', () => {
  const {ask} = fixture();
  const copy: Message = {id: 'incoming', sessionId: 's', ownerId: 'logox', role: 'user', inputKind: 'collaboration', text: '[Reply from kalon]\n' + answer};
  const reply: Message = {...ask, ownerId: 'kalon', id: 'reply', step: {title: 'SendMessage', elapsedMs: 1, state: 'completed',
    call: {name: 'SendMessage', id: 'b', arguments: JSON.stringify({type: 'reply', to: 'logox', message: answer})}}};
  const boundary = sendBoundary([ask]);
  assert.equal(boundary.recipients.size, 0);
  assert.equal(boundary.crosses(copy), false);
  assert.equal(boundary.crosses(reply), false);
  const later = {...ask, id: 'later', step: {...ask.step!, facts: undefined}};
  const pairs = pairSendMessages([ask, later, reply, copy]);
  assert.deepEqual(pairs.get(ask.id)?.reply, {from: 'kalon', text: answer});
  assert.equal(pairs.get(later.id)?.reply?.incomingId, copy.id);
});

test('a failed consultation shows the failure, not a pending question', () => {
  const {ask, view} = fixture(true);
  assert.match(view(ask), /Consultation unavailable/);
  assert.doesNotMatch(view(ask), /awaiting reply|answered|· reply/);
});
