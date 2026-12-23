import assert from 'node:assert/strict';
import test from 'node:test';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {stepSchema} from '../src/runtime/contracts.js';
import {actionAt} from '../src/tui/timeline/scene.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {groupTimeline} from '../src/tui/timeline/tool-groups.js';
import {rowText} from './tool-fixture.js';

const question = ['应该按 UTC 还是当地时间分组？', ...Array.from({length: 14}, (_, i) => `Example ${i}`), 'Last detail.'].join('\n');
function fixture(message = question, failed = false) {
  const store = new RuntimeStore();
  const ids = {sessionId: 's', ownerId: 'logox', activityId: 'main'};
  store.activities.create({...ids, kind: 'director', status: 'running', title: 'Review', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Check the date rule.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, ids);
  const outbound = {service: 'Relay', to: 'Opus, Neon', summary: 'Check the date boundary', message};
  function call(key: string, send = false) {
    const id = steps.tool({name: 'UninstalledTool', id: key, arguments: JSON.stringify(outbound)});
    steps.start(id);
    if (send) steps.finish(id, failed ? 'failed' : 'completed', 'UninstalledTool\n' + (failed ? 'Offline' : 'Accepted by Relay: Opus · #43'),
      failed ? 'error' : undefined, undefined, undefined, {outbound, pluginReceipt: {source: 'Relay', receipt: 'Private result'}});
    else steps.finish(id, 'completed', 'UninstalledTool\nPrivate lookup');
    return id;
  }
  call('a'); call('b'); const id = call('c', true); call('d'); call('e');
  const live = store.getSnapshot();
  const snapshot = {...live, messages: live.messages.map(m => m.step ? {...m, step: stepSchema.parse(JSON.parse(JSON.stringify(m.step)))} : m)};
  const rows = (width: number, open = false) => buildStageRows(snapshot, 's', 'logox', width, {[id]: open}, null);
  return {snapshot, id, rows};
}

test('only recorded outgoing requests escape a tool group, even without a plugin', () => {
  const {snapshot, id, rows} = fixture();
  const calls = snapshot.messages.filter(m => m.kind === 'tool');
  assert.deepEqual(groupTimeline(calls).map(item => item.type === 'message' ? item.message.id : item.type), ['group', id, 'group']);
  assert.equal(calls[2]!.step?.facts?.outbound?.message, question);
  for (const width of [38, 88]) {
    const closed = rows(width), text = closed.map(rowText).join('\n');
    assert.match(text, /Relay → Opus, Neon/);
    assert.doesNotMatch(text, /Private|answered|delivered|awaiting|Last detail|#43/);
    const preview = closed.find(row => rowText(row).includes('应该按 UTC'))!;
    assert.ok(preview);
    const hit = actionAt(preview, preview.gutterCols + 3);
    assert.equal(hit?.kind, 'toggle_fold');
    assert.equal(hit?.foldId, id);
    const expanded = rows(width, !hit?.expanded).map(rowText).join('\n');
    assert.equal(expanded.split('应该按 UTC').length, 2);
    assert.match(expanded, /Last detail/);
    assert.match(expanded, /Accepted by Relay: Opus · #43/);
    assert.doesNotMatch(expanded, /Private result|more lines/);
  }
});

test('a short failed request with nothing else to inspect has no empty fold', () => {
  const {rows} = fixture('Why UTC?', true);
  const header = rows(88).find(row => rowText(row).includes('Relay →'))!;
  assert.equal(actionAt(header, header.gutterCols + 2), undefined);
  assert.match(rows(88).map(rowText).join('\n'), /Why UTC/);
});

test('failure stays beside the actual question both folded and open', () => {
  const {rows} = fixture(question, true);
  for (const open of [false, true]) {
    const text = rows(38, open).map(rowText).join('\n');
    assert.match(text, /Relay → Opus, Neon/);
    assert.match(text, /应该按 UTC/);
    assert.match(text, /Error · Offline/);
    assert.doesNotMatch(text, /answered|delivered|awaiting/);
  }
});
