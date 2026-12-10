import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {parsePeerMessage} from '../src/tui/timeline/peer-message.js';
import {foldStickyIndex} from '../src/tui/timeline/timeline-overlay.js';
import {cast} from '../src/actors/ensemble.js';

const QUESTION = '[Question for you. Answer with SendMessage type "reply" to techne once you can, and before you finish.]';

test('parsePeerMessage reads the envelope lines and leaves the text', () => {
  assert.deepEqual(parsePeerMessage('[Message from techne · Shell ready]\nindex.html is on disk.'),
    {from: 'techne', summary: 'Shell ready', broadcast: false, ask: false, interrupt: false, report: false, supplements: 0, body: 'index.html is on disk.'});
  assert.deepEqual(parsePeerMessage('[Broadcast from Logox]\r\nStop touching src/a.ts.\r\n'),
    {from: 'logox', broadcast: true, ask: false, interrupt: false, report: false, supplements: 0, body: 'Stop touching src/a.ts.'});
  const ask = parsePeerMessage(`[Message from techne · Palette?]\n${QUESTION}\nWarm or cold?\n\nSecond paragraph.`);
  assert.equal(ask.ask, true);
  assert.equal(ask.summary, 'Palette?');
  assert.equal(ask.body, 'Warm or cold?\n\nSecond paragraph.');
  assert.equal(parsePeerMessage('[Interrupt from logox]\nStop now.').interrupt, true);
  assert.deepEqual(parsePeerMessage('plain text, no envelope'), {broadcast: false, ask: false, interrupt: false, report: false, supplements: 0, body: 'plain text, no envelope'});
  assert.equal(parsePeerMessage(`${QUESTION}\nBare question`).ask, true);
  // Brackets inside the text are not an envelope.
  assert.equal(parsePeerMessage('[Message from kalon]\n[Message from techne]\nquoted').body, '[Message from techne]\nquoted');
});

function window(text: string, extra: {source?: string; inputKind?: 'collaboration' | 'collaboration_interrupt'} = {}) {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'k', ownerId: 'kalon', kind: 'actor', title: 'Art', taskTitle: 'Art', status: 'running', stage: 'x', detail: '', inputKind: 'director'});
  store.message('s', 'kalon', 'user', 'Draw the pelican.', {activityId: 'k', inputKind: 'director', source: 'logox'});
  const id = store.message('s', 'kalon', 'user', text, {activityId: 'k', source: extra.source ?? 'techne', inputKind: extra.inputKind ?? 'collaboration'});
  const rows = (folds: Record<string, boolean> = {}, hovered: string | null = null, width = 80) => buildStageRows(store.getSnapshot(), 's', 'kalon', width, folds, hovered);
  return {store, id, rows};
}
const plain = (rows: readonly {text: string; displayText?: string}[]) => rows.map(row => (row.displayText ?? row.text).trimEnd());

test('an incoming message is a chat message: sender rail and glyph, `Sender` header (no recipient), Markdown body without envelope lines', () => {
  const f = window(`[Message from techne · Shell ready]\n${QUESTION}\nIs the **art** ready?`);
  const rows = f.rows();
  const header = rows.find(row => row.messageId === f.id)!;
  assert.equal((header.displayText ?? header.text).trimEnd(), `${cast.techne!.name} · ask · Shell ready`);
  assert.equal(header.railColor, cast.techne!.color);
  assert.equal(header.railGlyph, cast.techne!.symbol);
  const body = rows.filter(row => row.messageId === f.id + '-body');
  assert.deepEqual(plain(body), ['Is the art ready?']);
  assert.ok(body.every(row => row.railColor === cast.techne!.color));
  assert.ok(!plain(rows).some(line => /\[Message from|\[Question for you|Message from/.test(line)));
  assert.ok(f.store.getSnapshot().messages.some(m => m.text.startsWith('[Message from techne')), 'the ledger text keeps its envelope');
});

test('a broadcast is addressed to all and tagged; an interrupt says so', () => {
  const b = window('[Broadcast from logox · Freeze]\nNo more edits to the shell.', {source: 'logox'});
  const header = b.rows().find(row => row.messageId === b.id)!;
  assert.equal((header.displayText ?? header.text).trimEnd(), 'Logox · broadcast · Freeze');
  const i = window('[Message from logox · Switch]\nUse the new palette.', {source: 'logox', inputKind: 'collaboration_interrupt'});
  assert.equal((i.rows().find(row => row.messageId === i.id)!.displayText ?? '').trimEnd(), 'Logox · interrupt · Switch');
});

test('a long message folds to 12 rows with `… N more lines` and a `▸` header; open it shows it all, ends without `show less`, and the header (`▾`) pins while it is read', () => {
  const lines = Array.from({length: 20}, (_, index) => `line ${index + 1}`).join('\n\n').replace(/\n\n/g, '\n\n');
  const f = window(`[Message from techne]\n${lines}`);
  const folded = f.rows();
  const bodyRows = (rows: typeof folded) => rows.filter(row => row.messageId === f.id + '-body');
  assert.equal(bodyRows(folded).length, 12);
  const more = folded.find(row => row.messageId === f.id + '-more')!;
  assert.match(more.displayText ?? more.text, /… \d+ more lines/);
  assert.deepEqual(more.action, {kind: 'toggle_fold', foldId: f.id + '-more'});
  const header = folded.find(row => row.messageId === f.id)!;
  assert.deepEqual(header.action, {kind: 'toggle_fold', foldId: f.id + '-more'}, 'the header toggles the fold too');
  assert.match((header.displayText ?? header.text).trimEnd(), /^Techne\s+▸$/u, 'the arrow sits at the far right');
  const open = f.rows({[f.id + '-more']: true});
  assert.equal(bodyRows(open).length > 12, true);
  assert.doesNotMatch(plain(open).join('\n'), /show less|more lines/);
  const openHeader = open.find(row => row.messageId === f.id)!;
  assert.match((openHeader.displayText ?? openHeader.text).trimEnd(), /▾$/u);
  assert.equal((openHeader as {foldHead?: string}).foldHead, f.id + '-more');
  const at = open.indexOf(openHeader);
  assert.equal(foldStickyIndex(open, at + 3), at, 'reading the body pins its header');
  assert.equal(foldStickyIndex(open, at), -1, 'not while the header is in view');
  assert.equal(foldStickyIndex(open, open.length), -1, 'not once the body is past');
  const hovered = f.rows({}, f.id + '-more');
  assert.ok(hovered.length === folded.length);
});

test('a short message has no expander and no header action', () => {
  const f = window('[Message from techne]\nDone.');
  const rows = f.rows();
  assert.equal(rows.some(row => row.messageId === f.id + '-more'), false);
  assert.equal(rows.find(row => row.messageId === f.id)!.action, undefined);
});

test('inside a card (nested frame) a peer message draws its own rail: sender glyph before the header, a bar beside the body, the outer gutter untouched', async () => {
  const {createBuilder} = await import('../src/tui/timeline/scene.js');
  const {pushPeerMessage} = await import('../src/tui/timeline/peer-message.js');
  const builder = createBuilder(80, null, cast);
  const frame = {leftSegments: [{text: '│ ', color: '#888888'}], rightSegments: [], leftCols: 2, rightCols: 0, innerWidth: 70, nested: true};
  pushPeerMessage(builder, {id: 'm1', from: 'techne', tags: [], summary: 'Rig contract', body: 'line one\nline two', expanded: false, frame, roles: cast});
  const [header, ...body] = builder.rows;
  const glyph = cast.techne!.symbol;
  assert.equal(header!.railGlyph, undefined, 'the timeline gutter keeps the card rail');
  assert.ok(header!.segments!.map(segment => segment.text).join('').includes(glyph + (glyph.length > 1 ? '' : '')), 'sender glyph sits inside the frame');
  assert.ok(body.length >= 2 && body.every(row => (row.segments ?? []).some(segment => segment.text === '│ ' && segment.color !== '#888888')), 'body rows carry the sender bar');
});

test('a restored message keeps its ledger `[Event …]` line; the parser drops it before the envelope', () => {
  const peer = parsePeerMessage('[Event 66b6; collaboration; source techne; activity unspecified; root unspecified]\n[Message from techne · Rig contract]\nThe body.');
  assert.equal(peer.from, 'techne');
  assert.equal(peer.summary, 'Rig contract');
  assert.equal(peer.body, 'The body.');
});

test('in the Director window a released report stands apart like the person\'s message and Logox says its name again after it', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'run', ownerId: 'logox', kind: 'director', title: 'run', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'logox', 'user', 'Build the pelican.', {activityId: 'run', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'Dispatching the team.', {activityId: 'run'});
  const report = store.message('s', 'logox', 'user', '[Report from kalon · Static art]\n' + Array.from({length: 8}, (_, index) => `art line ${index + 1}`).join('\n\n'),
    {activityId: 'run', inputKind: 'collaboration', source: 'kalon'});
  store.message('s', 'logox', 'assistant', 'Kalon is done; checking the frames.', {activityId: 'run'});
  const text = plain(buildStageRows(store.getSnapshot(), 's', 'logox', 80, {}, null));
  const head = text.findIndex(line => line.startsWith(`${cast.kalon!.name} · report · Static art`));
  assert.ok(head > 0 && text[head - 1] === '', 'a blank row before the report');
  assert.match(text[head]!, /▸$/u, 'a folded report ends its header in `▸`');
  const resumed = text.findIndex((line, index) => index > head && line === cast.logox!.name);
  assert.ok(resumed > head && text[resumed - 1] === '', 'a blank row, then Logox\'s name again');
  assert.equal(text[resumed + 1], 'Kalon is done; checking the frames.');
  void report;
});

test('in the Director window an actor card right after a released report opens with Logox\'s name, never under the report', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'run', ownerId: 'logox', kind: 'director', title: 'run', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'logox', 'user', 'Build the pelican.', {activityId: 'run', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'Dispatching the team.', {activityId: 'run'});
  store.message('s', 'logox', 'user', '[Report from techne · Motion layer]\nThe motion layer is done.', {activityId: 'run', inputKind: 'collaboration', source: 'techne'});
  store.activities.create({sessionId: 's', activityId: 'al', ownerId: 'aletheia', kind: 'actor', title: 'Review', taskTitle: 'Review', status: 'running', stage: 'x', detail: '', inputKind: 'director', rootActivityId: 'run'});
  store.message('s', 'aletheia', 'user', 'Review the frames.', {activityId: 'al', inputKind: 'director', source: 'logox'});
  const text = plain(buildStageRows(store.getSnapshot(), 's', 'logox', 80, {}, null));
  const body = text.indexOf('The motion layer is done.'), card = text.findIndex(line => line.includes(cast.aletheia!.name) && line.includes('Review'));
  assert.ok(body > 0 && card > body, text.join('\n'));
  assert.deepEqual(text.slice(body + 1, card), ['', cast.logox!.name], 'a blank row and Logox\'s name between the report and the card');
});
