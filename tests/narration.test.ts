import test from 'node:test';
import assert from 'node:assert/strict';
import {oneLine} from '../src/runtime/narration.js';

test('one-line reports retain leading symbols and fold all whitespace', () => {
  assert.equal(oneLine('  ⏵ Check\r\n\tsecond line  '), '⏵ Check second line');
  assert.equal(oneLine('  \n '), '');
});

test('the event limit and shorter explicit limits count the ellipsis', () => {
  assert.equal(oneLine('x'.repeat(241)), 'x'.repeat(239) + '…');
  assert.equal(oneLine('ab cd', 5), 'ab cd');
  assert.equal(oneLine('ab cd', 4), 'ab…');
});
