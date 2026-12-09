import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {RuntimeStore} from '../src/runtime/store.js';
import {App, type AppProps} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import type {MailboxItem, MailboxSource} from '../src/runtime/mailbox.js';
import {pendingEntries, pendingHeight, pendingList, pendingWindow} from '../src/tui/input/pending-list.js';
import {cast} from '../src/actors/ensemble.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}
const bullets = (count: number, label = 'row') => Array.from({length: count}, (_, index) => `- ${label} ${index + 1}`).join('\n');
function item(id: string, over: Partial<MailboxItem> & {bodies?: string[]} = {}): MailboxItem {
  const bodies = over.bodies ?? ['body of ' + id];
  return {id, ownerId: 'logox', from: 'techne', kind: 'report', title: 'Fix the parser', time: Date.now() + 1000, entries: bodies.map((body, index) => ({id: id + (index ? ':' + index : ''), time: Date.now() + 1000 + index, body})), ...over};
}
function fakeMailbox(items: MailboxItem[]) {
  const sent: Array<[string, readonly string[] | undefined]> = [], listeners = new Set<() => void>(); let revision = 0;
  const source: MailboxSource = {items: owner => items.filter(entry => entry.ownerId === owner), revision: () => revision, subscribe: l => {listeners.add(l); return () => {listeners.delete(l);};},
    send: async (owner, ids) => {sent.push([owner, ids]);}};
  return {source, sent, set(next: MailboxItem[]) {items.splice(0, items.length, ...next); revision++; for (const l of listeners) l();}};
}
function addDirector(store: RuntimeStore) {
  store.activities.create({sessionId: 's', activityId: 'run', ownerId: 'logox', kind: 'director', title: 'run', status: 'running', stage: 'Working', detail: ''});
  store.message('s', 'logox', 'user', 'run goal', {activityId: 'run', inputKind: 'human'});
}
async function fixture(items: MailboxItem[], rows = 24, queued: string[] = []) {
  const input = new TerminalInput(), output = new TerminalScreen(), store = new RuntimeStore(), mock = fakeMailbox(items);
  addDirector(store);
  for (const text of queued) store.addPending({sessionId: 's', ownerId: 'logox', windowId: 'logox', text, time: 1});
  output.columns = 120; output.rows = rows;
  let instance!: ReturnType<typeof renderTerminal>;
  const props: AppProps = {store, sessionId: 's', stage: true, getStatus: () => ({ownerId: 'logox', name: 'Logox', state: 'running'}), mailbox: mock.source,
    onSubmit: async () => {}, onCancel() {}, onClose: async () => {}, onSendPending: id => {queuedSent.push(id);}};
  const queuedSent: string[] = [];
  await act(async () => {instance = renderTerminal(<App {...props}/>, {stdin: input, stdout: output, stderr: output,
    interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
  const flush = () => act(async () => {await instance.waitUntilRenderFlush();});
  await flush();
  const f = {store, output, mock, queuedSent, flush,
    async key(text: string) {await act(async () => {input.write(text);}); await flush();},
    row: (needle: string) => output.lines.findIndex(line => line.includes(needle)),
    async click(x: number, y: number) {await f.key('\x1b[<0;' + (x + 1) + ';' + (y + 1) + 'M'); await f.key('\x1b[<0;' + (x + 1) + ';' + (y + 1) + 'm');},
    async wheel(up: boolean, x: number, y: number) {await f.key('\x1b[<' + (up ? 64 : 65) + ';' + (x + 1) + ';' + (y + 1) + 'M');},
    async close() {await act(async () => {instance.unmount();}); await instance.waitUntilExit();}};
  return f;
}

test('mailbox rows sit with the queued messages in arrival order: sender head, Held · Send now, no discard control', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['one', 'two'], time: Date.now() + 5000}), item('m1', {from: 'kalon', kind: 'message', title: 'heads up', time: Date.now() + 9000})], 24, ['my queued message']);
  try {
    const q = f.row('my queued message'), r = f.row('Techne · report'), m = f.row('Kalon · message · heads up');
    assert.ok(q >= 0 && r === q + 1 && m === r + 1, 'queued first (older), then the report, then the inform');
    assert.match(f.output.lines[r]!, /^.{1,3}Techne · report · \+1 · Fix the parser\s+Held · Send now\s*$/u);
    assert.doesNotMatch(f.output.lines[r]!, /×/); assert.doesNotMatch(f.output.lines[m]!, /×/);
    assert.match(f.output.lines[q]!, /Queued · Send now\s+×\s*$/, 'the user\'s row keeps its controls');
    assert.ok(f.output.lines.some(line => /Held · 2 items waiting\s+Send all\s*$/.test(line)), 'Send all appears with two mailbox items');
  } finally {await f.close();}
});

test('one mailbox item has no Send all; Send now and Send all release through the mailbox source', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['one', 'two']})]);
  try {
    assert.ok(!f.output.lines.some(line => line.includes('Send all')));
    const r = f.row('Techne · report');
    await f.click(f.output.lines[r]!.indexOf('Send now') + 2, r);
    assert.deepEqual(f.mock.sent, [['logox', ['r1', 'r1:1']]], 'Send now releases every report of the merged row');
    f.mock.set([item('r1'), item('m1', {kind: 'message', from: 'kalon', title: 'note'})]); await f.flush();
    const all = f.row('Send all');
    await f.click(f.output.lines[all]!.indexOf('Send all') + 1, all);
    assert.deepEqual(f.mock.sent[1], ['logox', undefined]);
  } finally {await f.close();}
});

test('a row opens inline on click and Alt+T; the body is Markdown capped at 12 rows with the shared expander', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: [bullets(30)]})], 40);
  try {
    assert.equal(f.row('row 1'), -1);
    const r = f.row('Techne · report');
    await f.click(4, r);
    const head = f.row('Techne · report');
    assert.ok(f.row('row 1') > head && f.row('row 12') > head);
    assert.equal(f.row('row 13'), -1, 'twelve rows, then the expander');
    const more = f.row('… 18 more lines');
    assert.ok(more > head, 'the expander says how many lines are hidden');
    await f.click(f.output.lines[more]!.indexOf('…') + 2, more);
    assert.ok(f.row('row 18') >= 0 && f.row('show less') >= 0);
    await f.key('t');
    assert.equal(f.row('row 1'), -1, 'Alt+T closes the newest row');
    await f.key('t');
    assert.ok(f.row('row 1') >= 0, 'and opens it again');
  } finally {await f.close();}
});

test('an open queued message shows its text; a merged row lists each report in time order', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['first report text', 'second report text']})], 30, ['multi word queued text']);
  try {
    await f.click(3, f.row('multi word queued text'));
    assert.ok(f.output.lines.filter(line => line.includes('multi word queued text')).length >= 2, 'the head and the open body');
    await f.click(4, f.row('Techne · report'));
    const a = f.row('first report text'), b = f.row('second report text');
    assert.ok(a > 0 && b > a, 'time order');
    assert.ok(f.row('1/2 ·') >= 0 && f.row('2/2 ·') >= 0, 'each report is labelled');
  } finally {await f.close();}
});

test('the list is capped at half the screen and scrolls with the wheel', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: [bullets(60, 'line')]})], 24);
  try {
    const r = f.row('Techne · report');
    await f.click(4, r);
    await f.click(f.output.lines[f.row('more lines')]!.indexOf('…') + 2, f.row('more lines'));
    const top = f.row('Techne · report') >= 0 ? f.row('Techne · report') : -1;
    const compose = f.output.lines.findLastIndex(line => line.startsWith('❯'));
    const taken = top >= 0 ? compose - 1 - top : compose - 1 - f.output.lines.findIndex(line => /line \d+/.test(line));
    assert.ok(taken <= 12, 'at most half of 24 rows, got ' + taken);
    const before = f.output.lines.filter(line => /line \d+/.test(line))[0]!;
    await f.wheel(true, 10, compose - 3); await f.wheel(true, 10, compose - 3);
    const after = f.output.lines.filter(line => /line \d+|Techne · report/.test(line))[0]!;
    assert.notEqual(after, before, 'the wheel moved the window');
    await f.wheel(false, 10, compose - 3); await f.wheel(false, 10, compose - 3); await f.wheel(false, 10, compose - 3);
    assert.equal(f.output.lines.filter(line => /line \d+/.test(line))[0], before, 'and back to the newest lines');
  } finally {await f.close();}
});

test('Ctrl+T acts on the newest queued message only; mailbox items are released by their own controls', {timeout: 10000}, async () => {
  const f = await fixture([item('r1')], 24, ['queued one']);
  try {
    await f.key('\x14');
    assert.equal(f.queuedSent.length, 1); assert.deepEqual(f.mock.sent, []);
  } finally {await f.close();}
});

test('the list follows the window: a mailbox shows only in its owner\'s window', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {ownerId: 'techne', from: 'kalon', kind: 'message', title: 'for techne only'})]);
  try {
    assert.equal(f.row('for techne only'), -1, 'the Director window does not show the companion\'s inbox');
  } finally {await f.close();}
});

test('pure layout: height is three rows collapsed and up to half the screen when open; the edge stays pinned while the lines scroll', () => {
  const entries = pendingEntries([], [item('a', {bodies: [bullets(40)]}), item('b'), item('c'), item('d'), item('e')]);
  const base = {entries, width: 80, currentView: 'logox', roles: cast, folds: new Set<string>(), hover: null, windowColor: '#88aaff'};
  const closed = pendingList({...base, expanded: new Set()});
  assert.equal(pendingHeight(closed, 40, 30, false), 4, 'three rows plus the Send all edge');
  const open = pendingList({...base, expanded: new Set(['a'])});
  assert.equal(pendingHeight(open, 30, 30, true), 15);
  assert.equal(pendingHeight(open, 40, 6, true), 6, 'never more than the room');
  const window = pendingWindow(open, 10, 4);
  assert.equal(window.shown.length, 10); assert.equal(window.shown[0]!.kind, 'edge'); assert.equal(window.scroll, 4);
  assert.ok(pendingWindow(open, 10, 9999).scroll <= pendingWindow(open, 10, 9999).maxScroll);
});
