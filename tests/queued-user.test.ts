import test from 'node:test';
import assert from 'node:assert/strict';
import {createBuilder, actionAt} from '../src/tui/timeline/scene.js';
import {pushPeerMessage} from '../src/tui/timeline/peer-message.js';
import {displayWidth} from '../src/tui/terminal/text.js';

function queued(body: string, width: number, tags: string[] = [], expanded = true) {
  const builder = createBuilder(width, 'q-more');
  pushPeerMessage(builder, {id: 'q', from: 'user', tags, summary: body.replace(/\n/g, ' '), body, fold: true, expanded,
    speaker: {name: '', glyph: '❯', color: '#ffa500'}});
  return builder.rows;
}

test('a complete queued line fits up to the final cell, even after resizing an open row', () => {
  const body = '完整  message', tags = ['→ Kalon'], line = tags[0] + ' · ' + body;
  const width = displayWidth(line) + 2;
  for (const expanded of [true, false]) {
    const rows = queued(body, width, tags, expanded), row = rows[0]!;
    assert.equal(rows.length, 1);
    assert.equal(row.text, line);
    assert.equal(row.hover, undefined);
    assert.equal(row.band, undefined);
    for (let x = 0; x < width; x++) assert.equal(actionAt(row, x), undefined);
  }
  const clipped = queued(body, width - 1, tags);
  assert.equal(clipped[0]!.action?.kind, 'toggle_fold');
  assert.ok(clipped.length > 1);
});

test('one visible queued line never repeats a typed image label or an attachment', () => {
  const body = '[Image #12] tail';
  for (const attachments of [undefined, [{start: 0, number: 12}]]) {
    const builder = createBuilder(60, null);
    pushPeerMessage(builder, {id: 'q', from: 'user', tags: [], summary: body, body, attachments, fold: true, expanded: true,
      speaker: {name: '', glyph: '❯', color: '#ffa500'}});
    assert.deepEqual(builder.rows.map(row => row.text), [body]);
    assert.equal(builder.rows[0]!.action, undefined);
  }
});

test('a wrapped or multiline prompt can still open to the full body', () => {
  for (const [body, width] of [['a long prompt ending in tail', 18], ['first\ntail', 60], ['[Image #12] tail', 16]] as const) {
    const rows = queued(body, width);
    assert.match(rows[0]!.text, /▾$/);
    assert.equal(actionAt(rows[0]!, rows[0]!.gutterCols)?.kind, 'toggle_fold');
    assert.match(rows.slice(1).map(row => row.text).join(''), /tail/);
  }
});
