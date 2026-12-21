import test from 'node:test';
import assert from 'node:assert/strict';
import {QUOTE_MAX, splitPassages} from '../src/tui/panels/echoes-passages.js';

test('matches echoes-page constraints for sentence splitting and hard splitting', () => {
  const sentence = 'The lit rule glides between tabs in one hundred and eighty milliseconds. ';
  const parts = splitPassages(sentence.repeat(12) + '\n\nShort tail.');
  assert.ok(parts.length > 2 && parts.every(part => part.length <= QUOTE_MAX));
  assert.ok(parts.slice(0, -1).every(part => part.endsWith('milliseconds.')));
  assert.equal(parts.at(-1), 'Short tail.');
  assert.ok(splitPassages('x'.repeat(QUOTE_MAX * 2 + 5)).every(part => part.length <= QUOTE_MAX));
  assert.deepEqual(splitPassages('   \n\n\t  '), []);
});

test('preserves original indentation across short, line-split, and word-split passages', () => {
  assert.deepEqual(splitPassages('  indented line\n    deeper line'), ['  indented line\n    deeper line']);
  assert.deepEqual(
    splitPassages('  first indented line.\n    second indented line.', 26),
    ['  first indented line.', '    second indented line.'],
  );
  assert.deepEqual(
    splitPassages('    alpha beta gamma delta epsilon', 18),
    ['    alpha beta', 'gamma delta', 'epsilon'],
  );
});

test('does not split ASCII dots inside calls, paths, versions, or numbers', () => {
  const sentence = 'Call obj.method() on src/tui/panels/echoes-layout.ts at v1.2.3 (ratio 3.14).';
  const parts = splitPassages(sentence + ' Next sentence!', sentence.length + 1);
  assert.deepEqual(parts, [sentence, 'Next sentence!']);
  const longDotted = 'Use foo.bar.baz() and packages/core/index.ts with version 10.20.30 today';
  const wordParts = splitPassages(longDotted, 32);
  assert.ok(wordParts.every(part => part.length <= 32));
  assert.ok(wordParts.some(part => part.includes('foo.bar.baz()')));
  assert.ok(wordParts.some(part => part.includes('packages/core/index.ts')));
  assert.ok(wordParts.some(part => part.includes('10.20.30')));
});

test('keeps punctuation on ASCII quotes, ellipses, and CJK sentence endings', () => {
  assert.deepEqual(
    splitPassages('He said "Wait... really?!" And then left.', 28),
    ['He said "Wait... really?!"', 'And then left.'],
  );
  assert.deepEqual(
    splitPassages('第一句话在这里。第二句话也在！第三句呢？', 10),
    ['第一句话在这里。', '第二句话也在！', '第三句呢？'],
  );
});

test('falls back from sentences to lines to words to graphemes without losing marks', () => {
  const emoji = '👩‍💻';
  const endless = emoji.repeat(10);
  const parts = splitPassages(endless, 10);
  assert.equal(parts.join(''), endless);
  assert.ok(parts.every(part => part.length <= 10));
});

test('keeps real fenced code blocks intact when they fit, including language and blank lines', () => {
  const block = [
    '```ts',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
  ].join('\n');
  assert.deepEqual(splitPassages('Intro.\n\n' + block + '\n\nOutro.'), ['Intro.', block, 'Outro.']);
});

test('splits oversized fenced code blocks only on whole lines and keeps fence and language', () => {
  const longLine = 'const veryLongIdentifier = someFunction(argumentOne, argumentTwo);';
  const block = [
    '```ts',
    'const a = 1;',
    '',
    'const b = 2;',
    longLine,
    'const c = 3;',
    '```',
  ].join('\n');
  const parts = splitPassages(block, 36);
  assert.equal(parts.length, 3);
  for (const part of parts) {
    assert.ok(part.startsWith('```ts\n'), part);
    assert.ok(part.endsWith('\n```'), part);
  }
  assert.equal(parts[0], ['```ts', 'const a = 1;', '', 'const b = 2;', '```'].join('\n'));
  assert.equal(parts[1], ['```ts', longLine, '```'].join('\n'));
  assert.equal(parts[2], ['```ts', 'const c = 3;', '```'].join('\n'));
});

test('handles tilde fences, inline triple backticks, unclosed fences, and control sanitization', () => {
  const tilde = ['~~~~md', '```js', 'console.log(1);', '```', '~~~~'].join('\n');
  assert.deepEqual(splitPassages(tilde), [tilde]);

  const inline = 'Inline ```code``` stays prose.\n\nNext paragraph.';
  assert.deepEqual(splitPassages(inline), ['Inline ```code``` stays prose.', 'Next paragraph.']);

  const unclosed = ['```py', 'x = 1', 'y = 2', 'z = 3'].join('\n');
  const unclosedParts = splitPassages(unclosed, 16);
  assert.ok(unclosedParts.length >= 2);
  for (const part of unclosedParts) {
    assert.ok(part.startsWith('```py\n'));
    assert.ok(!part.endsWith('\n```'));
  }

  assert.deepEqual(splitPassages('\tline1\r\n\tline2\x00\rend'), ['  line1\n  line2\nend']);
});
