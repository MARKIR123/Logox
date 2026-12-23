import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {emptyDraft, erase, imageLinkAt, imageTagAt, InputHistory, insert, layoutInput, move, moveToLineEdge} from '../src/tui/input/editor.js';
import {clipboardInsertion} from '../src/tui/terminal/clipboard.js';

const text = '[Image #12]', refs = [{number: 12, start: 0}];
const staged = insert(emptyDraft, text, refs);

test('typed, pasted and retyped tags never acquire the staged attachment', async () => {
  const pasted = await clipboardInsertion({kind: 'text', text}, '');
  for (const plain of [insert(emptyDraft, text), insert(emptyDraft, pasted.text, pasted.attachments),
    insert({...staged, anchor: 0}, text), insert({...staged, anchor: 8, cursor: 9}, '1')]) {
    assert.equal(plain.text, text);
    assert.equal(plain.attachments, undefined);
    assert.equal(imageTagAt(plain, 2), undefined);
    assert.equal(imageLinkAt(layoutInput(plain, 20), 0, 2), undefined);
    assert.equal(erase(plain, true).text.length, text.length - 1);
  }
  assert.deepEqual(erase(staged, true), emptyDraft);
});

test('a staged image moves in UTF-16, wraps in cells and survives identical-looking history', () => {
  const draft = insert(moveToLineEdge(staged, false, 20), '🙂中');
  assert.deepEqual(draft.attachments, [{number: 12, start: 3}]);
  assert.equal(imageTagAt(draft, 2), 12);
  const layout = layoutInput(draft, 6);
  assert.equal(imageLinkAt(layout, 0, 3), undefined);
  assert.equal(imageLinkAt(layout, 0, 4), undefined, 'the tag goes to the next row whole');
  assert.equal(imageLinkAt(layout, 1, 0), 12);
  assert.equal(imageLinkAt(layout, 1, 6), undefined);
  assert.equal(imageLinkAt(layout, 2, 3), 12);
  assert.equal(imageLinkAt(layout, 2, 4), undefined);
  assert.deepEqual(erase(move(draft, 0), true).attachments, [{number: 12, start: 2}]);
  const history = new InputHistory();
  history.record(text, refs); history.record(text);
  const plain = history.browse(draft, -1);
  assert.equal(plain.attachments, undefined);
  assert.deepEqual(history.browse(plain, -1), staged);
  history.browse(staged, 1);
  assert.deepEqual(history.browse(plain, 1), draft);
});

test('only actual files in a mixed drop produce attachment positions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'logox-attachment-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = join(root, 'a.png');
  await writeFile(file, 'test');
  const v = await clipboardInsertion({kind: 'files', paths: [text + '.txt', file, file]}, join(root, 'stage'));
  assert.equal(v.attachments?.length, 2);
  assert.equal(imageTagAt(insert(emptyDraft, v.text, v.attachments), 3), undefined);
  for (const a of v.attachments!) assert.ok(v.text.startsWith(`[Image #${a.number}]`, a.start));
});
