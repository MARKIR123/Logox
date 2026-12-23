import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act, type ReactElement} from 'react';
import {setTimeout as delay} from 'node:timers/promises';
import chalk from 'chalk';
import {renderTerminal as render} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {palette} from '../src/config/theme-palette.js';
import {EchoesPage} from '../src/tui/panels/echoes-page.js';
import {clock, dayLabel, stamp, entryPassages, filterEntries, QUOTE_MAX, quoteOf, searchTerms, splitPassages} from '../src/tui/panels/echoes-layout.js';
import type {EchoesEntry, EchoesQuote} from '../src/tui/panels/echoes-types.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
chalk.level = 3;

const now = Date.now(), today = new Date(now); today.setHours(10, 5, 0, 0);
const at = (daysAgo: number, hours: number, minutes: number) => {const date = new Date(today); date.setDate(date.getDate() - daysAgo); date.setHours(hours, minutes, 0, 0); return date.getTime();};
const entries: EchoesEntry[] = [
  {headerId: 'h3', number: 3, time: at(0, 9, 41), title: 'Settings retouch', prompt: 'Fix the clipped labels in Settings.',
    answer: 'Labels now wrap at 38 columns.\n\nThe narrow header keeps the model id.', owner: 'logox', summary: 'Labels wrap; header keeps id.', interrupted: true},
  {headerId: 'h2', number: 2, time: at(1, 16, 20), title: 'Proxy port', prompt: 'Which port does the local proxy use?',
    answer: 'The proxy listens on 8045, set in the endpoint template.', owner: 'techne', summary: ''},
  {headerId: 'h1', number: 1, time: at(1, 9, 3), title: '', prompt: 'Start the workbench rail review\nwith screenshots', answer: '', owner: 'kalon', summary: ''},
];

async function setup(options: {columns?: number; rows?: number; list?: EchoesEntry[]} = {}) {
  const {columns = 120, rows = 30, list = entries} = options;
  const input = new Input(), output = new TerminalScreen(); output.columns = columns; output.rows = rows;
  const listeners = new Set<(event: SgrMouseEvent) => void>();
  const jumps: EchoesEntry[] = [], quotes: EchoesQuote[] = [];
  let closed = 0;
  const element = (): ReactElement => <MouseHost subscribe={handler => {listeners.add(handler); return () => {listeners.delete(handler);};}} color={palette.accent}>
    <EchoesPage width={columns} height={rows} entries={list} onJump={entry => jumps.push(entry)} onQuote={quote => quotes.push(quote)} onClose={() => {closed++;}}/>
  </MouseHost>;
  let instance!: ReturnType<typeof render>;
  await act(async () => {instance = render(element(), {stdin: input, stdout: output, stderr: output, interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const key = async (value: string) => {await act(async () => {input.write(value); await delay(value === '\x1b' ? 40 : 5);}); await flush();};
  const send = async (x: number, y: number, action: SgrMouseEvent['action']) => {
    await act(async () => {for (const listener of listeners) listener({button: 0, x, y, action}); await delay(5);}); await flush();
  };
  await flush();
  const screen = () => output.lines.join('\n');
  const find = (pattern: RegExp) => {const y = output.lines.findIndex(line => pattern.test(line)); assert.ok(y >= 0, pattern + '\n' + screen()); return {y, x: output.lines[y]!.search(pattern)};};
  return {
    output, key, screen, find, jumps, quotes, closed: () => closed,
    type: async (text: string) => {for (const char of text) await key(char);},
    move: (x: number, y: number) => send(x, y, 'move'),
    click: async (x: number, y: number) => {await send(x, y, 'press'); await send(x, y, 'release');},
    wheel: (x: number, y: number, direction: 1 | -1) => send(x, y, direction > 0 ? 'wheel_down' : 'wheel_up'),
    close: async () => {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); output.destroy();},
  };
}

test('passages split at sentence ends under the quote limit and keep the literal text', () => {
  const sentence = 'The lit rule glides between tabs in one hundred and eighty milliseconds. ';
  const parts = splitPassages(sentence.repeat(12) + '\n\nShort tail.');
  assert.ok(parts.length > 2 && parts.every(part => part.length <= QUOTE_MAX), 'every passage fits one quote');
  assert.ok(parts.slice(0, -1).every(part => part.endsWith('milliseconds.')), 'cuts fall on sentence ends');
  assert.equal(parts.at(-1), 'Short tail.');
  assert.ok(splitPassages('x'.repeat(QUOTE_MAX * 2 + 5)).every(part => part.length <= QUOTE_MAX), 'one endless sentence is cut hard');
  const passages = entryPassages(entries[0]!);
  assert.deepEqual(passages.map(p => p.section + p.ordinal), ['You1', 'Reply1', 'Reply2', 'Synopsis1'], 'a synopsis that adds words follows the reply');
  assert.deepEqual(entryPassages({...entries[0]!, summary: 'Labels now wrap at 38 columns.'}).map(p => p.section), ['You', 'Reply', 'Reply'], 'a synopsis the reply already says is skipped');
});

test('search needs every word in any field, including #number and the owner', () => {
  assert.deepEqual(filterEntries(entries, searchTerms('PROXY 8045')).map(e => e.number), [2]);
  assert.deepEqual(filterEntries(entries, searchTerms('#1')).map(e => e.number), [1]);
  assert.deepEqual(filterEntries(entries, searchTerms('kalon')).map(e => e.number), [1]);
  assert.equal(dayLabel(at(0, 1, 0), now), 'Today'); assert.equal(dayLabel(at(1, 1, 0), now), 'Yesterday');
  const assigned = {...entries[1]!, assignment: true};
  assert.match(quoteOf(assigned, entryPassages(assigned)[0]!, now).source, /Assignment to techne/);
  assert.deepEqual(filterEntries([assigned, {...assigned, number: 20}], ['#2']), [assigned]);
  const quote = quoteOf(entries[1]!, entryPassages(entries[1]!)[1]!, now);
  assert.deepEqual(quote, {source: '#2 · techne · ' + stamp(entries[1]!.time!, now), text: 'The proxy listens on 8045, set in the endpoint template.'});
});

test('the empty query is a dated diary with a preview of the newest round', async () => {
  const f = await setup();
  try {
    const text = f.screen();
    assert.match(text, /Echoes · 3 rounds/);
    assert.match(text, /Search rounds: words, names or #number/);
    assert.ok(text.indexOf('Today · 1') < text.indexOf('Yesterday · 2'), 'days newest first');
    assert.match(f.find(/❯ 3 09:41 {2}Settings retouch/).y >= 0 ? text : '', /interrupted/, 'an interrupted round is tagged');
    assert.match(text, /1 09:03 {2}Start the workbench rail/, 'a round without a title shows its first prompt line');
    assert.match(text, /Reply · logox/); assert.match(text, /Labels now wrap at 38 columns\./);
    assert.match(text, /Quote: #3 Reply ¶1 “Labels now wrap/, 'the context line names the passage Alt+Q would quote');
    assert.match(text, /↑↓ Select · Enter Jump · Alt\+Q Quote · Tab Passages · Esc Close/);
  } finally {await f.close();}
});

test('typing searches at once, Enter jumps to the match and Alt+Q quotes the visible matching passage', async () => {
  const f = await setup();
  try {
    await f.type('8045');
    const text = f.screen();
    assert.match(text, /Echoes · 1 of 3/); assert.match(text, /\/ 8045 +1 of 3/);
    assert.match(text, /❯ 2 16:20 {2}Proxy port/);
    assert.match(text, /Quote: #2 Reply ¶1 “The proxy listens on 8045/, 'the preview starts on the passage that matches');
    await f.key('\x1bq');
    assert.deepEqual(f.quotes, [{source: '#2 · techne · ' + stamp(entries[1]!.time!, now), text: 'The proxy listens on 8045, set in the endpoint template.'}]);
    await f.key('\r');
    assert.deepEqual(f.jumps.map(e => e.headerId), ['h2']);
    await f.key('\x1b'); assert.match(f.screen(), /Echoes · 3 rounds/, 'Esc clears the query first');
    assert.equal(f.closed(), 0);
    await f.key('\x1b'); assert.equal(f.closed(), 1, 'then closes');
  } finally {await f.close();}
});

test('search owns horizontal arrows even at an edge, then hands navigation back to the results', async () => {
  const f = await setup();
  try {
    await f.type('805');
    await f.key('\x1b[D'); await f.type('4');
    assert.match(f.screen(), /\/ 8045 +1 of 3/);
    await f.key('\x1b[C'); await f.key('\x1b[C');
    assert.match(f.screen(), /Enter Jump/);
    await f.key('\x1b[B'); await f.key('\x1b[C');
    assert.match(f.screen(), /Enter Quote/);
    await f.key('\x1b[D'); await f.key('\x1b[A');
    await f.key('\x1b[D'); await f.type('w');
    assert.match(f.screen(), /\/ 804w5/);
    assert.deepEqual([f.quotes.length, f.jumps.length, f.closed()], [0, 0, 0]);
  } finally {await f.close();}
});

test('the preview pane walks passages and quotes the one it marks', async () => {
  const f = await setup();
  try {
    await f.key('\t');
    assert.match(f.screen(), /↑↓ Passage · Enter Quote · Tab Rounds/);
    await f.key('\x1b[B');
    assert.match(f.screen(), /Quote: #3 Reply ¶2 “The narrow header/);
    const row = f.find(/▎ The narrow header keeps the model id\./);
    assert.match(f.output.lines[row.y]!, /❝ Quote$/, 'the marked passage carries its Quote control');
    await f.key('\x1bq');
    assert.equal(f.quotes.at(-1)?.text, 'The narrow header keeps the model id.');
    assert.equal(f.quotes.at(-1)?.source, '#3 · logox · ' + stamp(entries[0]!.time!, now));
    assert.doesNotMatch(f.quotes.at(-1)!.source, /Today|Yesterday/, 'a quote never carries a relative day');
  } finally {await f.close();}
});

test('the mouse selects, jumps on a second click, quotes from the control and scrolls the preview', async () => {
  const f = await setup();
  try {
    const row = f.find(/2 16:20 {2}Proxy port/);
    await f.click(row.x + 2, row.y);
    assert.match(f.screen(), /❯ 2 16:20 {2}Proxy port/); assert.equal(f.jumps.length, 0);
    await f.click(row.x + 2, row.y);
    assert.deepEqual(f.jumps.map(e => e.headerId), ['h2'], 'clicking the selected round jumps');
    const passage = f.find(/The proxy listens on 8045/);
    await f.move(passage.x, passage.y);
    const control = f.output.lines[passage.y]!.indexOf('❝ Quote');
    assert.ok(control > passage.x, 'hovering a passage shows its Quote control');
    await f.click(control + 2, passage.y);
    assert.equal(f.quotes.at(-1)?.text, 'The proxy listens on 8045, set in the endpoint template.');
    await f.wheel(passage.x, passage.y, 1);
    assert.match(f.screen(), /Echoes/, 'wheel over the preview scrolls without leaving');
  } finally {await f.close();}
});

test('on a narrow screen the list and the preview take turns and the footer says what a quote would take', async () => {
  const f = await setup({columns: 44, rows: 20});
  try {
    let text = f.screen();
    assert.doesNotMatch(text, /│/, 'one pane at a time');
    assert.match(text, /Enter Jump/);
    await f.key('\x1b[C');
    text = f.screen();
    assert.match(text, /‹ Rounds/); assert.match(text, /Labels now wrap/);
    await f.key('\r');
    assert.equal(f.jumps.length, 0);
    assert.equal(f.quotes.at(-1)?.text, 'Labels now wrap at 38 columns.');
    await f.key('\x1b');
    assert.match(f.screen(), /❯ 3/, 'Esc returns to the list'); assert.equal(f.closed(), 0);
  } finally {await f.close();}
});

test('an empty timeline and a search without matches say so', async () => {
  const empty = await setup({list: []});
  try {assert.match(empty.screen(), /No rounds yet/); assert.match(empty.screen(), /Echoes · 0 rounds/);} finally {await empty.close();}
  const f = await setup();
  try {await f.type('zzz'); assert.match(f.screen(), /No rounds match “zzz”/); await f.key('\r'); assert.equal(f.jumps.length, 0);} finally {await f.close();}
});
