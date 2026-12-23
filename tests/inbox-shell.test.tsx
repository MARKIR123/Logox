import assert from 'node:assert/strict';
import test from 'node:test';
import {cast} from '../src/actors/ensemble.js';
import {classicInboxShell, inboxModel, pendingEntries, pendingHitAt, pendingLayout, pendingList, type InboxModel, type InboxShell} from '../src/tui/input/pending-list.js';

const entries = pendingEntries([
  {id: 'next', time: 4, ownerId: 'logox', text: 'later'},
  {id: 'draft', time: 2, ownerId: 'kalon', text: 'keep\nthis', restored: true},
], ['b', 'a'].map((id, index) => ({id, kind: 'report', title: 'Task ' + id, from: 'techne', ownerId: 'logox', time: 3 - index * 2,
  entries: [{id, body: 'Body ' + id, time: 3 - index * 2}]})));
const input = {entries, currentView: 'logox', status: 'waiting for you to send', summaries: new Map([['a', {uses: 3, elapsed: 16000}]]),
  open: new Set(['a']), roles: cast, width: 100, windowColor: '#345678', hover: null};

test('inbox facts preserve chronology, raw counts, target and available actions without presentation', () => {
  const model = inboxModel(input);
  assert.deepEqual(entries.map(row => row.id), ['a', 'draft', 'b', 'next']);
  assert.deepEqual(model.inbox.map(row => row.id), ['a', 'b']);
  assert.deepEqual(model.queued.map(row => row.id), ['draft', 'next']);
  assert.deepEqual(model.inbox[0], {id: 'a', time: 1, kind: 'report', title: 'Task a', from: 'techne', ownerId: 'logox',
    body: 'Body a', expanded: true, actions: ['open', 'send'], stats: {uses: 3, elapsed: 16000}});
  assert.deepEqual(model.queued[0], {id: 'draft', time: 2, kind: 'queued', ownerId: 'kalon', restored: true, targetId: 'kalon',
    body: 'keep\nthis', expanded: false, actions: ['open', 'send', 'edit']});
  assert.equal(model.queued[1]?.targetId, undefined);
  assert.ok(model.sendAll && model.opened);
  assert.equal(inboxModel({...input, entries: entries.slice(0, 2)}).sendAll, false);
  assert.deepEqual(Object.keys(model).sort(), ['inbox', 'opened', 'ownerId', 'queued', 'sendAll', 'status']);
});

test('replacement shell supplies its own hit regions but shares reveal, scrolling and resize', () => {
  const widths: number[] = [], facts: InboxModel[] = [];
  const probe: InboxShell = (model, paint) => {
    widths.push(paint.width); facts.push(model);
    return {edge: undefined, lines: [...model.inbox, ...model.queued].map(row => ({kind: 'row', entryId: row.id,
      segments: [{text: row.id, color: paint.windowColor}], hits: [{id: row.id, x0: 1, x1: 3, control: 'send'}]}))};
  };
  const {window} = pendingLayout(input, 2, 2, 0, 'b', probe);
  assert.deepEqual(widths, [100, 99]);
  assert.equal(facts[0], facts[1]);
  assert.deepEqual(window.shown.map(line => line.entryId), ['b', 'draft']);
  assert.equal(window.scroll, 1);
  assert.equal(pendingHitAt(window.shown[0], 1)?.id, 'b');
  assert.equal(pendingHitAt(window.shown[0], 3), undefined);
  assert.equal(pendingLayout(input, 2, 2, 999, undefined, probe).window.shown[0]?.entryId, 'a');
});

test('Classic renders report metrics and hides only the controls that do not fit', () => {
  const wide = pendingList(input, classicInboxShell);
  assert.match(wide.lines[0]!.segments.map(part => part.text).join(''), /3 tool uses · 16s/);
  assert.ok(wide.edge?.hits.some(hit => hit.control === 'sendAll'));
  const narrow = pendingList({...input, width: 12});
  assert.deepEqual(narrow.edge?.hits, []);
  assert.deepEqual(narrow.lines[0]?.hits.map(hit => hit.control), ['open']);
  assert.equal(pendingHitAt(narrow.lines[0], 11)?.id, 'a');
});
