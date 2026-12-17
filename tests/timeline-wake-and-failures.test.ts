import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {splitEvents} from '../src/runtime/envelope.js';
import {shortenPaths} from '../src/tools/ui-format.js';
import {toolFixture, rowText} from './tool-fixture.js';

const plain = (rows: readonly {text: string; displayText?: string}[]) => rows.map(row => (row.displayText ?? row.text).replace(/│/g, ' ').trimEnd()).join('\n');

function actorWindow(status: 'failed' | 'cancelled' | 'completed' | 'running') {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  store.activities.create({sessionId: 's', activityId: 'b', ownerId: 'techne', kind: 'actor', title: 'Rig', taskTitle: 'Rig the engine', status, stage: 'x', detail: '', inputKind: 'director'});
  store.message('s', 'techne', 'user', 'Brief for the engine', {activityId: 'b', inputKind: 'director', source: 'logox'});
  store.message('s', 'techne', 'assistant', 'Working on it.', {activityId: 'b'});
  return store;
}

test('a batched wake in an actor window shows one peer card per event, never the human or a raw event header', () => {
  const store = actorWindow('running');
  const text = [
    '[Event 50c09f4f-9683-4d2d-8be6-e5084cd3e29d; collaboration; source kalon; activity unspecified; root unspecified]',
    '[Message from kalon · final: art ready]', 'The art is on disk.', '',
    '[Event 3f1211e5-5090-44ae-b916-6aeb732bbe83; collaboration; source logox; activity unspecified; root unspecified]',
    '[Message from logox · Build unblocked]', 'Skip the rebuild.',
  ].join('\n');
  store.message('s', 'techne', 'user', text, {activityId: 'b', inputKind: 'actor', source: 'coordination'});
  const out = plain(buildStageRows(store.getSnapshot(), 's', 'techne', 120, {}, null));
  assert.ok(!/Kurios|coordination|\[Event|activity unspecified/.test(out), out);
  assert.match(out, /Kalon → Techne · final: art ready/);
  assert.match(out, /Logox → Techne · Build unblocked/);
});

test('splitEvents keeps each event with its header and drops the lead-in', () => {
  const events = splitEvents('Lead-in.\n\n[Event a; report; source kalon; activity x; root y]\nDone.\n\n[Event b; help; source aletheia; activity unspecified; root unspecified]\nStuck.');
  assert.equal(events.length, 2);
  assert.match(events[0]!, /^\[Event a;[^\n]*\]\nDone\.$/);
  assert.match(events[1]!, /^\[Event b;[^\n]*\]\nStuck\.$/);
});

for (const status of ['running', 'failed', 'cancelled', 'completed'] as const) {
  test(`an actor's own window never opens with a card for its own ${status} task`, () => {
    const rows = buildStageRows(actorWindow(status).getSnapshot(), 's', 'techne', 120, {}, null);
    assert.ok(!rows.some(row => row.action?.kind === 'actor_summary'), plain(rows));
    assert.ok(!/^⊞ Techne/m.test(plain(rows)), plain(rows));
  });
}

test('an actor window shows a failed task reason once, before its footer, and a running tool keeps its Stop control', () => {
  const failed = actorWindow('running');
  failed.activities.update('s', 'b', {status: 'failed', detail: 'Failure reason: provider exploded', stage: 'Request failed'});
  const out = plain(buildStageRows(failed.getSnapshot(), 's', 'techne', 120, {}, null));
  assert.equal(out.split('provider exploded').length - 1, 1, out);
  assert.ok(out.indexOf('provider exploded') < out.indexOf('Failed after'), out);
  const running = actorWindow('running');
  const steps = new Steps(running, {sessionId: 's', activityId: 'b', ownerId: 'techne'});
  steps.start(steps.tool({id: 'c9', name: 'Shell', arguments: JSON.stringify({command: 'npm test'})}));
  const rows = buildStageRows(running.getSnapshot(), 's', 'techne', 120, {}, null);
  assert.ok(rows.some(row => row.controls?.some(control => control.action.kind === 'stop_actor')), plain(rows));
});

function editRun(failure: string) {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'Go.', {activityId: 'main', inputKind: 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'main', ownerId: 'logox'});
  const call = (id: string, oldText: string, newText: string, fail?: string) => {
    const step = steps.tool({id, name: 'Edit', arguments: JSON.stringify({file_path: 'art/a.svg', old_string: oldText, new_string: newText})});
    steps.start(step);
    steps.finish(step, fail ? 'failed' : 'completed', 'Edit\n' + (fail ?? 'Edited'), fail ? 'error' : undefined,
      undefined, undefined, fail ? undefined : {file: {kind: 'edit', path: 'art/a.svg', stats: {added: 3, removed: 1}}});
  };
  call('c1', 'a\nb\nc', 'a\nB\nc\nd\ne');
  call('c2', 'zzz', 'yyy', failure);
  return plain(buildStageRows(store.getSnapshot(), 's', 'logox', 160, {}, null, {}, undefined, {projectRoot: process.cwd()}));
}

test('a failed Edit in a run says so and labels the counts of the edits that applied', () => {
  const cwd = process.cwd().replaceAll('\\', '/');
  const out = editRun(`Not edited: lines 332-333 of ${cwd}/art/a.svg do not match.`);
  const row = out.split('\n').find(line => line.includes('Edit(art/a.svg)'))!;
  assert.ok(row, out);
  assert.match(row, /added 3 · removed 1/);
  assert.ok(!row.includes(cwd), row);
  assert.match(out, /⎿ Error · Not edited: lines 332-333 of art\/a\.svg/);
  assert.ok(!out.includes(cwd), out);
  assert.equal(out.split('Edit(art/a.svg)').length - 1, 2, 'a failed attempt is separate from the save');
});

test('shortenPaths makes workspace paths relative and scratchpad paths scratchpad/<file>', () => {
  const cwd = process.cwd().replaceAll('\\', '/');
  assert.equal(shortenPaths(`cannot open ${cwd}/src/a.ts: denied`, cwd), 'cannot open src/a.ts: denied');
  assert.equal(shortenPaths('see C:\\Users\\x\\AppData\\Local\\Temp\\logox-scratchpad\\abc\\sess\\techne\\out\\log.txt now', cwd), 'see scratchpad/out/log.txt now');
  assert.equal(shortenPaths('no paths and/or such', cwd), 'no paths and/or such');
});

test('a Shell failure header shows Exit N and the first meaningful error line, not PowerShell locators', () => {
  const stderr = ['Stderr:', '所在位置 行:1 字符: 180', '+ ... Select-String -Path x', '+                ~~~~', "Select-String : 找不到路径 'C:\\Users\\Administrator\\AppData\\Local\\Temp\\logox-scratchpad\\abc\\sess\\techne\\x.html'。",
    '    + CategoryInfo          : ObjectNotFound', '    + FullyQualifiedErrorId : PathNotFound'].join('\n');
  const f = toolFixture('Shell', {command: 'Select-String -Path x'}, 'Exit code: 1\n' + stderr, 'failed', 0, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
  const header = f.rows({[f.id]: false}, null, 160).map(rowText).find(line => line.includes('Exit 1'))!;
  assert.ok(header, 'has an Exit 1 header');
  assert.ok(!/所在位置|CategoryInfo|~~~|FullyQualifiedErrorId/.test(header), header);
  assert.match(header, /Exit 1 · Select-String : 找不到路径 'scratchpad\/x\.html/);
  const at = toolFixture('Shell', {command: 'x'}, 'Exit code: 1\nStderr:\nAt line:1 char:5\nreal problem here', 'failed', 0, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
  assert.match(at.rows({[at.id]: false}, null, 160).map(rowText).find(line => line.includes('Exit 1'))!, /Exit 1 · real problem here/);
  const wrapped = toolFixture('Shell', {command: 'x'}, 'Exit code: 1\nStderr:\nC:\\Temp\\logox-scratchpad\\h\\s\\techne\\pix\ndiff.ps1 : method call failed', 'failed', 0, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
  assert.match(wrapped.rows({[wrapped.id]: false}, null, 160).map(rowText).find(line => line.includes('Exit 1'))!, /Exit 1 · diff\.ps1 : method call failed/);
  const python = toolFixture('Shell', {command: 'x'}, 'Exit code: 1\nStderr:\nTraceback (most recent call last):\n  File "<string>", line 1, in <module>\nNameError: name x is not defined', 'failed', 0, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
  const syntax = toolFixture('Shell', {command: 'x'}, 'Exit code: 1\nStderr:\n  File "<string>", line 1\n    import io,re; s=1 x\n                        ^\nSyntaxError: invalid syntax', 'failed', 0, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
  assert.match(syntax.rows({[syntax.id]: false}, null, 160).map(rowText).find(line => line.includes('Exit 1'))!, /Exit 1 · SyntaxError: invalid syntax/);
  assert.match(python.rows({[python.id]: false}, null, 160).map(rowText).find(line => line.includes('Exit 1'))!, /Exit 1 · NameError: name x is not defined/);
});
