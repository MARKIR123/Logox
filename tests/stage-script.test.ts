import {searchFacts} from './tool-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import type {ScriptCall} from '../src/runtime/contracts.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {scriptFlow} from '../src/tools/ScriptTool/flow.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {palette} from '../src/tui/appearance/theme.js';
import {activityLookupId, expanderId, scriptChildId, scriptCodeId, scriptOutputId, toolGroupFoldId} from '../src/tui/timeline/fold-id.js';
import {actionAt, hoveredCardAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {buildStageRows, stageFoldIds, stageFoldOpen} from '../src/tui/timeline/stage.js';
import {standsAlone} from '../src/tui/timeline/tool-groups.js';
import {extractSelection} from '../src/tui/timeline/viewport.js';

function child(id: string, name: string, wave: number, args: object = {}, dependsOn?: string[]): ScriptCall {
  return {call: {id, name, arguments: JSON.stringify(args)}, wave, dependsOn, state: 'completed', elapsedMs: 10, text: '1: content-' + id};
}

function scene(calls: ScriptCall[], live = false, actor = false) {
  const store = new RuntimeStore(), ownerId = actor ? 'techne' : 'logox';
  store.activities.create({sessionId: 's', activityId: 'a', ownerId, kind: actor ? 'actor' : 'director', title: 'Graph', status: 'running', stage: '', detail: ''});
  store.message('s', actor ? ownerId : 'user', 'user', 'Check files.', {activityId: 'a', inputKind: actor ? 'director' : 'human'});
  const steps = new Steps(store, {sessionId: 's', activityId: 'a', ownerId});
  const id = steps.tool({id: 'script', name: 'Script', arguments: JSON.stringify({description: 'Inspect files', code: 'return 77'})});
  steps.start(id);
  steps.script(id, calls);
  const finish = () => steps.finish(id, 'completed', 'Script\n' + Array.from({length: 15}, (_, i) => 'result-' + i).join('\n'));
  if (!live) finish();
  const rows = (folds: Record<string, boolean> = {}, hover: string | null = null, width = 88) =>
    buildStageRows(store.getSnapshot(), 's', 'logox', width, actor ? {a: true, ...folds} : folds, hover);
  return {id, rows, finish, store, steps};
}
const text = (rows: readonly SceneRow[]) => rows.map(row => row.text).join('\n');
const branch = () => [child('source', 'Glob', 0), ...Array.from({length: 4}, (_, i) => child('r' + i, 'Read', 1, {file_path: 'file' + i}, ['source']))];

test('Script labels hold their columns until the wave settles, then show facts and clip by cells', () => {
  const edit = {...child('a', 'Edit', 0, {path: 'src/界.ts'}), facts: {file: {path: 'src/界.ts', kind: 'edit' as const, stats: {added: 28, removed: 41}}}};
  const shell = {...child('b', 'Shell', 0, {command: '# Verify\nnpm test'}), facts: {command: {state: 'exited' as const, exitCode: 0}}};
  const live = scriptFlow([edit, {...shell, state: 'running'}], 80)[0]!;
  assert.deepEqual(live.nodes.map(n => n.label), ['Edit 界.ts', 'Shell Verify']);
  assert.deepEqual(live.nodes, scriptFlow([{...edit, state: 'running'}, {...shell, state: 'queued'}], 80)[0]!.nodes);
  const done = scriptFlow([edit, shell], 80)[0]!;
  assert.deepEqual(done.nodes.map(n => n.label), ['Edit 界.ts · +28 −41', 'Shell Verify · ok']);
  for (const n of [...live.nodes, ...done.nodes]) assert.equal(n.width, displayWidth('▮ ' + n.label + n.failure + ' ▸'));
  assert.equal(scriptFlow([edit], 15)[0]!.nodes[0]!.label, 'Edit 界.ts');
  assert.equal(scriptFlow([edit], 12)[0]!.nodes[0]!.label, 'Edit 界…');
  const bad = scriptFlow([{...shell, state: 'failed', facts: {command: {state: 'exited' as const, exitCode: 7}}}], 80)[0]!.nodes[0]!;
  assert.equal(bad.failure.trim(), 'exit 7');
  const partial = scriptFlow([{...edit, state: 'failed', facts: {...edit.facts, command: {state: 'exited', exitCode: 7}}}], 80)[0]!.nodes[0]!;
  assert.equal(partial.label, 'Edit 界.ts · Saved · +28 −41');
  assert.equal(partial.failure.trim(), 'exit 7');
  assert.equal(scriptFlow([{...edit, facts: {}, state: 'waiting'}], 80)[0]!.nodes[0]!.label, 'Edit 界.ts · waiting');
  const grep = {...child('c', 'Grep', 0, {pattern: 'target'}), facts: searchFacts('content', 3)};
  assert.equal(scriptFlow([grep], 80)[0]!.nodes[0]!.label, 'Grep target · 3 files');
});

test('an indexed Shell child displays its file and line count without applying raw output offsets', () => {
  const shell = {...child('a', 'Shell', 0, {command: 'npm test'}),
    text: '<persisted-output>\nSize: 68 KB, 100 lines. Full output: saved.txt\n</persisted-output>',
    facts: {command: {state: 'exited' as const, exitCode: 0, indexed: true as const, outputStart: 1000}}};
  const {id, rows} = scene([shell]);
  assert.match(text(rows({[id]: true, [scriptChildId(id, 0)]: true})), /100 lines. Full output: saved.txt/);
});

test('a serial Grep becomes its own native card between Read and Glob, with one stable fold', () => {
  const {id, rows} = scene([child('a', 'Read', 0), {...child('b', 'Grep', 1, {pattern: 'gap', output_mode: 'content'}),
    facts: searchFacts('content', 1), text: 'styles.css:3: gap: 4px;'}, child('c', 'Glob', 2)]);
  const grep = scriptChildId(id, 1), closed = {[id]: true};
  const before = rows(closed), at = before.findIndex(r => r.text.startsWith('▮ Grep'));
  assert.equal(actionAt(before[at]!, before[at]!.gutterCols)?.foldId, grep);
  for (const hover of [null, grep, null]) {
    const opened = rows({...closed, [grep]: true}, hover);
    assert.equal(opened[at]!.messageId, grep);
    assert.match(opened[at]!.text, /^▮ Grep\("gap"\) · 1 match in 1 file/);
    assert.equal(text(opened).match(/▮ Grep/g)?.length, 1);
    assert.match(text(opened), /▮ Read\s+▮ Grep[^\n]+\nstyles.css[^\n]+\n.*gap: 4px;\s+▮ Glob/);
    assert.equal(actionAt(opened[at]!, opened[at]!.gutterCols)?.foldId, grep);
    assert.equal(hoveredCardAt(opened[at]!, opened[at]!.gutterCols), grep);
    assert.deepEqual(stageFoldIds(opened), stageFoldIds(before));
  }
  assert.equal(text(rows(closed)), text(before));
});

test('a fixed error or denial still has its reason and can return to the compact node', () => {
  for (const disposition of ['error', 'denied'] as const) {
    const {id, rows} = scene([{...child('bad', 'Read', 0), state: 'failed', disposition, text: 'Missing input'}]);
    const bad = scriptChildId(id, 0);
    const error = rows({[id]: true, [bad]: true});
    const header = error.find(r => r.messageId === bad)!;
    assert.equal(text(error).match(/Missing input/g)?.length, 1);
    if (disposition === 'denied') assert.match(text(error), /Denied/);
    assert.equal(actionAt(header, header.gutterCols)?.foldId, bad);
    assert.doesNotMatch(text(rows({[id]: true})), /Missing input/);
  }
});

test('parallel cards remain below the four branches, in column order, ahead of the next wave', () => {
  const {id, rows} = scene([...branch(), child('tail', 'Grep', 2)]);
  const first = scriptChildId(id, 1), third = scriptChildId(id, 3);
  const open = rows({[id]: true, [third]: true, [first]: true});
  const line = open.findIndex(r => r.text.startsWith('├'));
  assert.match(open[line - 1]!.text, /^▮ Glob/);
  assert.equal(open[line + 1]!.text.match(/▮ Read/g)?.length, 4);
  assert.equal(open[line + 2]!.messageId, first);
  assert.match(text(open), /content-r0[\s\S]*content-r2[\s\S]*▮ Grep/);
  assert.doesNotMatch(text(open), /content-r[13]/);
  const parent = scriptChildId(id, 0);
  const source = rows({[id]: true, [parent]: true});
  const fork = source.findIndex(r => r.text.startsWith('├'));
  assert.equal(text(source).match(/▮ Glob/g)?.length, 1);
  assert.match(source[fork - 1]!.text, /content-source/);
  assert.equal(source[fork + 1]!.text.match(/▮ Read/g)?.length, 4);
  assert.equal(source[fork]!.gutterCols, source[fork + 1]!.gutterCols);
  assert.equal(source.find(r => r.messageId === parent)!.gutterCols, source[fork]!.gutterCols);
  const group = toolGroupFoldId(first);
  assert.match(text(rows({[id]: true, [group]: true}, null, 34)), /Read ×4[\s\S]*file3[\s\S]*▮ Grep/);
});

test('Script branches use the native mark, exact click spans, keyboard order and independent cached folds', () => {
  for (const actor of [false, true]) {
    const {id, rows} = scene(branch(), false, actor);
    const first = scriptChildId(id, 1), second = scriptChildId(id, 2), code = scriptCodeId(id), output = scriptOutputId(id);
    const open = {[id]: true}, graph = rows(open);
    for (const layout of [graph, rows()]) {
      const header = layout.find(row => row.messageId === id)!;
      assert.match(header.text, /^▮ Script · Inspect files/);
      assert.equal(actionAt(header, header.gutterCols)?.foldId, id);
      assert.ok(!header.segments?.find(s => s.text.includes('▮'))?.bold);
    }
    assert.doesNotMatch(text(graph), /content-r|result-0|return 77/);
    const line = graph.find(r => r.text.includes('├'))!;
    assert.match(line.text, /^├─+┬─+┬─+╮$/);
    assert.equal(line.noSelect, true);
    const wave = graph.find(r => r.text.includes('▮ Read'))!;
    assert.equal(wave.text.match(/▮ Read/g)?.length, 4);
    assert.equal(actionAt(wave, wave.gutterCols)?.foldId, first);
    const x = wave.gutterCols + line.text.indexOf('┬');
    assert.equal(actionAt(wave, x)?.foldId, second);
    assert.equal(hoveredCardAt(wave, x), second);
    assert.equal(hoveredCardAt(wave, x - 1), null);
    assert.equal(actionAt(wave, x - 1), undefined);
    assert.deepEqual(stageFoldIds(graph).filter(key => key.startsWith(id)), [id, ...branch().map((_, i) => scriptChildId(id, i)), code, output]);
    const hovered = rows(open, second).find(r => r.messageId === wave.messageId)!;
    assert.match(hovered.text, /^▮ Read file0 +▮ Read file1 ▸/);
    assert.equal(displayWidth(hovered.text), displayWidth(wave.text));
    assert.equal(hovered.hits![1]!.startCol, x);
    const detail = text(rows({...open, [second]: true}));
    assert.match(detail, /file1/);
    assert.match(detail, /content-r1/);
    assert.doesNotMatch(detail, /content-r0|content-r2/);
    const sections = graph.find(row => row.text.includes('Code'))!;
    assert.equal(actionAt(sections, sections.gutterCols + sections.text.indexOf('Output'))?.foldId, output);
    const outputOnly = {...open, [output]: true};
    assert.match(text(rows(outputOnly)), /result-0/);
    assert.doesNotMatch(text(rows(outputOnly)), /return 77|result-14/);
    assert.match(text(rows({...outputOnly, [expanderId(output)]: true})), /result-14/);
    assert.doesNotMatch(text(rows({...open, [code]: true})), /result-0/);
    assert.match(text(rows({...open, [code]: true})), /return 77/);
    assert.equal(activityLookupId(expanderId(output)), id);
  }
});

test('Script groups fit narrow cards and unfold to a list before native detail', () => {
  const {id, rows} = scene(branch());
  const first = scriptChildId(id, 1), group = toolGroupFoldId(first);
  const graph = rows({[id]: true}, null, 34);
  const batch = graph.find(r => r.text.includes('Read ×4'))!;
  assert.equal(actionAt(batch, batch.gutterCols)!.foldId, group);
  const list = {[id]: true, [group]: true};
  assert.match(text(rows(list, null, 34)), /file0/);
  assert.doesNotMatch(text(rows(list, null, 34)), /content-r0/);
  assert.match(text(rows({...list, [first]: true}, null, 34)), /content-r0/);
  assert.ok(stageFoldIds(rows(list, null, 34)).includes(first));
  const mixed = scene([child('a', 'mcp', 0, {tool: 'browser_页面_🔍'}), child('b', 'Glob', 0)]);
  for (const width of [20, 27, 38, 48, 80, 120]) {
    const lines = mixed.rows({[mixed.id]: true}, null, width);
    const wave = lines.find(r => r.messageId !== mixed.id && r.text.startsWith('▮'))!;
    const targets = wave.hits!.filter(h => !h.clickOnly);
    if (width >= 48) assert.deepEqual(targets.map(h => h.action.foldId), [scriptChildId(mixed.id, 0), scriptChildId(mixed.id, 1)]);
    assert.ok(!wave.softWrap && displayWidth(wave.text) <= width - wave.gutterCols);
    for (const hit of targets) {
      assert.equal(hoveredCardAt(wave, hit.startCol), hit.action.foldId);
      assert.equal(hoveredCardAt(wave, hit.endCol - 1), hit.action.foldId);
      assert.ok(hit.endCol <= width);
    }
  }
});

test('a caught failure stays visible once, a partially failed sequence keeps a neutral mark and native approval evidence', () => {
  const edits = Array.from({length: 7}, (_, i) => child('e' + i, 'Edit', i, {file_path: 'x.ts'}));
  edits[2] = {...edits[2]!, state: 'failed', disposition: 'error', text: 'No matching text', auto: {decision: 'approved', reason: 'test fixture'}};
  const {id, rows, store} = scene(edits);
  assert.match(text(rows()), /Inspect files · 1 failed/);
  const graph = rows({[id]: true});
  assert.equal(text(graph).match(/1 failed/g)?.length, 1);
  const group = graph.find(row => row.text.includes('7 in sequence'))!;
  assert.equal(group.segments!.find(s => s.text.startsWith('▮'))!.color, palette.muted);
  assert.equal(group.segments!.find(s => s.text.includes('1 failed'))!.color, palette.error);
  const list = rows({[id]: true, [toolGroupFoldId(scriptChildId(id, 0))]: true});
  assert.match(text(list), /Auto-approved.*test fixture[\s\S]*No matching text/);
  assert.doesNotMatch(text(list), /Recovered/);
  assert.equal(standsAlone(store.getSnapshot().messages.find(m => m.id === id)!), true);
  const linked = scriptFlow([...edits, child('r', 'Read', 7, {}, ['e6'])], 80);
  assert.equal(linked[0]!.nodes[0]!.last, 5);
  assert.equal(linked[1]!.nodes[0]!.first, 6);
  assert.equal(linked[2]!.line, '↓');
});

test('Script distinguishes path links from ordering and does not route a bus across independent tools', () => {
  const calls = [child('a', 'Write', 0), child('b', 'Glob', 1), child('c', 'Read', 2, {}, ['a']), child('d', 'Read', 2, {}, ['b'])];
  const flow = scriptFlow(calls, 90);
  assert.match(flow[2]!.line!, /^╰─+╮$/);
  assert.ok(flow.every(row => !row.side));
  assert.deepEqual(flow[2]!.nodes.map(n => n.sources), [[0], [1]]);
  const {id, rows} = scene(calls);
  const highlighted = rows({[id]: true}, scriptChildId(id, 2));
  const source = highlighted.find(r => r.text.includes('▮ Write'))!;
  assert.equal(source.segments!.find(s => s.text.includes('Write'))!.color, palette.fg);
  assert.doesNotMatch(text(highlighted), /#\d|←/);
  assert.match(scriptFlow(calls, 18).at(-1)!.line!, /^╰─+╮$/);
  assert.equal(scriptFlow(calls, 17).at(-1)!.line, undefined);
  const sameWave = scriptFlow([child('x', 'Glob', 0), child('y', 'Read', 0, {}, ['x'])], 80);
  assert.deepEqual(sameWave[0]!.nodes[1]!.sources, []);
  const offset = scriptFlow([child('a', 'Read', 0), child('b', 'Glob', 0), child('c', 'Grep', 1), child('d', 'Read', 2, {}, ['b'])], 80);
  assert.ok(offset.every(r => !r.side && !r.line));
});

test('independent columns keep sources in place, aggregate by origin and omit crossings', () => {
  const sources = [child('shot', 'mcp', 0, {tool: 'browser_take_screenshot'}), child('css', 'Glob', 0)];
  const calls = [...sources, child('p', 'Read', 1, {}, ['shot']), child('a', 'Read', 1, {}, ['css']), child('b', 'Read', 1, {}, ['css'])];
  const [top, bottom] = scriptFlow(calls, 80);
  assert.deepEqual(top, scriptFlow(sources, 80)[0]);
  assert.match(bottom!.line!, /^↓ +├─+╮$/);
  assert.equal(bottom!.line!.indexOf('├'), top!.nodes[1]!.col);
  assert.equal(bottom!.nodes[1]!.col, top!.nodes[1]!.col);
  const compact = scriptFlow(calls, 35)[1]!;
  assert.match(compact.line!, /^↓ +↓$/);
  assert.deepEqual(compact.nodes.map(n => [n.label, n.sources]), [['Read', [0]], ['Read ×2', [1]]]);
  const crossed = scriptFlow([...sources, calls[3]!, calls[2]!], 80);
  assert.equal(crossed[1]!.line, undefined);
  const secondOnly = scene([...sources, calls[3]!]);
  const id = scriptChildId(secondOnly.id, 2);
  for (const open of [false, true]) {
    const rows = secondOnly.rows({[secondOnly.id]: true, [id]: open}, id);
    const at = rows.findIndex(r => /^╭─+╯$/.test(r.text));
    const read = rows[at + 1]!;
    assert.ok(at > 0);
    assert.equal(read.gutterCols, rows[at]!.gutterCols);
    assert.equal(actionAt(read, read.gutterCols)?.foldId, id);
    assert.equal(hoveredCardAt(read, read.gutterCols), id);
  }
});

test('one non-adjacent path uses a continuous, inert margin without lighting the other endpoint', () => {
  const calls = [child('p', 'Read', 0), child('a', 'Write', 1, {file_path: 'chart.css', content: 'gap: 4px;'}),
    {...child('b', 'Grep', 2, {pattern: 'gap'}), text: 'style.css'}, child('c', 'Read', 3, {file_path: 'chart.css'}, ['a']), child('q', 'Glob', 4)];
  assert.deepEqual(scriptFlow(calls, 80).map(r => r.side), [undefined, '╭─ ', '│  ', '╰→ ', undefined]);
  assert.ok(scriptFlow(calls, 10).every(r => !r.side));
  for (const actor of [false, true]) {
    const {id, rows} = scene(calls, false, actor);
    const source = scriptChildId(id, 1), middle = scriptChildId(id, 2), target = scriptChildId(id, 3);
    const compact = {[id]: true};
    const headers = rows(compact).filter(r => r.text.startsWith('▮') && r.messageId !== id);
    assert.equal(new Set(headers.map(r => r.gutterCols)).size, 1);
    assert.match(headers[1]!.displayText!, /╭─ ▮ Write/);
    assert.match(headers[2]!.displayText!, /│  ▮ Grep/);
    assert.match(headers[3]!.displayText!, /╰→ ▮ Read/);
    for (const [hover, other] of [[target, 1], [source, 3]] as const) {
      const before = headers[other]!;
      const after = rows(compact, hover).find(r => r.messageId === before.messageId)!;
      assert.deepEqual(after.segments, before.segments);
    }
    const open = rows({...compact, [source]: true, [middle]: true, [target]: true});
    const first = open.findIndex(r => r.messageId === source), last = open.findIndex(r => r.messageId === target);
    const x = open[first]!.gutterCols - 3;
    assert.ok(last > first + 2);
    for (let i = first; i <= last; i++) {
      const row = open[i]!;
      assert.equal(row.displayText![x - 2], i === first ? '╭' : i === last ? '╰' : '│');
      assert.equal(actionAt(row, x), undefined);
      assert.equal(hoveredCardAt(row, x), null);
    }
    for (const key of [source, middle, target]) {
      const header = open.find(r => r.messageId === key)!;
      assert.equal(actionAt(header, x + 3)?.foldId, key);
      assert.equal(hoveredCardAt(header, x + 3), key);
    }
    assert.doesNotMatch(extractSelection(open, {anchor: {x: 0, y: first}, focus: {x: 88, y: last}}), /[╭│╰]/);
  }
});

test('a side path passes a pending approval without swallowing its controls', () => {
  const {id, rows, store, steps} = scene([child('src', 'Glob', 0),
    {...child('save', 'Write', 1), state: 'waiting', waiting: 'Awaiting permission'},
    child('read', 'Read', 2, {}, ['src'])], true);
  steps.wait(id, 'Awaiting permission');
  store.interactions.open({sessionId: 's', ownerId: 'logox', activityId: 'a', scriptCallId: 'save',
    kind: 'permission', title: 'Save report', tool: 'Write', arguments: {file_path: 'report.md'}, reason: 'Test', mode: 'default'});
  try {
    const open = rows({[id]: true, [scriptChildId(id, 1)]: true});
    assert.equal(text(open).match(/wants to run/gi)?.length, 1);
    const allow = open.find(r => r.text.includes('Allow once'))!;
    assert.match(allow.displayText!, /│.*Allow once/);
    assert.equal(actionAt(allow, allow.gutterCols + allow.text.indexOf('Allow'))?.kind, 'select_answer');
  } finally {store.interactions.close();}
});

test('simple work stays quiet, a complex live Script expands, manual folds win and completion collapses', () => {
  const calls = branch(), {id, rows, steps, store, finish} = scene(calls.slice(0, 2), true);
  assert.doesNotMatch(text(rows()), /▮ Glob/);
  assert.equal(stageFoldOpen(store.getSnapshot(), id, {}), false);
  steps.script(id, calls);
  assert.match(text(rows()), /▮ Glob/);
  assert.equal(stageFoldOpen(store.getSnapshot(), id, {}), true);
  assert.doesNotMatch(text(rows({[id]: false})), /▮ Glob/);
  assert.equal(standsAlone(store.getSnapshot().messages.find(m => m.id === id)!), true);
  finish();
  assert.doesNotMatch(text(rows()), /▮ Glob/);
  assert.match(text(rows({[id]: true})), /▮ Glob/);
  assert.equal(standsAlone(store.getSnapshot().messages.find(m => m.id === id)!), false);
});
