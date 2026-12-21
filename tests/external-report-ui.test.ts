import assert from 'node:assert/strict';
import test from 'node:test';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {expanderId} from '../src/tui/timeline/fold-id.js';
import {displayWidth} from '../src/tui/terminal/text.js';

test('only a structured external report interrupts the speaker with a foldable Markdown message', () => {
  const store = new RuntimeStore();
  store.message('s', 'logox', 'assistant', 'Before');
  const event = {sessionId: 's', ownerId: 'logox', time: Date.now(), presentation: 'timeline' as const, title: 'Review',
    text: '## Findings\n\n' + 'Evidence\n\n'.repeat(18) + '**Verified**'};
  store.system({...event, id: 'r', externalReport: {source: 'orca', sender: 'Orca UI', key: 'private-id'}});
  store.system({...event, id: 'n', text: 'Orca UI · Review'});
  store.message('s', 'logox', 'assistant', 'After');
  const fold = expanderId('r');
  for (const width of [80, 26]) {
    const render = (expanded: boolean) => buildStageRows(store.getSnapshot(), 's', 'logox', width, {[fold]: expanded}, null);
    const closed = render(false), open = render(true);
    assert.match(closed.find(r => r.messageId === 'r')!.text, /Orca UI · Review/);
    assert.ok(!closed.some(r => r.text.includes('Verified')));
    assert.equal(open.find(r => r.messageId === 'r')!.foldHead, fold);
    assert.equal(open.filter(r => r.text.trim() === 'Logox').length, 2);
    assert.deepEqual(open.filter(r => r.text.includes('Verified')).map(r => r.text.trim()), ['Verified']);
    assert.ok(open.some(r => r.messageId === 'n' && r.text.includes('◌')));
    assert.ok(open.every(r => displayWidth(r.text) <= width && !r.text.includes('private-id')));
  }
});

test('a narrow report keeps its fold and recovers clipped metadata on open', () => {
  const store = new RuntimeStore(), fold = expanderId('long');
  store.system({id: 'long', sessionId: 's', ownerId: 'logox', time: 1, presentation: 'timeline',
    title: 'Summary of changes', text: 'All done.', externalReport: {source: 'orca', sender: 'Orca layout-review', key: 'k'}});
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 26, {[fold]: true}, fold);
  assert.match(rows.find(r => r.foldHead === fold)!.text, /Orca.* · Sum.*▾/);
  assert.match(rows.map(r => r.text.trim()).join(' '), /Orca layout-review · Summary of changes All done\./);
});
