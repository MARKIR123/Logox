import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {RuntimeStore} from '../src/runtime/store.js';
import {App, type AppProps} from '../src/tui/app.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import type {MailboxItem, MailboxSource} from '../src/runtime/mailbox.js';
import {inboxArrived, inboxStatus, pendingEntries, pendingHeight, pendingLayout, pendingList, pendingWindow} from '../src/tui/input/pending-list.js';
import {cast} from '../src/actors/ensemble.js';
import {applyUiSettings} from '../src/config/ui-settings.js';
// The critters may stand over the docked list; these tests read the list itself.
applyUiSettings({theater: 'off'});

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
  const props: AppProps = {projectRoot: process.cwd(), store, sessionId: 's', stage: true, getStatus: () => ({ownerId: 'logox', name: 'Logox', state: 'running'}), mailbox: mock.source,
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
  const f = await fixture([item('r1', {root: 'root', time: Date.now() + 5000}), item('m1', {from: 'kalon', kind: 'message', title: 'heads up', time: Date.now() + 9000})], 24, ['my queued message']);
  try {
    await act(async () => {f.store.activities.create({sessionId: 's', activityId: 'sibling', rootActivityId: 'root', ownerId: 'kalon', kind: 'actor', title: 'review', status: 'running', stage: 'Working', detail: ''});});
    await f.flush();
    const edge = edgeLine(f)!;
    assert.match(edge, /^─── Inbox · held for Logox · delivered at Logox's next step ─+ Send all ───$/u);
    const r = f.row('Techne · '), m = f.row('Kalon · '), q = f.row('my queued message');
    assert.ok(f.row('─── Inbox') + 1 === r && m === r + 1 && q === m + 2, 'edge, the two inbox rows, a rule, then the queued row');
    assert.match(f.output.lines[m + 1]!, /^─+$/u, 'a plain rule separates the groups');
    assert.match(f.output.lines[r]!, /^\S+ Techne · report · Fix the parser\s+Send now\s*$/u, 'the header of the released block, as in the timeline');
    assert.match(f.output.lines[m]!, /^\S+ Kalon · message · heads up\s+Send now\s*$/u);
    assert.doesNotMatch(f.output.lines[r]!, /×/); assert.doesNotMatch(f.output.lines[m]!, /×/);
    assert.match(f.output.lines[q]!, /^❯ my queued message\s+Queued · Send now\s+Edit$/u, 'the user\'s row keeps its controls; folded and not hovered it shows no fold mark');
  } finally {await f.close();}
});

test('one inbox item has no Send all; Send now and Send all release through the mailbox source', {timeout: 10000}, async () => {
  const f = await fixture([item('r1')]);
  try {
    assert.match(edgeLine(f)!, /^─── Inbox · held for Logox · .*─+$/u); assert.doesNotMatch(edgeLine(f)!, /Send all/);
    const r = f.row('Techne · ');
    await f.click(f.output.lines[r]!.indexOf('Send now') + 2, r);
    assert.deepEqual(f.mock.sent, [['logox', ['r1']]], 'Send now releases the row\'s report');
    assert.equal(f.row('body of'), -1, 'Send now does not unfold the row');
    f.mock.set([item('r1'), item('m1', {kind: 'message', from: 'kalon', title: 'note'})]); await f.flush();
    const all = f.row('Send all');
    await f.click(f.output.lines[all]!.indexOf('Send all') + 1, all);
    assert.deepEqual(f.mock.sent[1], ['logox', undefined]);
  } finally {await f.close();}
});

test('a row click unfolds it in place like the released block in the timeline: the Markdown body under its rail, folded again by a click on it or Esc', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: ['# Heading\n\n' + bullets(4)]})], 40);
  try {
    assert.equal(f.row('row 4'), -1);
    await f.click(8, f.row('Techne · '));
    const r = f.row('Techne · ');
    assert.match(f.output.lines[r]!, /Send now\s*$/u, 'the open row keeps Send now');
    assert.ok(f.row('Heading') > r && f.row('row 4') > f.row('Heading'), 'the body unfolds under its row');
    assert.match(f.output.lines[f.row('row 4')]!, /^│ /u, 'each body line hangs on the sender\'s rail');
    assert.equal(f.row('╭─'), -1, 'no separate panel');
    await f.click(8, f.row('row 2'));
    assert.equal(f.row('row 4'), -1, 'a click on the body folds it, as in the timeline');
    assert.match(f.output.lines[f.row('Techne · ')]!, /Send now\s*$/u);
    await f.click(8, f.row('Techne · '));
    await f.key('\x1b'); await new Promise(resolve => setTimeout(resolve, 80)); await f.flush();
    assert.equal(f.row('row 4'), -1, 'Esc folds every open row');
  } finally {await f.close();}
});

test('a queued message unfolds to its full text and keeps Send now and Edit on its row', {timeout: 10000}, async () => {
  const f = await fixture([], 30, ['first line of the queued text\nsecond line hidden when folded']);
  try {
    assert.equal(f.output.lines.filter(line => line.includes('second line hidden')).length, 1, 'folded: one flattened row');
    await f.click(6, f.row('first line of the queued text'));
    const r = f.row('Queued · Send now');
    assert.ok(r >= 0 && / ▾\s+Queued/u.test(f.output.lines[r]!), 'the open row ends its text with ▾, before the controls');
    assert.ok(f.output.lines.some((line, index) => index > r && /^│ .*second line hidden when folded/u.test(line)), 'the full text under a rail');
    await f.click(f.output.lines[r]!.indexOf('Send now') + 1, r);
    assert.equal(f.queuedSent.length, 1);
  } finally {await f.close();}
});

test('open rows grow the list to two thirds of the screen at most; it scrolls inside with a thumb, the wheel and the keys; Alt+T folds and unfolds', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: [bullets(60, 'line')]})], 24);
  try {
    await f.key('\x1bt');
    const edge = f.row('─── Inbox'), composer = f.output.lines.findIndex((line, index) => index > edge && line.startsWith('❯'));
    assert.ok(edge >= 0 && composer - edge - 1 <= 16, 'at most two thirds of 24 rows, got ' + (composer - edge - 1));
    assert.ok(f.row('Techne · ') === edge + 1, 'the opened row heads the window');
    assert.ok(f.output.lines.slice(edge + 1, composer).some(line => line.endsWith('┃')), 'a scroll thumb');
    const first = () => f.row('line 1 ');
    assert.ok(first() > edge && f.row('line 60') === -1);
    await f.wheel(false, 10, edge + 3); await f.wheel(false, 10, edge + 3);
    assert.equal(first(), -1, 'the wheel moves down the list');
    for (let i = 0; i < 6; i++) await f.key('\x1b[A');
    assert.ok(first() > 0, 'the arrow keys scroll back up');
    await f.key('\x1b[6~');
    assert.equal(first(), -1, 'Page Down scrolls by a page');
    await f.key('\x1bt');
    assert.equal(f.row('line 3'), -1, 'Alt+T folds it again');
  } finally {await f.close();}
});

test('the open list covers the timeline: the timeline keeps its place instead of moving up, and follows the end again once folded', {timeout: 10000}, async () => {
  const f = await fixture([item('r1', {bodies: [bullets(30, 'report')]})], 30);
  try {
    f.store.message('s', 'logox', 'assistant', bullets(60, 'timeline'), {activityId: 'run'}); await f.flush();
    // The visible viewport shrinks under the list, so its scrollbar thumb can change independently of the text.
    const topRows = () => f.output.lines.slice(2, 4).map(line => line.replace(/[│┃]$/, ''));
    const before = topRows();
    assert.ok(before.every(line => line.includes('timeline ')));
    assert.ok(f.row('timeline 60') >= 0, 'following the end');
    await f.click(8, f.row('Techne · '));
    assert.ok(f.row('report 1 ') >= 0);
    assert.deepEqual(topRows(), before, 'the top of the timeline did not move');
    assert.equal(f.row('timeline 60'), -1, 'its bottom is covered');
    await f.click(8, f.row('Techne · '));
    assert.ok(f.row('timeline 60') >= 0, 'folded: the end shows again');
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
  assert.equal(say([report, note], [roleActivity('logox', 'running'), roleActivity('kalon', 'running')]), "delivered at Logox's next step");
  assert.equal(say([report], [roleActivity('aletheia', 'running')]), 'auto-sends when Aletheia finishes');
  assert.equal(say([report], [roleActivity('aletheia', 'queued'), roleActivity('kalon', 'waiting_input'), roleActivity('techne', 'completed')]), 'auto-sends when Aletheia and Kalon finish');
  assert.equal(say([report], [roleActivity('aletheia', 'running'), roleActivity('kalon', 'running'), roleActivity('techne', 'queued')]), 'auto-sends when Aletheia, Kalon and Techne finish');
  assert.equal(say([report], [roleActivity('aletheia', 'running', 'another-root')]), 'waiting for you to send', 'another plan\'s work does not count');
  assert.equal(say([report], [roleActivity('logox', 'running')]), "delivered at Logox's next step");
  for (const activities of [[roleActivity('logox', 'running'), roleActivity('kalon', 'running')], [roleActivity('kalon', 'running')]]) {
    const status = say([report, note], activities);
    const {edge} = pendingList({entries: pendingEntries([], [report, note]), width: 60, currentView: 'logox', roles: cast,
      hover: null, windowColor: '#88aaff', status, summaries: new Map(), open: new Set()});
    const line = edge!.segments.map(part => part.text).join('');
    assert.ok(line.includes(status) && line.includes('Send all'), line);
  }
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
  const input = {entries, width: 80, currentView: 'logox', roles: cast, hover: null, windowColor: '#88aaff', status: 'x', summaries: new Map<string, string>(), open: new Set<string>()};
  const list = pendingList(input);
  assert.equal(list.edge?.kind, 'edge'); assert.equal(list.lines.length, 6 + 1 + 1, 'six inbox rows, the plain rule and the queued row');
  assert.equal(pendingHeight(list, 30, 20), 6, 'folded: the rule plus five lines');
  assert.equal(pendingHeight(list, 3, 20), 3, 'never more than the room');
  const open = pendingList({...input, open: new Set(['a'])});
  assert.equal(open.lines[1]!.kind, 'body', 'the open row\'s body follows it');
  assert.equal(pendingHeight(open, 30, 20), Math.min(20, open.lines.length + 1), 'open: up to the cap');
  const laid = pendingLayout({...input, open: new Set(['a', 'b', 'c', 'd', 'e', 'f'])}, 30, 8, 0, 'c');
  assert.equal(laid.folded, 6, 'the timeline yields only the folded height');
  assert.equal(laid.window.shown[1]!.entryId, 'c', 'the row just opened heads the window');
  const window = pendingWindow(list, 6, 2);
  assert.equal(window.shown.length, 6); assert.equal(window.shown[0]!.kind, 'edge'); assert.equal(window.scroll, 2);
  assert.ok(pendingWindow(list, 6, 9999).scroll <= pendingWindow(list, 6, 9999).maxScroll);
});

test('a queued row folds like a mailbox row: hover lights the title and shows the mark, a click anywhere on it toggles, open it carries the band; its controls never toggle', () => {
  const entries = pendingEntries([{id: 'q1', time: 1, ownerId: 'logox', text: 'first line of it\nsecond line of it'}], []);
  const base = {entries, width: 80, currentView: 'logox', roles: cast, hover: null as {id: string; control: 'open' | 'send' | 'edit'} | null, windowColor: '#88aaff', status: 'x', summaries: new Map<string, string>(), open: new Set<string>()};
  const text = (line: {segments: readonly {text: string}[]}) => line.segments.map(segment => segment.text).join('');
  const folded = pendingList(base).lines;
  assert.equal(folded.length, 1);
  assert.match(text(folded[0]!), /^❯ first line of it ↵ second line of it\s+Queued · Send now {2}Edit$/u, 'no name, the title flattened, no mark at rest');
  assert.ok(!text(folded[0]!).includes('▸'));
  const title = (line: typeof folded[0]) => line!.segments.find(segment => segment.text.includes('first line'))!;
  const restColor = title(folded[0]!).color;
  const hovered = pendingList({...base, hover: {id: 'q1', control: 'open'}}).lines[0]!;
  assert.match(text(hovered), /^❯ first line of it ↵ second line of it ▸\s+Queued/u, 'hover shows the mark right after the title');
  assert.ok(title(hovered).bold && title(hovered).color !== restColor, 'hover lights the title in colour and weight');
  assert.ok(!hovered.segments.some(segment => segment.bg), 'never a background');
  const open = pendingList({...base, open: new Set(['q1'])}).lines;
  assert.equal(open.length, 3, 'header, two body lines');
  assert.match(text(open[0]!), /▾\s+Queued/u); assert.match(text(open[1]!), /^│ first line of it\s*$/u);
  assert.ok(open.every(line => line.segments.some(segment => segment.bg)), 'every line carries the expanded band');
  assert.deepEqual(open.slice(1).map(line => line.hits), [[{x0: 0, x1: 80, control: 'open', id: 'q1'}], [{x0: 0, x1: 80, control: 'open', id: 'q1'}]], 'a body line toggles at every column');
  const hits = folded[0]!.hits;
  const send = hits.find(hit => hit.control === 'send')!, edit = hits.find(hit => hit.control === 'edit')!;
  assert.ok(send && edit && send.x1 <= edit.x0);
  assert.deepEqual(hits.filter(hit => hit.control === 'open').map(hit => hit.x0), [0, send.x1], 'text, badge and the gap between the controls toggle');
  const covered = Array.from({length: 80}, (_, x) => hits.find(hit => x >= hit.x0 && x < hit.x1)?.control);
  assert.ok(covered.slice(0, send.x0).every(control => control === 'open') && covered[send.x0] === 'send' && covered[edit.x0] === 'edit');
  // Narrow: the controls drop first; the fold mark's two cells stay.
  const narrow = pendingList({...base, width: 12, hover: {id: 'q1', control: 'open'}}).lines[0]!;
  assert.match(text(narrow), / ▸\s*$/u, 'the mark survives the narrow width');
});
