import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createElement} from 'react';
import {renderToString} from 'ink';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {activeTheme, activeThemeFamily, applyTheme, palette, setActiveTheme} from '../src/config/theme-palette.js';
import {cast} from '../src/actors/ensemble.js';
import {Gallery} from '../src/tui/gallery/gallery.js';
import {pushOwnWords, pushReceived, pushSystemNews, pushUserWords} from '../src/tui/retro/rows.js';
import {retroSampleLines, retroSampleRows} from '../src/tui/retro/sample.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {presentedSegments, railCell} from '../src/tui/timeline/row-presentation.js';
import {actionAt, createBuilder, type RowBuilder, type SceneRow} from '../src/tui/timeline/scene.js';

const themes = fileURLToPath(new URL('../../src/config/themes/retro-modern/', import.meta.url));
const use = (name: string) => applyTheme(JSON.parse(readFileSync(themes + name + '.json', 'utf8')).colors);
const before = {name: activeTheme(), family: activeThemeFamily()};
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const draw = (push: (builder: RowBuilder) => void, width = 100, hovered: string | null = null) => {
  const builder = createBuilder(width, hovered); push(builder); return builder.rows;
};
const pieces = (row: SceneRow) => [...row.gutterCols > 0 ? [{...railCell(row), ...(row.band?.rail ? {bg: row.band.color} : {})}] : [], ...presentedSegments(row, 0, null)];
const shown = (rows: readonly SceneRow[]) => rows.map(row => pieces(row).map(piece => piece.text).join('').trimEnd());
const content = (row: SceneRow) => presentedSegments(row, 0, null).reduce((cols, piece) => cols + displayWidth(piece.text), 0);

const long = 'Let the theme follow my terminal, light or dark, and never replace a theme that was picked by hand. '.repeat(3).trim();
const user = (text: string) => (b: RowBuilder) => pushUserWords(b, {id: 'u', text, clock: '10:14'});
const own = (text: string) => (b: RowBuilder) => pushOwnWords(b, {id: 'o', owner: 'logox', text, clock: '10:14'});
const news = (text: string, label = 'Shell') => (b: RowBuilder) => pushSystemNews(b, {id: 's', label, text, clock: '10:12'});
const received = (title: string) => (b: RowBuilder) => pushReceived(b, {id: 'r', from: 'techne', title, clock: '10:18', target: 'report', openFold: 'job'});

test('the person speaks on a band with the mark on the rail and the clock at the right', () => {
  const rows = draw(user('First line.\nSecond line.')), text = shown(rows);
  assert.equal(rows.length, 2);
  assert.match(text[0]!, /^❯ First line\.\s+10:14$/); assert.equal(text[1], '  Second line.');
  assert.equal(rows[0]!.turnStart, true); assert.equal(rows[1]!.turnStart, undefined);
  assert.ok(rows.every(row => row.band?.rail && row.band.open));
});

test('the owner speaks without background, symbol on the rail, Markdown beside it', () => {
  const rows = draw(own('I split this in **three**.\n\n- one')), text = shown(rows);
  assert.match(text[0]!, /^◈ I split this in three\.\s+10:14$/); assert.match(text.at(-1)!, /^ {2}.*one$/);
  assert.ok(rows.every(row => !row.band && !row.bg && presentedSegments(row, 0, null).every(piece => !piece.bg)));
});

test('long words wrap and stay out from under the clock', () => {
  for (const push of [user(long), own(long)]) {
    const rows = draw(push, 70), text = shown(rows);
    assert.ok(rows.length > 2); assert.ok(text[0]!.endsWith('10:14'));
    // Two rail columns, then the 66 usable columns less the seven of the clock.
    for (const [index, line] of text.entries()) assert.ok(displayWidth(index ? line : line.slice(0, -5).trimEnd()) <= 2 + 66 - 7, line);
  }
});

test('the clock goes when the row is narrow', () => {
  for (const push of [user('Hi.'), own('Hi.'), news('done'), received('Done')]) {
    assert.ok(!shown(draw(push, 59)).join('').includes(':1')); assert.ok(shown(draw(push, 60))[0]!.includes(':1'));
  }
});

test('system news is one quiet clipped row with a name column', () => {
  const rows = draw(news('npm run build finished'));
  assert.equal(rows.length, 1); assert.match(shown(rows)[0]!, /^ {2}◌ Shell {5}npm run build finished\s+10:12$/);
  assert.ok(!rows[0]!.band);
  assert.match(shown(draw(news('x', 'Background shell')))[0]!, /◌ Background shell x/);
  const clipped = draw(news(long), 70); assert.equal(clipped.length, 1); assert.match(shown(clipped)[0]!, /…\s+10:12$/);
});

test('a received report is one row that jumps to its source', () => {
  const rows = draw(received('Detect light or dark'));
  assert.equal(rows.length, 1); assert.match(shown(rows)[0]!, /^ {2}Received {2}\S+ Techne {2}Detect light or dark\s+10:18$/);
  const action = {kind: 'jump_message', value: 'report', openFold: 'job'};
  for (const col of [0, 20, 99]) assert.deepEqual(actionAt(rows[0], col), action);
  assert.equal(rows[0]!.hover?.foldId, 'r');
  const title = (hovered: string | null) => presentedSegments(draw(received('Detect'), 100, hovered)[0]!, 0, null, Boolean(hovered)).find(piece => piece.text.includes('Detect'))!.color;
  assert.equal(title('r'), palette.fg); assert.notEqual(title(null), palette.fg);
  assert.equal(draw(received(long), 40).length, 1);
});

test('rows keep their width at any width, without rails', () => {
  const cjk = '界面主题跟随终端的明暗变化，手动选择的主题始终优先。'.repeat(4);
  for (const width of [12, 24, 40, 57, 80, 120, 183]) {
    const sample = retroSampleRows(width);
    const rows = [...sample, ...[user, own, news, received].flatMap(make => [...draw(make(long), width), ...draw(make(cjk), width)])];
    const room = createBuilder(width, null).contentWidth;
    for (const row of rows) {
      if (row.band) assert.equal(content(row), room, `${width} ${row.messageId}`);
      else assert.ok(content(row) <= room, `${width} ${row.messageId}`);
    }
    assert.ok(shown(rows).every(line => !line.includes('│') && displayWidth(line) <= width), `${width}`);
    assert.ok(retroSampleLines(width).every(line => line.reduce((cols, piece) => cols + displayWidth(piece.text), 0) === width), `${width}`);
  }
});

test('all words read in both themes', () => {
  for (const theme of ['moonlight', 'morning']) {
    use(theme);
    const rows = [...retroSampleRows(100), ...draw(user('`code` and **bold**\n\nmore')), ...draw(own('`code`, **bold**, [link](https://example.com)\n\n> quoted\n\n- point')),
      ...draw(received('Detect'), 100, 'r'), ...['kalon', 'aletheia', 'Orca'].flatMap(from => draw(b => pushReceived(b, {id: 'r', from, title: 'Done', clock: '10:18', target: 't'})))];
    for (const piece of rows.flatMap(pieces)) {
      if (!piece.text.trim()) continue;
      const ratio = contrastRatio(piece.color ?? palette.fg, piece.bg ?? palette.bg);
      assert.ok(ratio >= 4.5, [theme, piece.text, ratio.toFixed(2)].join(' '));
    }
  }
});

test('the Gallery timeline shows the sample of the active family', () => {
  const frame = () => renderToString(createElement(Gallery, {width: 120, height: 40, roles: cast, motion: false, address: 'timeline',
    onCopy: () => true, onClose: () => {}, onCompare: () => {}}), {columns: 120});
  setActiveTheme('moonlight', 'retro-modern'); use('moonlight');
  assert.match(frame(), /follow my terminal, light or dark/);
  setActiveTheme(undefined, 'classic'); applyTheme();
  assert.doesNotMatch(frame(), /follow my terminal/);
});

test('the rail column is empty on every row of a conversation, the gaps between items included', () => {
  for (const row of retroSampleRows(100)) assert.ok(!railCell(row).text.includes('│'), row.messageId + ' ' + row.text);
});
