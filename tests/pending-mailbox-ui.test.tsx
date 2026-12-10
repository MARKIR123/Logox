import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {RuntimeStore} from '../src/runtime/store.js';
import {App, type AppProps} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import type {MailboxItem, MailboxSource} from '../src/runtime/mailbox.js';
import {inboxArrived, inboxStatus, pendingEntries, pendingHeight, pendingList, pendingWindow} from '../src/tui/input/pending-list.js';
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

const edgeLine = (f: Awaited<ReturnType<typeof fixture>>) => f.output.lines.find(line => line.startsWith('─── Inbox'));
const roleActivity = (ownerId: string, status: string, rootActivityId = 'root') => ({activityId: ownerId + '-' + status, ownerId, status, rootActivityId}) as never;

test('the Inbox rule carries the title and Send all (from two items); inbox rows sit above the user\'s own rows, split by a plain rule', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['one', 'two'], time: Date.now() + 5000}), item('m1', {from: 'kalon', kind: 'message', title: 'heads up', time: Date.now() + 9000})], 24, ['my queued message']);
  try {
    const edge = edgeLine(f)!;
    assert.match(edge, /^─── Inbox · held for Logox · delivered at Logox's next step ─+ Send all ───$/u);
    const r = f.row('Techne  '), m = f.row('Kalon  '), q = f.row('my queued message');
    assert.ok(f.row('─── Inbox') + 1 === r && m === r + 1 && q === m + 2, 'edge, the two inbox rows, a rule, then the queued row');
    assert.match(f.output.lines[m + 1]!, /^─+$/u, 'a plain rule separates the groups');
    assert.match(f.output.lines[r]!, /^ \S+ Techne\s+report\s+Fix the parser\s+\+1\s+▸\s+Send now$/u);
    assert.match(f.output.lines[m]!, /^ \S+ Kalon\s+message\s+heads up\s+▸\s+Send now$/u);
    assert.doesNotMatch(f.output.lines[r]!, /×/); assert.doesNotMatch(f.output.lines[m]!, /×/);
    assert.match(f.output.lines[q]!, /^ ❯ my queued message\s+Queued · Send now\s+×$/u, 'the user\'s row keeps its controls');
  } finally {await f.close();}
});

test('one inbox item has no Send all; Send now and Send all release through the mailbox source', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['one', 'two']})]);
  try {
    assert.match(edgeLine(f)!, /^─── Inbox · held for Logox · .*─+$/u); assert.doesNotMatch(edgeLine(f)!, /Send all/);
    const r = f.row('Techne  ');
    await f.click(f.output.lines[r]!.indexOf('Send now') + 2, r);
    assert.deepEqual(f.mock.sent, [['logox', ['r1', 'r1:1']]], 'Send now releases every report of the merged row');
    assert.equal(f.row('╭─'), -1, 'Send now does not open the preview');
    f.mock.set([item('r1'), item('m1', {kind: 'message', from: 'kalon', title: 'note'})]); await f.flush();
    const all = f.row('Send all');
    await f.click(f.output.lines[all]!.indexOf('Send all') + 1, all);
    assert.deepEqual(f.mock.sent[1], ['logox', undefined]);
  } finally {await f.close();}
});

test('a row click opens the preview panel with the Markdown body; Close and Esc close it; the old inline body is gone', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['# Heading\n\n' + bullets(4)]})], 40);
  try {
    assert.equal(f.row('╭─'), -1);
    await f.click(8, f.row('Techne  '));
    const top = f.row('╭─ '), bottom = f.row('╰─ ');
    assert.ok(top >= 0 && bottom > top && /╭─ \S+ Techne · report · Fix the parser ─+╮$/u.test(f.output.lines[top]!), f.output.lines[top]);
    assert.ok(f.row('Heading') > top && f.row('row 4') > top && f.row('row 4') < bottom, 'the body renders inside the frame');
    assert.match(f.output.lines[bottom]!, /^╰─ Send now  Close .*Esc closes ─╯$/u);
    assert.doesNotMatch(f.output.lines[f.row('row 1')]!, /more lines/);
    const close = f.output.lines[bottom]!.indexOf('Close');
    await f.click(close + 1, bottom);
    assert.equal(f.row('╭─ '), -1, 'Close closes');
    await f.click(8, f.row('Techne  '));
    assert.ok(f.row('╭─ ') >= 0);
    await f.click(8, f.row('Techne  ') ); // the row again toggles it
    assert.equal(f.row('╭─ '), -1);
    await f.click(8, f.row('Techne  '));
    await f.key('\x1b'); await new Promise(resolve => setTimeout(resolve, 80)); await f.flush();
    assert.equal(f.row('╭─ '), -1, 'Esc closes');
  } finally {await f.close();}
});

test('the preview of a merged row lists each report in time order under 1/2, 2/2; Send now there releases every report and closes it', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['first report text', 'second report text']})], 30);
  try {
    await f.click(8, f.row('Techne  '));
    const a = f.row('first report text'), b = f.row('second report text');
    assert.ok(a > 0 && b > a, 'time order');
    assert.ok(f.row('1/2 · ') >= 0 && f.row('2/2 · ') >= 0, 'each report is labelled');
    const bottom = f.row('╰─ ');
    await f.click(f.output.lines[bottom]!.indexOf('Send now') + 2, bottom);
    assert.deepEqual(f.mock.sent, [['logox', ['r1', 'r1:1']]]);
    assert.equal(f.row('╭─ '), -1, 'the panel closes after sending');
  } finally {await f.close();}
});

test('the preview of a queued message offers Send now, Discard and Close', {timeout: 10000}, async () => {
  const f = await fixture([], 30, ['multi word queued text']);
  try {
    await f.click(6, f.row('multi word queued text'));
    const bottom = f.row('╰─ ');
    assert.match(f.output.lines[bottom]!, /^╰─ Send now  Discard  Close /u);
    assert.match(f.output.lines[f.row('╭─ ')]!, /^╭─ ❯ You · queued · multi word queued text/u);
    await f.click(f.output.lines[bottom]!.indexOf('Send now') + 1, bottom);
    assert.equal(f.queuedSent.length, 1);
    assert.equal(f.row('╭─ '), -1);
  } finally {await f.close();}
});

test('the preview takes at most half the screen and scrolls with the wheel and the keys (Alt+T opens it from the keyboard)', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: [bullets(60, 'line')]})], 24);
  try {
    await f.key('\x1bt');
    const top = f.row('╭─ '), bottom = f.row('╰─ ');
    assert.ok(top >= 0, 'Alt+T opens the newest row');
    assert.ok(bottom - top + 1 <= 12, 'at most half of 24 rows, got ' + (bottom - top + 1));
    const first = () => f.output.lines.findIndex(line => /line 1 +│/.test(line));
    assert.ok(first() > top && f.row('line 60') === -1);
    assert.match(f.output.lines[bottom]!, /wheel or ↑↓ scrolls/);
    await f.wheel(false, 10, top + 2); await f.wheel(false, 10, top + 2);
    assert.equal(first(), -1, 'the wheel moved the body down');
    await f.key('\x1b[A'); await f.key('\x1b[A'); await f.key('\x1b[A'); await f.key('\x1b[A'); await f.key('\x1b[A'); await f.key('\x1b[A');
    assert.ok(first() > 0, 'the arrow keys scroll it back');
    await f.key('\x1b[6~'); 
    assert.ok(first() === -1, 'Page Down scrolls by a page');
    await f.key('\x1bt');
    assert.equal(f.row('╭─ '), -1, 'Alt+T closes it again');
  } finally {await f.close();}
});

test('Enter in the open preview sends its row now', {timeout: 10000}, async () => {
  const f = await fixture([item('r1')], 30);
  try {
    await f.key('\x1bt');
    assert.ok(f.row('╭─ ') >= 0);
    await f.key('\r');
    assert.deepEqual(f.mock.sent, [['logox', ['r1']]]);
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
    assert.equal(edgeLine(f), undefined);
  } finally {await f.close();}
});

test('the status words: companions of the held reports\' plan, the running owner, only informs, or waiting for the user', () => {
  const report = item('r1', {root: 'root'}), note = item('m1', {kind: 'message', from: 'kalon'});
  const say = (items: MailboxItem[], activities: unknown[]) => inboxStatus({ownerId: 'logox', items, activities: activities as never, roles: cast});
  assert.equal(say([report], [roleActivity('aletheia', 'running')]), 'auto-sends when Aletheia finishes');
  assert.equal(say([report], [roleActivity('aletheia', 'queued'), roleActivity('kalon', 'waiting_input'), roleActivity('techne', 'completed')]), 'auto-sends when Aletheia and Kalon finish');
  assert.equal(say([report], [roleActivity('aletheia', 'running'), roleActivity('kalon', 'running'), roleActivity('techne', 'queued')]), 'auto-sends when Aletheia, Kalon and Techne finish');
  assert.equal(say([report], [roleActivity('aletheia', 'running', 'another-root')]), 'waiting for you to send', 'another plan\'s work does not count');
  assert.equal(say([report], [roleActivity('logox', 'running')]), "delivered at Logox's next step");
  assert.equal(say([note], []), 'read when Logox next works');
  assert.equal(say([note], [roleActivity('aletheia', 'running')]), 'read when Logox next works', 'informs have no root to wait for');
  assert.equal(say([report, note], []), 'waiting for you to send');
});

test('the first arrival: only an empty inbox that fills up counts', () => {
  assert.equal(inboxArrived(undefined, 3), false, 'the first look never counts (a restored session)');
  assert.equal(inboxArrived(0, 1), true);
  assert.equal(inboxArrived(1, 2), false);
  assert.equal(inboxArrived(2, 0), false);
});

test('the Inbox title lights up when a report arrives in an empty inbox and settles after a moment', {timeout: 10000}, async () => {
  const f = await fixture([], 24);
  try {
    assert.equal(edgeLine(f), undefined);
    f.mock.set([item('r1')]); await f.flush();
    assert.ok(edgeLine(f), 'the inbox appears');
    assert.ok(f.output.text.includes('\x1b['), 'rendered with styles');
  } finally {await f.close();}
});

test('pure layout: the list takes the rule plus up to five lines; the rule stays pinned while the lines scroll', () => {
  const entries = pendingEntries([{id: 'q1', time: 1, ownerId: 'logox', text: 'queued'}], [item('a'), item('b'), item('c'), item('d'), item('e'), item('f')]);
  const list = pendingList({entries, width: 80, currentView: 'logox', roles: cast, hover: null, windowColor: '#88aaff', status: 'x', summaries: new Map()});
  assert.equal(list.edge?.kind, 'edge'); assert.equal(list.lines.length, 6 + 1 + 1, 'six inbox rows, the plain rule and the queued row');
  assert.equal(pendingHeight(list, 30), 6, 'the rule plus five lines');
  assert.equal(pendingHeight(list, 3), 3, 'never more than the room');
  const window = pendingWindow(list, 6, 2);
  assert.equal(window.shown.length, 6); assert.equal(window.shown[0]!.kind, 'edge'); assert.equal(window.scroll, 2);
  assert.ok(pendingWindow(list, 6, 9999).scroll <= pendingWindow(list, 6, 9999).maxScroll);
});
