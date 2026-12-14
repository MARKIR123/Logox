import test from 'node:test';
import assert from 'node:assert/strict';
import stringWidth from 'string-width';
import {clipEllipsis, clipLine, displayWidth, segmenter, wrapCells} from '../src/tui/terminal/text.js';

const graphemes = (text: string) => [...segmenter.segment(text)].map(part => part.segment);

test('segmenter keeps emoji sequences and combining marks whole', () => {
  assert.deepEqual(graphemes('a👨‍👩‍👧b'), ['a', '👨‍👩‍👧', 'b']);
  assert.deepEqual(graphemes('éx'), ['é', 'x']);
});

test('displayWidth counts CJK and emoji as two cells', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('你好'), 4);
  assert.equal(displayWidth('👍'), 2);
  assert.equal(displayWidth(''), 0);
});

test('independent terminal cells and mixed complex text match string-width', () => {
  for (const [start, end] of [[0x2500, 0x257f], [0x3000, 0x3002], [0x4e00, 0x9fff], [0xff01, 0xff60]] as const) {
    for (let code = start; code <= end; code++) {
      const text = String.fromCharCode(code);
      assert.equal(displayWidth(text), stringWidth(text), text);
    }
  }
  for (const tail of ['a', '\u0301', '✈️', '👨‍👩‍👧', '0️⃣', '가', '\x1b[1mHi\x1b[0m', '\t', '\ud800']) {
    const text = '框─┬中文，。｜'.repeat(10) + tail;
    assert.equal(displayWidth(text), stringWidth(text), tail);
  }
});

test('clipLine never splits a wide character and strips control characters', () => {
  assert.equal(clipLine('你好吗', 5), '你好');
  assert.equal(clipLine('a你好', 2), 'a');
  assert.equal(clipLine('ab\u0007c', 10), 'abc');
  assert.equal(clipLine('abc', 0), '');
});

test('clipEllipsis ends a cut with an ellipsis within the width', () => {
  assert.equal(clipEllipsis('hello world', 20), 'hello world');
  assert.equal(clipEllipsis('hello world', 8), 'hello w…');
  assert.equal(clipEllipsis('你好世界', 5), '你好…');
  assert.equal(clipEllipsis('你好世界', 4), '你…');
  assert.equal(clipEllipsis('👍👍👍', 4), '👍…');
  assert.equal(clipEllipsis('abc', 1), '…');
  assert.equal(clipEllipsis('abc', 0), '');
});

test('clipEllipsis collapses whitespace and trims the cut by default; both can be switched off', () => {
  assert.equal(clipEllipsis('  a   b\n c  ', 20), 'a b c');
  assert.equal(clipEllipsis('ab cd ef', 4), 'ab…');
  assert.equal(clipEllipsis('ab cd ef', 4, {trimEnd: false}), 'ab …');
  assert.equal(clipEllipsis('a  b  cdef', 8, {collapse: false}), 'a  b  c…');
  assert.equal(clipEllipsis('a  b  cdef', 20, {collapse: false}), 'a  b  cdef');
});

test('wrapCells wraps by display cells and breaks long words hard', () => {
  assert.deepEqual(wrapCells('ab cd ef', 5), ['ab cd', ' ef']);
  assert.deepEqual(wrapCells('abcdefgh', 3), ['abc', 'def', 'gh']);
  assert.deepEqual(wrapCells('你好世界', 4), ['你好', '世界']);
  assert.deepEqual(wrapCells('a\u0007b', 5), ['ab']);
  assert.deepEqual(wrapCells('abc', 0), ['a', 'b', 'c']);
});

test('wrapCells trim drops edge spaces only when asked', () => {
  assert.deepEqual(wrapCells('ab  cd', 3), ['ab ', ' cd']);
  assert.deepEqual(wrapCells('ab  cd', 3, {trim: true}), ['ab', 'cd']);
});
