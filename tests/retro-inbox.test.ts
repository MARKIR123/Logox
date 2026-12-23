import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {ownerColor, type ActorStyles} from '../src/tui/appearance/actor-style.js';
import {inboxModel, type PendingControl, type PendingEntry} from '../src/tui/input/inbox-model.js';
import type {PendingLine} from '../src/tui/input/pending-list.js';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {retroInboxShell, retroTray} from '../src/tui/retro/inbox.js';
import {displayWidth, segmenter} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const WIDTHS = [12, 20, 34, 55, 56, 80, 120];
const roleSet = () => ({
  logox: {name: 'Logox', symbol: '◈', color: ownerColor('logox')}, techne: {name: 'Techne', symbol: '⬡', color: ownerColor('techne')},
  kalon: {name: 'Kalon', symbol: '✧', color: ownerColor('kalon')},
}) as unknown as ActorStyles;
const body = 'The engine runs at 60 frames.\n\n- `ride.ts` holds the loop\n- All **14 tests** pass\n\n让主题跟随终端的明暗。 https://example.com/a/very/long/path/that/does/not/wrap/easily';
const mail = (id: string, from: string, title: string, text = body): PendingEntry =>
  ({kind: 'mailbox', id, time: 1, item: {id, from, ownerId: 'logox', kind: 'report', title, entries: [{body: text}]}} as never);
const queued = (id: string, ownerId = 'logox', restored = false, text = 'When the review is done, also check the page on a phone.'): PendingEntry =>
  ({kind: 'queued', id, time: 3, ownerId, text, restored});
const full = () => [mail('a', 'techne', 'Pelican ride animation engine'), mail('b', 'kalon', '调色板决定：暖色地面与冷色天空的完整说明'), queued('q'), queued('o', 'techne'), queued('r', 'logox', true)];

function draw(width: number, entries: readonly PendingEntry[], options: {open?: string[]; hover?: {id: string; control: PendingControl} | null; theme?: string; status?: string} = {}) {
  applyThemePreset(options.theme ?? 'moonlight', 'retro-modern');
  const roles = roleSet();
  const model = inboxModel({entries, currentView: 'logox', status: options.status ?? 'auto-sends when Techne and Kalon finish', summaries: new Map([['a', {uses: 6, elapsed: 970000}]]), open: new Set(options.open)});
  return {...retroInboxShell(model, {width, roles, hover: options.hover ?? null, windowColor: ownerColor('logox')}), roles};
}
const text = (line: PendingLine) => line.segments.map(part => part.text).join('');
const cols = (line: PendingLine) => displayWidth(text(line));
function slice(line: PendingLine, from: number, to: number): string {
  let x = 0, out = '';
  for (const {segment} of segmenter.segment(text(line))) {if (x >= from && x < to) out += segment; x += displayWidth(segment);}
  return out;
}
const rowOf = (lines: readonly PendingLine[], id: string) => lines.find(line => line.kind === 'row' && line.entryId === id)!;

test('every band line is exactly as wide as the window and the inbox title is never wider', () => {
  const wrong: string[] = [];
  for (const width of WIDTHS) for (const open of [[], ['a', 'b', 'q', 'o', 'r']]) {
    const {edge, lines} = draw(width, full(), {open});
    if (cols(edge!) > width) wrong.push(`${width}: edge ${cols(edge!)}`);
    for (const line of lines) if (cols(line) !== width) wrong.push(`${width}: ${line.kind} ${line.entryId} is ${cols(line)} "${text(line)}"`);
  }
  assert.deepEqual(wrong, []);
});

test('the hit areas of a row cover it in order without gaps and each control matches its drawn words', () => {
  const wrong: string[] = [];
  for (const width of WIDTHS) for (const {kind, entryId, hits, segments} of draw(width, full()).lines) {
    const line = {kind, entryId, hits, segments} as PendingLine;
    let at = 0;
    for (const hit of hits) {
      if (hit.x0 !== at || hit.x1 <= hit.x0 || hit.id !== entryId) wrong.push(`${width} ${entryId}: hit ${JSON.stringify(hit)} after ${at}`);
      at = hit.x1;
      if (hit.control === 'send') assert.match(slice(line, hit.x0, hit.x1), entryId === 'r' ? /^Send$/ : /^Send now$/, `${width} ${entryId}`);
      if (hit.control === 'edit') assert.equal(slice(line, hit.x0, hit.x1), 'Edit', `${width} ${entryId}`);
    }
    if (at !== width) wrong.push(`${width} ${entryId}: hits end at ${at}`);
    let x = 0;
    for (const part of segments) {
      const end = x + displayWidth(part.text), hit = hits.find(item => x >= item.x0 && x < item.x1);
      if (end > x && (hit?.control !== part.control || end > hit!.x1)) wrong.push(`${width} ${entryId}: "${part.text}" (${part.control}) lies under ${hit?.control}`);
      x = end;
    }
  }
  assert.deepEqual(wrong, []);
});

test('a wide band offers Send now, and Edit for the person\'s own words', () => {
  for (const width of [56, 80, 120]) {
    const {lines} = draw(width, full()), controls = (id: string) => rowOf(lines, id).hits.map(hit => hit.control).filter(control => control !== 'open');
    assert.deepEqual(controls('a'), ['send']); assert.deepEqual(controls('b'), ['send']); assert.deepEqual(controls('q'), ['edit', 'send']);
  }
});

test('Send all appears only with two held items and its hit area is the words', () => {
  for (const width of WIDTHS) for (const status of ['waiting for you to send', 'auto-sends when Techne and Kalon finish']) {
    const one = draw(width, [mail('a', 'techne', 'One'), queued('q')], {status}).edge!;
    assert.ok(!text(one).includes('Send all')); assert.deepEqual(one.hits, []);
    const two = draw(width, full(), {status}).edge!;
    if (width < 34) {assert.ok(!text(two).includes('Send all')); assert.deepEqual(two.hits, []); continue;}
    assert.equal(two.hits.length, 1);
    const [hit] = two.hits;
    assert.equal(slice(two, hit!.x0, hit!.x1), 'Send all', `${width} "${text(two)}"`);
  }
  assert.equal(draw(80, [queued('q')]).edge, undefined);
});

test('opening a band adds body rows that close it again wherever they are clicked', () => {
  for (const width of WIDTHS) for (const id of ['a', 'q', 'o']) {
    const closed = draw(width, full()).lines, open = draw(width, full(), {open: [id]}).lines;
    const added = open.filter(line => line.kind === 'body');
    assert.ok(added.length > 0 && open.length === closed.length + added.length, `${width} ${id}`);
    for (const line of added) {
      assert.equal(line.entryId, id);
      assert.deepEqual(line.hits, [{x0: 0, x1: width, control: 'open', id}]);
    }
  }
});

test('a queued message for another member names them', () => {
  for (const width of WIDTHS) {
    const {lines} = draw(width, full());
    assert.equal(text(rowOf(lines, 'o')).includes('To Techne'), width >= 34, `${width} "${text(rowOf(lines, 'o'))}"`);
    assert.ok(!text(rowOf(lines, 'q')).includes('To '), `${width}`);
  }
});

const tray = (list: ReturnType<typeof draw>, width: number, {flash = false, head = 1, level = 0} = {}) => {
  const shown = [...(list.edge ? [list.edge] : []), ...list.lines], pane = retroTray(shown, {y: 9, width, height: shown.length + head, head, accent: ownerColor('logox'), flash});
  return {pane, shown, rows: pane.paint(() => undefined, level)};
};
const ground = (row: readonly {text: string; color?: string; bg?: string}[], at: number) => {let x = 0; for (const part of row) {x += displayWidth(part.text); if (x > at) return part.bg;} return undefined;};

test('the tray draws every line where its hit areas are, with one free row above', () => {
  for (const theme of ['moonlight', 'morning']) for (const width of WIDTHS) for (const open of [[], ['a', 'q']]) {
    const {pane, shown, rows} = tray(draw(width, full(), {theme, open}), width);
    assert.deepEqual([pane.x, pane.y, pane.width, pane.height, rows.length], [0, 9, width, shown.length + 1, shown.length + 1]);
    assert.equal(rows[0]!.map(part => part.text).join('').replaceAll('▄', '').trim(), '');
    for (const [index, line] of shown.entries()) {
      const drawn = rows[index + 1]!.map(part => part.text).join('');
      assert.equal(displayWidth(drawn), width); assert.equal(drawn.replaceAll('▄', ' ').trimEnd(), text(line).trimEnd(), `${theme} ${width}`);
    }
  }
});

test('the colour of a sender lies behind their name and has faded before the buttons; words stay readable on it', () => {
  for (const theme of ['moonlight', 'morning']) {
    const {rows, shown} = tray(draw(120, full(), {theme, open: ['a']}), 120), at = (id: string) => 1 + shown.findIndex(line => line.kind === 'row' && line.entryId === id);
    const names = ['a', 'b', 'q'].map(id => ground(rows[at(id)]!, 3)), ends = ['a', 'b', 'q'].map(id => ground(rows[at(id)]!, 110));
    assert.equal(new Set(names).size, 3, theme); assert.equal(new Set(ends).size, 1, `${theme} ${ends}`);
    for (const row of rows) for (const part of row) if (part.text.replaceAll('▄', '').trim() && part.bg) assert.ok(contrastRatio(part.color!, part.bg) >= 4.4, `${theme} "${part.text}" ${contrastRatio(part.color!, part.bg)}`);
  }
});

test('the row under the pointer is lit, its buttons are not a reason to light it', () => {
  for (const theme of ['moonlight', 'morning']) {
    const row = (hover: {id: string; control: PendingControl} | null) => tray(draw(80, full(), {theme, hover}), 80).rows[2]!;
    assert.notEqual(ground(row({id: 'a', control: 'open'}), 60), ground(row(null), 60), theme);
    assert.equal(ground(row({id: 'a', control: 'send'}), 60), ground(row(null), 60), theme);
    const button = rowOf(draw(80, full(), {theme, hover: {id: 'a', control: 'send'}}).lines, 'a').segments.find(part => part.control === 'send')!;
    assert.ok(button.bold && button.underline);
  }
});

test('a report that comes in lights the title for a moment', () => {
  const list = draw(80, full()), lit = tray(list, 80, {flash: true, level: 1}), calm = tray(list, 80);
  assert.deepEqual([lit.pane.light?.on, calm.pane.light?.on], [true, false]);
  assert.notEqual(ground(lit.rows[1]!, 3), ground(calm.rows[1]!, 3)); assert.equal(ground(lit.rows[2]!, 60), ground(calm.rows[2]!, 60));
});
