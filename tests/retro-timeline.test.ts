import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {applyThemePreset} from '../src/config/theme-presets.js';
import type {RuntimeSnapshot} from '../src/runtime/contracts.js';
import {formatPeerEnvelope, formatQuestionEnvelope, formatReportEnvelope} from '../src/runtime/envelope.js';
import {messageFrame} from '../src/runtime/message-frame.js';
import {Steps} from '../src/runtime/steps.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {palette} from '../src/config/theme-palette.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {turnHeaderId} from '../src/tui/timeline/fold-id.js';
import {withMargin} from '../src/tui/timeline/message-margin.js';
import {presentedSegments, railCell} from '../src/tui/timeline/row-presentation.js';
import {stickyIndex} from '../src/tui/timeline/timeline-overlay.js';
import type {RowDocument} from '../src/tui/timeline/row-document.js';
import {buildStageDocument, buildStageRows} from '../src/tui/timeline/stage.js';
import {actionAt, type SceneRow} from '../src/tui/timeline/scene.js';

afterEach(() => applyThemePreset('logox'));
const S = 's';
/** One conversation, told step by step the way the runtime records it. */
function story() {
  const store = new RuntimeStore();
  let now = 1_800_000_000_000, calls = 0;
  const tick = () => now += 60_000;
  const say = (ownerId: string, role: 'user' | 'assistant', text: string, more = {}) => store.message(S, ownerId, role, text, {time: tick(), ...more});
  return {store, say,
    human(run: string, text: string) {store.activities.create({sessionId: S, ownerId: 'logox', activityId: run, kind: 'director', status: 'running', title: text, stage: '', detail: '', startedAt: tick()}); say('logox', 'user', text, {activityId: run, inputKind: 'human'});},
    send(from: string, activityId: string, to: string, type: string, message: string) {
      tick(); const steps = new Steps(store, {sessionId: S, ownerId: from, activityId}), id = steps.tool({id: 'c' + ++calls, name: 'SendMessage', arguments: JSON.stringify({to, type, message})});
      steps.finish(id, 'completed'); return id;
    },
    receive(to: string, activityId: string, from: string, type: string, text: string) {
      return say(to, 'user', formatPeerEnvelope({kind: type === 'reply' ? 'reply' : 'message', from}, type === 'ask' ? formatQuestionEnvelope(from, text) : text), {activityId, source: from, inputKind: 'collaboration'});
    },
    dispatch(id: string, ownerId: string, root: string, title: string, more = {}) {
      store.activities.create({sessionId: S, ownerId, activityId: id, kind: 'actor', status: 'running', title, taskTitle: title, stage: '', detail: '', rootActivityId: root, inputKind: 'director', startedAt: tick(), createdAt: now, ...more});
      say(ownerId, 'user', 'Brief of ' + title + '\n\nPlan context:\n1 Task [open] techne  <- your task', {activityId: id, source: 'logox', inputKind: 'director'});
    },
    report(id: string, ownerId: string, run: string, text: string, title?: string) {return say('logox', 'user', formatReportEnvelope({from: ownerId, title: title ?? 'Task', body: text}), {activityId: run, source: ownerId, inputKind: 'collaboration', reportOf: id});},
    end(id: string, status: 'completed' | 'failed' = 'completed') {store.activities.update(S, id, {status, finishedAt: tick(), ...(status === 'failed' ? {detail: 'Failure reason: connection lost'} : {})});}};
}
const text = (rows: readonly SceneRow[]) => rows.map(row => ' '.repeat(row.gutterCols ? 2 : 0) + (row.segments ?? [{text: row.text}]).map(piece => piece.text).join('')).map(line => line.trimEnd());
const lay = (doc: RowDocument) => doc.blocks.map(block => ({id: block.id, rows: block.materialize(100)}));
/** A blank row is numbered by where it was first laid; the document renumbers it by position when it is shown. */
const fields = (value: unknown) => JSON.stringify(value, (key, item) => typeof item === 'function' ? undefined : typeof item === 'string' && /^spacer-\d+$/.test(item) ? 'spacer' : item);
let colds = 0;
/** The same history under a session nobody has drawn yet: no cache, no frozen prefix can help. */
function cold(snapshot: RuntimeSnapshot, folds: Record<string, boolean>): string {
  const name = 'cold' + ++colds, move = <T extends {sessionId: string}>(item: T) => item.sessionId === S ? {...item, sessionId: name} : item;
  const copy = {...snapshot, messages: [...messageFrame(snapshot)].map(move), activities: snapshot.activities.map(move), interactions: snapshot.interactions.map(move)} as RuntimeSnapshot;
  return fields(lay(buildStageDocument(copy, name, 'logox', 100, folds, null)));
}

test('one dispatch is one block; what arrives far from it leaves one row that leads there', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const s = story(); s.human('run', 'Follow my terminal.'); s.say('logox', 'assistant', 'I split this in two.', {activityId: 'run'});
  s.dispatch('a', 'techne', 'run', 'Detect light or dark');
  s.send('techne', 'a', 'logox', 'ask', 'Which one?'); s.receive('logox', 'run', 'techne', 'ask', 'Which one?');
  const near = text(buildStageRows(s.store.getSnapshot(), S, 'logox', 100, {}, null));
  assert.ok(near.some(line => /Which one\?/.test(line)) && !near.some(line => /Received/.test(line)), near.join('\n'));
  s.send('logox', 'run', 'techne', 'reply', 'Both.'); s.receive('techne', 'a', 'logox', 'reply', 'Both.');
  s.say('logox', 'assistant', 'Techne goes on.', {activityId: 'run'}); s.end('a'); const report = s.report('a', 'techne', 'run', 'It works here.');
  const rows = buildStageRows(s.store.getSnapshot(), S, 'logox', 100, {}, null), lines = text(rows);
  assert.equal(lines.filter(line => /It works here/.test(line)).length, 0, 'a closed card keeps the report inside'); assert.equal(lines.filter(line => /Both\./.test(line)).length, 0);
  const mark = rows.find(row => /Received/.test(row.text))!;
  assert.deepEqual([actionAt(mark, 5)?.kind, actionAt(mark, 5)?.value, actionAt(mark, 5)?.openFold], ['jump_message', report, 'a']);
  const doc = buildStageDocument(s.store.getSnapshot(), S, 'logox', 100, {}, null);
  assert.equal(doc.blocks[doc.blockFor(report)!]!.id, 'a', 'the jump finds the block before it was ever laid out');
  const open = buildStageRows(s.store.getSnapshot(), S, 'logox', 100, {a: true}, null), said = text(open);
  for (const words of ['Which one?', 'Both.', 'It works here.', 'Brief of Detect']) assert.equal(said.filter(line => line.includes(words)).length, 1, words + '\n' + said.join('\n'));
  assert.ok(open.some(row => row.messageId === report), 'the target row exists once the block is open');
  assert.ok(rows.concat(open).every(row => !railCell(row).text.includes('│')));
});

test('rework and resumed work stay in the card they continue, each round with its own time and report', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const s = story(), node = {planNode: 'n1', createdAt: undefined}; s.human('run', 'Go.');
  s.dispatch('a', 'techne', 'run', 'Task', {...node, batchId: 'b1'}); s.end('a'); const first = s.report('a', 'techne', 'run', 'First try.');
  s.dispatch('b', 'techne', 'run', 'Task', {...node, batchId: 'b2'}); s.end('b'); const second = s.report('b', 'techne', 'run', 'Second try.');
  s.dispatch('c', 'techne', 'run', 'Task', {resumeTaskId: 'b'}); s.dispatch('d', 'techne', 'run', 'Another task', {planNode: 'n2'});
  const snapshot = s.store.getSnapshot(), rows = buildStageRows(snapshot, S, 'logox', 100, {}, null), lines = text(rows);
  assert.equal(lines.filter(line => /Techne\s+Task\b/.test(line)).length, 1, lines.join('\n')); assert.equal(lines.filter(line => /Techne\s+Another task/.test(line)).length, 1);
  const from = lines.findIndex(line => /Techne\s+Task\b/.test(line)), card = lines.slice(from + 1, from + 6).map(line => line.trim());
  assert.match(card[0]!, /^⎿ Worked for .* · \d\d:\d\d · First try\.$/); assert.match(card[1]!, /^⎿ Logox · \d\d:\d\d · Brief of Task$/);
  assert.match(card[2]!, /· Second try\.$/); assert.match(card[3]!, /^⎿ Logox/); assert.match(card[4]!, /^⎿ Working since/);
  for (const [index, id] of [[1, first], [3, second]] as const) {const link = rows[from + index]!; assert.equal(actionAt(link, link.hover!.startCol)?.value, id);}
  const open = text(buildStageRows(snapshot, S, 'logox', 100, {a: true}, null));
  for (const words of ['First try.', 'Second try.']) assert.equal(open.filter(line => line.includes(words)).length, 1, words);
  assert.ok(!open.some(line => line.includes('Plan context')), 'what was added for the model is not shown');
  assert.equal(open.filter(line => line.includes('Brief of Task')).length, 3, 'the brief and both later ones');
  applyThemePreset('logox');
  assert.equal(text(buildStageRows(snapshot, S, 'logox', 100, {}, null)).filter(line => /Techne/.test(line) && /\bTask\b/.test(line)).length >= 3, true, 'Classic keeps a card for each round');
});

test('rework sent in a later turn of the person goes back to the first card; work without a link starts its own', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const s = story(), snapshots: RuntimeSnapshot[] = []; let doc: RowDocument | undefined;
  const look = () => {const snapshot = s.store.getSnapshot(); snapshots.push(snapshot); doc = buildStageDocument(snapshot, S, 'logox', 100, {}, null, undefined, undefined, undefined, doc); return doc;};
  s.human('run', 'Go.'); s.dispatch('a', 'techne', 'run', 'Task', {planNode: 'n1', batchId: 'b1'}); s.end('a'); s.report('a', 'techne', 'run', 'x', 'First title'); s.end('run'); look();
  s.human('run2', 'It is not right yet.'); look();
  s.dispatch('b', 'techne', 'run', 'Task', {planNode: 'n1', batchId: 'b2'}); look(); s.end('b'); s.report('b', 'techne', 'run2', 'y', 'Second title');
  s.dispatch('c', 'techne', 'run2', 'Task', {planNode: 'n1', batchId: 'b3'});
  const lines = look().blocks.flatMap(block => text(block.materialize(100) as SceneRow[]));
  assert.equal(fields(lay(doc!)), cold(snapshots.at(-1)!, {}));
  assert.ok(lines.findIndex(line => /⎿.*Second title/.test(line)) < lines.findIndex(line => /not right yet/.test(line)), lines.join('\n'));
  assert.equal(lines.filter(line => /Techne\s+Task\b/.test(line) && !/Received/.test(line)).length, 2, 'the same name alone joins nothing');
});

test('two tasks given to one plan node at once are two cards', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const s = story(); s.human('run', 'Go.'); s.dispatch('a', 'techne', 'run', 'Task one', {planNode: 'n1', batchId: 'b1'}); s.dispatch('b', 'techne', 'run', 'Task two', {planNode: 'n1', batchId: 'b1'}); s.end('a'); s.end('b');
  const lines = text(buildStageRows(s.store.getSnapshot(), S, 'logox', 100, {}, null));
  for (const name of ['one', 'two']) assert.equal(lines.filter(line => line.includes('Task ' + name)).length, 1, lines.join('\n'));
});

test('switching the family and back redraws the same history in each style', () => {
  const s = story(); s.human('run', 'Go.'); s.dispatch('a', 'techne', 'run', 'Task'); s.end('a'); s.report('a', 'techne', 'run', 'Finished it.');
  applyThemePreset('moonlight', 'retro-modern'); let doc = buildStageDocument(s.store.getSnapshot(), S, 'logox', 100, {}, null); const retro = fields(lay(doc));
  applyThemePreset('logox'); doc = buildStageDocument(s.store.getSnapshot(), S, 'logox', 100, {}, null, undefined, undefined, undefined, doc); assert.notEqual(fields(lay(doc)), retro);
  applyThemePreset('moonlight', 'retro-modern'); doc = buildStageDocument(s.store.getSnapshot(), S, 'logox', 100, {}, null, undefined, undefined, undefined, doc); assert.equal(fields(lay(doc)), retro);
});

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) test(`reading on gives the same blocks as reading again (story ${seed})`, () => {
  applyThemePreset('moonlight', 'retro-modern');
  let state = seed * 7919; const pick = (n: number) => (state = (state * 48271) % 2147483647) % n;
  const s = story(), people = ['techne', 'kalon', 'aletheia'], words = ['Go on.', 'Which one?', 'Half way.', 'Done.'];
  const live: {id: string; who: string; node: string}[] = [], done: {id: string; who: string; node: string}[] = [], undelivered: (() => void)[] = []; let run = 'run0', runs = 0, tasks = 0;
  const folds: Record<string, boolean> = {}; let doc: RowDocument | undefined;
  s.human(run, 'Start.');
  for (let step = 0; step < 90; step++) {
    const kind = pick(12), job = live[pick(live.length || 1)], say = words[pick(4)]!, type = ['inform', 'ask', 'reply'][pick(3)]!;
    if (kind === 0) {s.end(run); run = 'run' + ++runs; s.human(run, 'Next ' + runs);}
    else if (kind <= 2 && live.length < 3) {const who = people[pick(3)]!, id = 't' + ++tasks, node = 'n' + pick(3), prior = done.find(item => item.who === who);
      s.dispatch(id, who, pick(2) ? 'run0' : run, 'Task ' + id, {planNode: node, batchId: 'b' + Math.floor(tasks / 2), ...(prior && pick(3) === 0 ? {resumeTaskId: prior.id} : {})}); live.push({id, who, node});}
    else if (kind <= 5 && job) {s.send(job.who, job.id, 'logox', type, say); const at = run; undelivered.push(() => s.receive('logox', at, job.who, type, say));}
    else if (kind <= 7 && job) {s.send('logox', run, job.who, type, say); undelivered.push(() => s.receive(job.who, job.id, 'logox', type, say));}
    else if (kind <= 9 && undelivered.length) undelivered.splice(pick(undelivered.length), 1)[0]!();
    else if (kind === 10 && job) {live.splice(live.indexOf(job), 1); s.end(job.id, pick(4) ? 'completed' : 'failed'); done.push(job);}
    else if (done.length && pick(2)) {const old = done.splice(pick(done.length), 1)[0]!; s.report(old.id, old.who, run, 'Report of ' + old.id);}
    else if (tasks && pick(2)) {const id = 't' + (1 + pick(tasks)); folds[id] = !folds[id];}
    else s.say('logox', 'assistant', 'Thinking aloud ' + step, {activityId: run});
    const snapshot = s.store.getSnapshot();
    doc = buildStageDocument(snapshot, S, 'logox', 100, {...folds}, null, undefined, undefined, undefined, doc);
    const warm = fields(lay(doc)), again = cold(snapshot, {...folds});
    if (warm !== again) {const a = JSON.parse(warm) as {id: string; rows: SceneRow[]}[], b = JSON.parse(again) as typeof a, n = a.findIndex((block, i) => fields(block) !== fields(b[i]));
      assert.fail(`step ${step}, kind ${kind}, block ${a[n]?.id} / ${b[n]?.id}\n${text(a[n]?.rows ?? []).join('\n')}\n---\n${text(b[n]?.rows ?? []).join('\n')}`);}
  }
});

test('the person speaks without a name row: pinned words, message buttons and the jump all find the block', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const s = story(), prompt = 'Let the start page follow my terminal, and keep a theme that was picked by hand. '.repeat(3).trim();
  s.human('run', prompt); s.dispatch('a', 'techne', 'run', 'Task');
  for (let i = 0; i < 12; i++) s.say('logox', 'assistant', 'Paragraph ' + i, {activityId: 'run'});
  const doc = buildStageDocument(s.store.getSnapshot(), S, 'logox', 100, {}, null), rows = doc.blocks.flatMap((_, i) => doc.blockRows(i) as SceneRow[]);
  const lines = text(rows), id = s.store.getSnapshot().messages.find(message => message.role === 'user')!.id;
  assert.ok(!lines.some(line => /^\s*(You|Logox)\b/.test(line)), lines.join('\n'));
  assert.equal(rows[0]!.railGlyph, '❯'); assert.equal(rows[0]!.messageId, id);
  assert.equal(doc.blockFor(id), 0); assert.equal(doc.blockFor(turnHeaderId(id)), 0);
  assert.ok(lines.some(line => /Waiting on Techne · Task/.test(line)), 'the newest round says what it waits for');
  // Two blank rows never meet, and no blank row opens the window.
  assert.ok(lines.every((line, i) => line.trim() || i > 0 && lines[i - 1]!.trim()), lines.join('\n'));
  assert.equal(stickyIndex(doc, 1), -1, 'words still in view are not pinned'); assert.equal(stickyIndex(doc, 12), 0);
  const shown = withMargin(rows[0]!, 100, {id}, palette.user, true), cells = presentedSegments(shown, 0, null);
  assert.deepEqual(shown.buttons?.map(button => button.verb), ['Copy', 'Quote', 'Rewind']);
  assert.ok(cells.map(piece => piece.text).join('').startsWith(rows[0]!.text.trimEnd()), 'the buttons cover no word');
  assert.equal(cells.reduce((cols, piece) => cols + displayWidth(piece.text), 0), 98); assert.ok(cells.every(piece => piece.bg), 'the band runs on under the buttons');
});

test('an open card shows the calls of each round between its words, once, and nothing the ledger already says', () => {
  applyThemePreset('moonlight', 'retro-modern');
  const s = story(); s.human('run', 'Go.'); s.dispatch('a', 'techne', 'run', 'Task');
  const read = (activityId: string, path: string) => {
    const steps = new Steps(s.store, {sessionId: S, ownerId: 'techne', activityId}), id = steps.tool({id: 'r' + path, name: 'Read', arguments: JSON.stringify({file_path: path})});
    steps.finish(id, 'completed'); return id;
  };
  const now = Date.now; let clock = 1_800_000_000_000 + 4.5 * 60_000; Date.now = () => clock;
  try {
    read('a', 'one.ts'); clock += 1000; read('a', 'two.ts');
    s.say('techne', 'assistant', 'Both files are fine.', {activityId: 'a'});
    s.end('a'); s.report('a', 'techne', 'run', 'Both files are fine.', 'Two files read');
  } finally {Date.now = now;}
  const closed = text(buildStageRows(s.store.getSnapshot(), S, 'logox', 100, {}, null)), open = text(buildStageRows(s.store.getSnapshot(), S, 'logox', 100, {a: true}, null));
  assert.ok(!closed.some(row => row.includes('2 reads')));
  const work = open.findIndex(row => /▪ 2 reads/.test(row)); assert.ok(work > 0, open.join('\n'));
  assert.ok(work > open.findIndex(row => /Brief ·/.test(row)) && work < open.findIndex(row => /Worked for/.test(row)));
  assert.equal(open.filter(row => row.includes('Both files are fine.')).length, 1);
});
