import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';

test('streamed assistant prose changes structure only when it first becomes visible', () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'techne', 'assistant', '');
  const before = store.structureRevision;
  const append = (text: string) => {store.appendMessage(id, text); store.flush();};
  append(' ');
  assert.equal(store.structureRevision, before);
  append('⏵');
  const visible = store.structureRevision;
  assert.ok(visible > before);
  append(' Continue');
  append('\nReady.');
  assert.equal(store.structureRevision, visible);
  assert.equal(store.getSnapshot().messages[0]?.text, ' ⏵ Continue\nReady.');
});
