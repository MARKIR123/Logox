import test from 'node:test';
import assert from 'node:assert/strict';
import {hintSegments} from '../src/tui/components/key-hints.js';

const keys = (text: string) => hintSegments(text).filter(seg => seg.key).map(seg => seg.text);

test('key hints mark the leading keys of each hint and never change the text', () => {
  const cases: [string, string[]][] = [
    ['↑↓ Move · Enter Open · / Search · Esc Close', ['↑↓', 'Enter', '/', 'Esc']],
    ['←↑↓→ Move · [ ] Category · Tab/Shift+Tab Tabs', ['←↑↓→', '[ ]', 'Tab/Shift+Tab']],
    ['←→ / Tab Switch · ↑↓ / PgUp PgDn Scroll · Esc Back', ['←→ / Tab', '↑↓ / PgUp PgDn', 'Esc']],
    ['y Discard · n Keep editing · Ctrl+S Save', ['y', 'n', 'Ctrl+S']],
    ['←→ actor · Space fold', ['←→', 'Space']],
  ];
  for (const [text, expected] of cases) {
    assert.equal(hintSegments(text).map(seg => seg.text).join(''), text);
    assert.deepEqual(keys(text), expected, text);
  }
});

test('prose, notices and bare keys stay plain', () => {
  for (const text of ['a skill was saved', 'Saving...', 'No settings match · Esc', 'Widen to 80 columns']) {
    assert.deepEqual(keys(text), [], text);
    assert.equal(hintSegments(text).map(seg => seg.text).join(''), text);
  }
});
