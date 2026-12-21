import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {
  formatEventHeader, formatPeerEnvelope, formatQuestionEnvelope, formatReportEnvelope,
  isEchoedEnvelope, isReportEnvelope, isWakeBatch, parseEventHeader, parseInformEnvelope, parsePeerEnvelope,
  parseTeamEnvelope, parseWakeEnvelope, peerEnvelopeSummary, splitEvents, stripEventHeader,
} from '../src/runtime/envelope.js';
import {foldStickyIndex} from '../src/tui/timeline/timeline-overlay.js';
import {actionAt, createBuilder} from '../src/tui/timeline/scene.js';
import {isShortMessage, pushPeerMessage} from '../src/tui/timeline/peer-message.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {bandActive} from '../src/tui/timeline/row-presentation.js';
import {cast} from '../src/actors/ensemble.js';

test('short messages use display columns, even on a very wide terminal', () => {
  assert.ok(isShortMessage('界'.repeat(40), 220));
  assert.equal(isShortMessage('界'.repeat(41), 220), false);
  assert.equal(isShortMessage('界'.repeat(21), 20), false);
  for (const body of ['one\ntwo', '# Heading', '| a |', '`code`', '~~~js']) assert.equal(isShortMessage(body, 100), false);
});

const QUESTION = '[Question for you. Answer with SendMessage type "reply" to techne once you can, and before you finish.]';

test('reply is a delivery kind, not an instruction inferred from the body', () => {
  const reply = '[Reply from techne · Palette]\n' + QUESTION + '\nWarm';
  const wake = '[Event help:1; help; source techne]\n' + reply;
  for (const peer of [parsePeerEnvelope(reply), parseWakeEnvelope(wake)]) {
    assert.equal(peer.reply, true);
    assert.equal(peer.ask, false);
    assert.equal(peer.body, QUESTION + '\nWarm');
    assert.equal(peer.summary, 'Palette');
  }
  assert.equal(parseInformEnvelope(reply).body, QUESTION + '\nWarm');
  assert.equal(peerEnvelopeSummary(reply), 'Palette');
  assert.ok(isEchoedEnvelope(reply));
  assert.equal(parsePeerEnvelope('[Message from techne]\n' + reply).reply, undefined);
});

test('collaboration envelope formatting pins the model input and display report bytes', () => {
  assert.equal(formatPeerEnvelope({kind: 'message', from: 'techne'}, 'Keep the spaces.  '), '[Message from techne]\nKeep the spaces.  ');
  assert.equal(formatPeerEnvelope({kind: 'message', from: 'techne', summary: 'Rig'}, 'Ready.'), '[Message from techne · Rig]\nReady.');
  assert.equal(formatPeerEnvelope({kind: 'broadcast', from: 'logox', summary: 'Freeze'}, 'Wait.'), '[Broadcast from logox · Freeze]\nWait.');
  assert.equal(formatPeerEnvelope({kind: 'interrupt', from: 'kalon'}, 'Stop.'), '[Interrupt from kalon]\nStop.');
  assert.equal(formatQuestionEnvelope('techne', 'Warm or cold?'),
    '[Question for you. Answer with SendMessage type "reply" to techne once you can, and before you finish.]\nWarm or cold?');
  assert.equal(formatReportEnvelope({from: 'kalon', title: 'Art]\r\n ready', body: 'Done.'}), '[Report from kalon · Art ready]\nDone.');
  assert.equal(formatReportEnvelope({from: 'kalon', title: '', body: ''}), '[Report from kalon]\n');
  assert.equal(formatEventHeader({id: 'e1', kind: 'help', source: 'techne', sourceActivityId: 'a1', rootActivityId: 'r1'}),
    '[Event e1; help; source techne; activity a1; root r1]');
  assert.equal(formatEventHeader({id: 'e1', kind: 'collaboration', source: 'techne'}),
    '[Event e1; collaboration; source techne; activity unspecified; root unspecified]');
});

test('formatted peer, question, report and event data round-trip', () => {
  const body = 'First paragraph.\n\nSecond paragraph.';
  for (const kind of ['message', 'broadcast', 'interrupt'] as const) {
    const text = formatPeerEnvelope({kind, from: 'techne', summary: 'Palette'}, formatQuestionEnvelope('techne', body));
    assert.deepEqual(parsePeerEnvelope(text), {from: 'techne', summary: 'Palette', broadcast: kind === 'broadcast', interrupt: kind === 'interrupt',
      ask: true, report: false, body});
  }
  const report = formatReportEnvelope({from: 'techne', title: 'Rig', body});
  assert.ok(isReportEnvelope(report));
  assert.deepEqual(parsePeerEnvelope(report), {from: 'techne', summary: 'Rig', broadcast: false, interrupt: false, ask: false, report: true, body});
  const first = {id: 'e1', kind: 'collaboration', source: 'techne', rootActivityId: 'r1'}, second = {id: 'e2', kind: 'help', source: 'kalon'};
  const firstHeader = formatEventHeader(first), secondHeader = formatEventHeader(second);
  assert.deepEqual(parseEventHeader(firstHeader), first);
  assert.deepEqual(parseEventHeader(secondHeader), second);
  const message = formatPeerEnvelope({kind: 'message', from: 'techne'}, formatQuestionEnvelope('techne', body));
  const event1 = firstHeader + '\n' + message, event2 = secondHeader + '\nReport label\n' + body;
  assert.deepEqual(splitEvents('Lead-in\n\n' + event1 + '\n\n' + event2), [event1, event2]);
  assert.equal(stripEventHeader(event1), message);
  assert.equal(parseWakeEnvelope(event1).ask, true);
  assert.deepEqual(parseTeamEnvelope(event2), {from: 'kalon', title: 'Report label', body});
});

test('envelope readers share one grammar: the team feed reads a broadcast heading like a message one', () => {
  const broadcast = formatPeerEnvelope({kind: 'broadcast', from: 'techne', summary: 'Heads up'}, 'Later.');
  assert.equal(peerEnvelopeSummary(broadcast), 'Heads up');
  assert.deepEqual(parseTeamEnvelope(broadcast), {from: 'techne', title: 'Heads up', body: 'Later.'});
  assert.equal(parseInformEnvelope('[Message from techne] Same-line body').body, 'Same-line body');
  assert.equal(parsePeerEnvelope('[Message from techne] Same-line body').from, undefined);
  const bareEvent = '[Event no source]';
  assert.equal(isWakeBatch(bareEvent), true);
  assert.deepEqual(splitEvents(bareEvent), []);
  assert.equal(stripEventHeader(bareEvent + '\nLater.'), 'Later.');
  assert.ok(isEchoedEnvelope('goal:[message from techne'));
  assert.equal(isEchoedEnvelope(broadcast), false);
});

test('report receipts drop orphan tool tags and retain the answer and literal examples', () => {
  const report = (body: string) => parsePeerEnvelope('[Report from kalon · Art]\n' + body).body;
  assert.equal(report('  </parameter>\n</invoke>'), 'No report text was provided.');
  assert.equal(report('Art delivered.\n</parameter>\n</invoke>'), 'Art delivered.');
  assert.equal(report('```xml\n</invoke>\n```'), '```xml\n</invoke>\n```');
  assert.equal(parsePeerEnvelope('[Message from kalon]\n</invoke>').body, '</invoke>');
});

test('parsePeerEnvelope reads the envelope lines and leaves the text', () => {
  assert.deepEqual(parsePeerEnvelope('[Message from techne · Shell ready]\nindex.html is on disk.'),
    {from: 'techne', summary: 'Shell ready', broadcast: false, ask: false, interrupt: false, report: false, body: 'index.html is on disk.'});
  assert.deepEqual(parsePeerEnvelope('[Broadcast from Logox]\r\nStop touching src/a.ts.\r\n'),
    {from: 'logox', broadcast: true, ask: false, interrupt: false, report: false, body: 'Stop touching src/a.ts.'});
  const ask = parsePeerEnvelope(`[Message from techne · Palette?]\n${QUESTION}\nWarm or cold?\n\nSecond paragraph.`);
  assert.equal(ask.ask, true);
  assert.equal(ask.summary, 'Palette?');
  assert.equal(ask.body, 'Warm or cold?\n\nSecond paragraph.');
  assert.equal(parsePeerEnvelope('[Interrupt from logox]\nStop now.').interrupt, true);
  assert.deepEqual(parsePeerEnvelope('plain text, no envelope'), {broadcast: false, ask: false, interrupt: false, report: false, body: 'plain text, no envelope'});
  assert.equal(parsePeerEnvelope(`${QUESTION}\nBare question`).ask, true);
  // Brackets inside the text are not an envelope.
  assert.equal(parsePeerEnvelope('[Message from kalon]\n[Message from techne]\nquoted').body, '[Message from techne]\nquoted');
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

test('an incoming message is a chat message: sender rail and glyph, `Sender → Recipient` header; a short one reads whole, no fold, without envelope lines', () => {
  const f = window(`[Message from techne · Shell ready]\n${QUESTION}\nIs the **art** ready?`);
  const rows = f.rows();
  const header = rows.find(row => row.messageId === f.id)!;
  assert.equal((header.displayText ?? header.text).trimEnd(), `${cast.techne!.name} → ${cast.kalon!.name} · ask · Shell ready`);
  assert.equal(header.action, undefined, 'nothing to open');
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
  assert.equal((header.displayText ?? header.text).trimEnd(), 'Logox → all · Freeze');
  const i = window('[Message from logox · Switch]\nUse the new palette.', {source: 'logox', inputKind: 'collaboration_interrupt'});
  assert.equal((i.rows().find(row => row.messageId === i.id)!.displayText ?? '').trimEnd(), 'Logox → Kalon · interrupt · Switch');
});

test('a long peer message folds to its header and a faint lead-in row (title, no `more lines`); the fold mark shows only on hover, open shows `▾`, tints every row and the header pins while it is read', () => {
  const lines = Array.from({length: 20}, (_, index) => `line ${index + 1}`).join('\n\n');
  const f = window(`[Message from techne]\n${lines}`);
  const folded = f.rows();
  const bodyRows = (rows: typeof folded) => rows.filter(row => row.messageId === f.id + '-body');
  assert.equal(bodyRows(folded).length, 0);
  assert.equal(folded.some(row => row.messageId === f.id + '-more'), false, 'no `more lines` row');
  assert.doesNotMatch(plain(folded).join('\n'), /more lines|show less|[▸▾]\s*$/mu);
  const header = folded.find(row => row.messageId === f.id)!;
  assert.match((header.displayText ?? header.text).trimEnd(), /^Techne → Kalon · line 1$/u, 'title is the first non-empty body line');
  const lead = folded[folded.indexOf(header) + 1]!;
  assert.equal(lead.messageId, f.id + '-lead');
  assert.equal(lead.text.trim(), 'line 2 …', 'the lead-in says how it goes on, and that there is more');
  const action = {kind: 'toggle_fold', foldId: f.id + '-more'};
  assert.deepEqual(header.action, action);
  assert.deepEqual(actionAt(lead, lead.gutterCols), action, 'the lead-in opens it too');
  assert.deepEqual(header.hover, {foldId: f.id + '-more', startCol: header.gutterCols, endCol: header.gutterCols + 'Techne → Kalon · line 1'.length + 2}, 'the header answers up to its fold mark');
  assert.ok(header.band && !header.band.open, 'the band is declared but not standing while folded');
  assert.equal((header as {foldHead?: string}).foldHead, undefined);
  const open = f.rows({[f.id + '-more']: true});
  assert.equal(bodyRows(open).length > 12, true);
  assert.doesNotMatch(plain(open).join('\n'), /show less|more lines/u);
  assert.match((open.find(row => row.messageId === f.id)!.displayText ?? '').trimEnd(), /^Techne → Kalon · line 1 ▾$/u, 'open: the mark ends the header');
  const block = open.slice(open.findIndex(row => row.messageId === f.id), open.findIndex(row => row.messageId === f.id) + 1 + bodyRows(open).length);
  assert.ok(block.every(row => row.band?.open), 'every row of an open block keeps the tint');
  assert.ok(block.slice(1).filter(row => row.text.trim()).every(row => actionAt(row, row.gutterCols)?.foldId === f.id + '-more'), 'the open body closes the message');
  assert.ok(block.slice(1).every(row => actionAt(row, row.band!.to - 1)?.foldId === f.id + '-more'), 'its blank tint closes it');
  const openHeader = open.find(row => row.messageId === f.id)!;
  assert.equal((openHeader as {foldHead?: string}).foldHead, f.id + '-more');
  const at = open.indexOf(openHeader);
  assert.equal(foldStickyIndex(open, at + 3), at, 'reading the body pins its header');
  assert.equal(foldStickyIndex(open, at), -1, 'not while the header is in view');
  assert.equal(foldStickyIndex(open, open.length), -1, 'not once the body is past');
  const hovered = f.rows({}, f.id + '-more');
  assert.ok(hovered.length === folded.length);
  const lit = hovered.find(row => row.messageId === f.id)!;
  assert.match((lit.displayText ?? lit.text).trimEnd(), /^Techne → Kalon · line 1 ▸$/u, 'hovered and folded: the mark shows');
  assert.equal((lit.displayText ?? lit.text).length, (header.displayText ?? header.text).length, 'its cells are reserved: nothing moves');
  assert.ok(!bandActive(lit, true), 'hovering never paints the band');
  assert.ok(lit.segments!.every(segment => segment.bg === undefined), 'nor any segment background');
});

test('a short peer message is read where it lands: header and body, no control', () => {
  const f = window('[Message from techne]\nDone.');
  const rows = f.rows();
  const header = rows.find(row => row.messageId === f.id)!;
  assert.equal(plain([header])[0], 'Techne → Kalon');
  assert.equal(header.action, undefined);
  assert.deepEqual(plain(rows.filter(row => row.messageId === f.id + '-body')), ['Done.']);
});

test('inside a card (nested frame) a peer message draws its own rail: sender glyph before the header, a bar beside the body of an opened block, the outer gutter untouched', async () => {
  const {createBuilder} = await import('../src/tui/timeline/scene.js');
  const {pushPeerMessage} = await import('../src/tui/timeline/peer-message.js');
  const builder = createBuilder(80, null, cast);
  const frame = {leftSegments: [{text: '│ ', color: '#888888'}], rightSegments: [], leftCols: 2, rightCols: 0, innerWidth: 70, nested: true};
  pushPeerMessage(builder, {id: 'm1', from: 'techne', tags: [], summary: 'Rig contract', body: 'line one\nline two', expanded: true, frame, roles: cast});
  const [header, ...body] = builder.rows;
  const glyph = cast.techne!.symbol;
  assert.equal(header!.railGlyph, undefined, 'the timeline gutter keeps the card rail');
  assert.ok(header!.segments!.map(segment => segment.text).join('').includes(glyph + (glyph.length > 1 ? '' : '')), 'sender glyph sits inside the frame');
  assert.ok(body.length >= 2 && body.every(row => (row.segments ?? []).some(segment => segment.text === '│ ' && segment.color !== '#888888')), 'body rows carry the sender bar');
});

test('a restored message keeps its ledger `[Event …]` line; the parser drops it before the envelope', () => {
  const peer = parsePeerEnvelope('[Event 66b6; collaboration; source techne; activity unspecified; root unspecified]\n[Message from techne · Rig contract]\nThe body.');
  assert.equal(peer.from, 'techne');
  assert.equal(peer.summary, 'Rig contract');
  assert.equal(peer.body, 'The body.');
});

test('in the Director window a released report is a receipt: it stands apart like the person\'s message, and Logox says its name again after it', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'run', ownerId: 'logox', kind: 'director', title: 'run', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'logox', 'user', 'Build the pelican.', {activityId: 'run', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'Dispatching the team.', {activityId: 'run'});
  store.activities.create({sessionId: 's', activityId: 'ka', ownerId: 'kalon', kind: 'actor', title: 'Static art', taskTitle: 'Static art', status: 'completed', stage: 'x', detail: '', inputKind: 'director', rootActivityId: 'run'});
  const report = store.message('s', 'logox', 'user', '[Report from kalon · Static art]\nThe art is on disk. More follows.\n\n' + Array.from({length: 8}, (_, index) => `art line ${index + 1}`).join('\n\n'),
    {activityId: 'run', inputKind: 'collaboration', source: 'kalon', reportOf: 'ka'});
  store.message('s', 'logox', 'assistant', 'Kalon is done; checking the frames.', {activityId: 'run'});
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 80, {}, null), text = plain(rows);
  const head = text.findIndex(line => line.startsWith(`${cast.kalon!.name} · Report · Static art`));
  assert.ok(head > 0 && text[head - 1] === '', 'a blank row before the report');
  assert.match(text[head]!, /^Kalon · Report · Static art$/u, 'successful reports need no state label');
  assert.equal(text[head + 1]!.trim(), '⎿ The art is on disk.', 'folded: one corner row with its first sentence');
  assert.ok(!rows[head - 1]!.railColor && rows[head - 1]!.tone === 'spacer', 'the blank row between speaker blocks is plain (no rail)');
  assert.equal(text.some(line => line.includes('art line')), false);
  assert.equal(rows[head + 1]!.railColor, cast.kalon!.color, 'the corner row keeps the sender\'s rail, not the window\'s');
  const open = plain(buildStageRows(store.getSnapshot(), 's', 'logox', 80, {[report + '-more']: true}, null));
  const close = open.findIndex(line => line.trim() === '⎿ Go to card');
  assert.ok(close > open.indexOf('art line 8'), 'open: the body reads in place and the corner moves under it');
  const resumed = text.findIndex((line, index) => index > head && line === cast.logox!.name);
  assert.ok(resumed > head && text[resumed - 1] === '', 'a blank row, then Logox\'s name again');
  assert.equal(text[resumed + 1], 'Kalon is done; checking the frames.');
  void report;
});

test('long report titles and facts leave room for the end state and the exact card link', () => {
  for (const width of [40, 80]) {
    const draw = (expanded: boolean) => {
      const builder = createBuilder(width, null);
      pushPeerMessage(builder, {id: 'report', from: 'aletheia', tags: ['report'], summary: '验证'.repeat(40),
        body: 'Details.\n\n'.repeat(20) + 'Final line.', expanded, report: {status: {text: 'Failed', color: 'red'},
          conclusion: 'Details.', facts: '报告'.repeat(40) + '.ts +12 -3', card: 'act'}});
      return builder.rows;
    };
    const folded = draw(false);
    assert.equal(folded.length, 2);
    assert.match(folded[0]!.text, /Failed$/);
    assert.equal(actionAt(folded[1], folded[1]!.gutterCols + 5)?.kind, 'toggle_fold');
    const open = draw(true), last = open.at(-1)!;
    assert.ok(open.some(row => row.text.includes('Final line.')));
    assert.match(last.text.trimEnd(), /Go to card$/);
    const start = last.gutterCols + displayWidth(last.text.split('Go to card')[0]!);
    assert.deepEqual(actionAt(last, start), {kind: 'jump_message', value: 'act'});
    assert.notEqual(actionAt(last, start - 1)?.kind, 'jump_message');
  }
});

test('in the Director window an actor card right after a released report opens with Logox\'s name, never under the report', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'run', ownerId: 'logox', kind: 'director', title: 'run', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'logox', 'user', 'Build the pelican.', {activityId: 'run', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', 'Dispatching the team.', {activityId: 'run'});
  const motion = store.message('s', 'logox', 'user', '[Report from techne · Motion layer]\nThe motion layer is done.', {activityId: 'run', inputKind: 'collaboration', source: 'techne'});
  store.activities.create({sessionId: 's', activityId: 'al', ownerId: 'aletheia', kind: 'actor', title: 'Review', taskTitle: 'Review', status: 'running', stage: 'x', detail: '', inputKind: 'director', rootActivityId: 'run'});
  store.message('s', 'aletheia', 'user', 'Review the frames.', {activityId: 'al', inputKind: 'director', source: 'logox'});
  const text = plain(buildStageRows(store.getSnapshot(), 's', 'logox', 80, {[motion + '-more']: true}, null));
  const body = text.indexOf('The motion layer is done.'), card = text.findIndex(line => !line.startsWith(cast.logox!.name) && line.includes(cast.aletheia!.name) && line.includes('Review'));
  assert.ok(body > 0 && card > body, text.join('\n'));
  assert.deepEqual(text.slice(body + 1, card), ['', cast.logox!.name], 'Logox resumes before the folded card');
});

/** Each visible column of an encoded row with its background (`null`: the canvas, no SGR 48 in force). */
function columnBackgrounds(encoded: string): (string | null)[] {
  const out: (string | null)[] = [];
  let bg: string | null = null;
  for (const part of encoded.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith('\x1b[')) {
      const codes = part.slice(2, -1);
      if (codes === '0' || codes === '') bg = null;
      const m = /48;2;(\d+);(\d+);(\d+)/.exec(codes);
      if (m) bg = '#' + [m[1], m[2], m[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('');
    } else for (const _ of part) out.push(bg);
  }
  return out;
}

test('an open block is one tinted band: at top level from the rail cell to the row end, blank body rows included', async () => {
  const {encodeRow} = await import('../src/tui/terminal/terminal-plane.js');
  const {createBuilder} = await import('../src/tui/timeline/scene.js');
  const {pushPeerMessage} = await import('../src/tui/timeline/peer-message.js');
  const builder = createBuilder(60, null, cast);
  pushPeerMessage(builder, {id: 'band', from: 'kalon', tags: ['report'], summary: 'Fish', body: 'First paragraph.\n\nSecond paragraph.', expanded: true});
  const tint = builder.rows[0]!.band!.color;
  for (const row of builder.rows) {
    const cols = columnBackgrounds(encodeRow(row, 0, null, 60));
    assert.equal(cols.length, 60, 'the band fills the row: ' + JSON.stringify(row.text));
    assert.ok(cols.every(bg => bg === tint), 'every column tinted: ' + JSON.stringify(row.text));
  }
});

test('inside a card the band is the block\'s own columns: the card\'s frame segments and the gutter stay untinted, folded or open; only an open block is tinted, hovering never', async () => {
  const {encodeRow} = await import('../src/tui/terminal/terminal-plane.js');
  const {createBuilder} = await import('../src/tui/timeline/scene.js');
  const {pushPeerMessage} = await import('../src/tui/timeline/peer-message.js');
  const frame = {leftSegments: [{text: '│ ', color: '#888888'}], rightSegments: [{text: ' │', color: '#888888'}], leftCols: 2, rightCols: 2, innerWidth: 66, nested: true};
  for (const expanded of [false, true]) for (const hovered of [false, true]) {
    const builder = createBuilder(72, null, cast);
    pushPeerMessage(builder, {id: 'nb', from: 'kalon', tags: [], summary: 'Art', body: 'Line one.\n\nLine three.', expanded, frame, roles: cast});
    const tint = builder.rows[0]!.band!.color;
    for (const row of builder.rows) {
      const cols = columnBackgrounds(encodeRow(row, 0, null, 72, hovered));
      const lit = expanded; // hovering never tints
      // Gutter rail (2) + left frame segment (2) stay the canvas; the block's 66 columns take the tint; the right frame segment stays the canvas.
      assert.ok(cols.slice(0, 4).every(bg => bg !== tint), 'gutter and card frame untinted: ' + JSON.stringify(row.text));
      assert.ok(cols.slice(4, 70).every(bg => lit ? bg === tint : bg !== tint), (lit ? 'tinted' : 'plain') + ' inside: ' + JSON.stringify(row.text));
      assert.ok(cols.slice(70).every(bg => bg !== tint), 'right card edge untinted: ' + JSON.stringify(row.text));
    }
  }
});

test('actor window: a peer message that arrives before the actor says anything comes before the round header and its thinking row, set apart by blank rows', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'ta', ownerId: 'techne', kind: 'actor', title: 'Motion', status: 'running', stage: 'x', detail: '', inputKind: 'director'});
  store.message('s', 'techne', 'user', 'Build the motion layer.', {activityId: 'ta', inputKind: 'director', source: 'logox'});
  store.message('s', 'techne', 'assistant', 'Planning the rig.', {activityId: 'ta', kind: 'thinking'});
  store.message('s', 'techne', 'user', '[Message from kalon · Art is ready]\nThe art layer is on disk.', {activityId: 'ta', inputKind: 'collaboration', source: 'kalon'});
  store.message('s', 'techne', 'assistant', 'Surveying the file first.', {activityId: 'ta'});
  const rows = buildStageRows(store.getSnapshot(), 's', 'techne', 80, {}, null), text = plain(rows);
  const peer = text.findIndex(line => line.startsWith(cast.kalon!.name + ' → ' + cast.techne!.name + ' · Art is ready'));
  const head = text.findIndex((line, index) => index > peer && line === cast.techne!.name);
  assert.ok(peer > 0 && head > peer, text.join('\n'));
  assert.equal(text[peer - 1], '', 'a blank row before the peer block');
  assert.equal(text[head - 1], '', 'a blank row between the peer block and the round header');
  assert.match(text[head + 1]!, /Thought/, 'the thinking row stays with the round header');
  assert.equal(text.filter(line => line === cast.techne!.name).length, 1, 'one header for the round');
});

test('a hovered peer block lights its header in the sender colour, not the hosting window colour', async () => {
  const {createBuilder} = await import('../src/tui/timeline/scene.js');
  const {pushPeerMessage} = await import('../src/tui/timeline/peer-message.js');
  const {expanderId} = await import('../src/tui/timeline/fold-id.js');
  const {ownerColor} = await import('../src/tui/appearance/actor-style.js');
  const builder = createBuilder(80, expanderId('r1'), cast, '#0000ff');
  pushPeerMessage(builder, {id: 'r1', from: 'kalon', tags: ['report'], summary: 'Art master', body: 'Delivered.', expanded: false, roles: cast});
  const lit = (builder.rows[0]!.segments ?? []).filter(segment => segment.bold && /report|Art master|▸/.test(segment.text));
  assert.ok(lit.some(s => s.text.includes('report')) && lit.some(s => s.text.includes('▸')), 'tags, title and fold mark are lit');
  for (const segment of lit) assert.equal(segment.color, ownerColor('kalon', cast));
});
