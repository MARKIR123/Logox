import test from 'node:test';
import assert from 'node:assert/strict';
import {displayWidth} from '../src/tui/terminal/text.js';
import {layoutMarkdown, wrapWords} from '../src/tui/timeline/markdown.js';

const lines = (source: string, width: number) => layoutMarkdown(source, width).map(line => line.text);

test('prose breaks between words and the lines joined are the whole text', () => {
  const source = 'Terminals that do not answer stay on **moonlight**, and `every other one` follows 系统的设置 without asking twice.';
  const plain = source.replace(/[*`]/g, '');
  for (let width = 12; width < 90; width++) {
    const rows = layoutMarkdown(source, width), text = rows.map(row => row.text);
    assert.equal(text.join(''), plain);
    for (const [index, line] of text.entries()) {
      assert.ok(displayWidth(line) <= width, `${width}: ${line}`);
      const next = text[index + 1];
      if (next) assert.ok(!/[A-Za-z]$/.test(line) || !/^[A-Za-z]/.test(next), `${width}: ${line} / ${next}`);
    }
    // Every cell still points at the source text it shows.
    for (const row of rows) {
      assert.equal(row.cells.reduce((cols, cell) => cols + cell.width, 0), displayWidth(row.text));
      assert.equal(row.start, row.cells[0]!.start); assert.equal(row.end, row.cells.at(-1)!.end);
    }
  }
});

test('only words that fit a line move; long ones, code and Chinese fill the line', () => {
  const url = 'https://example.com/' + 'a'.repeat(40);
  assert.deepEqual(lines('- ' + url, 30), ['• ' + url.slice(0, 28), url.slice(28, 58), url.slice(58)]);
  assert.deepEqual(lines('月光落在海面上很安静', 8), ['月光落在', '海面上很', '安静']);
  assert.deepEqual(lines('```\nconst answer = 42;\n```', 10).slice(1, -1), ['const answ', 'er = 42;']);
});

test('plain text wraps the same way: no line begins with the space that ended the last', () => {
  const source = 'Build a 2D animation page of a pelican riding a bicycle as inline SVG. Work with the team, 和团队一起完成。';
  for (let width = 10; width < 90; width++) {
    const rows = wrapWords(source, width);
    assert.equal(rows.join(''), source);
    for (const [index, line] of rows.entries()) assert.ok(displayWidth(line) <= width && (!index || !/^\s/.test(line)), `${width}: ${line}`);
  }
});
