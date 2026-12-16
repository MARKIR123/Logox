import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {recallNotice} from '../src/runtime/context-updates.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import type {Message} from '../src/runtime/contracts.js';
import {groupTimeline, groupToolMessages, memoryKind, summarizeGroup, type ToolGroup} from '../src/tui/timeline/tool-groups.js';
import {toolGroupRow} from '../src/tui/timeline/group-row.js';

const sid = 'memory-rows', act = 'act-1';
const texts = (rows: ReturnType<typeof buildStageRows>) => rows.map(row => row.text);
const recallRows = (rows: ReturnType<typeof buildStageRows>) => texts(rows).filter(text => /◌|\.md/.test(text));

function recallStore(paths: readonly string[]) {
  const recalled = recallNotice({kind: 'memory-recall', data: {paths}})!;
  const store = new RuntimeStore();
  store.activities.create({sessionId: sid, activityId: act, ownerId: 'logox', kind: 'director', title: 'Go', status: 'completed', stage: '', detail: '', inputKind: 'human'});
  store.message(sid, 'logox', 'user', 'Go', {activityId: act, source: 'logox', inputKind: 'human'});
  const id = store.message(sid, 'logox', 'user', recalled.text, {activityId: act, source: 'system', inputKind: 'collaboration', notice: recalled.notice});
  store.message(sid, 'logox', 'assistant', 'Done.', {activityId: act});
  return {store, id};
}

test('recallNotice labels the count and lists file names', () => {
  assert.equal(recallNotice({kind: 'memory-recall', data: {paths: []}}), undefined);
  assert.equal(recallNotice({kind: 'task-state', data: {paths: ['a.md']}}), undefined);
  assert.equal(recallNotice({kind: 'memory-recall', data: {paths: ['/home/u/.logox/memory/one.md']}})!.notice.label, 'Recalled 1 memory');
  const two = recallNotice({kind: 'memory-recall', data: {paths: ['C:\\p\\.logox\\memory\\a.md', '/home/u/.logox/memory/b.md']}})!;
  assert.equal(two.notice.label, 'Recalled 2 memories');
  assert.equal(two.text, 'a.md\nb.md');
});

test('a recall is one folded dim row; a click opens it to the file names and again closes it', () => {
  const {store, id} = recallStore(['/h/.logox/memory/alpha.md', '/h/.logox/memory/beta.md']);
  const folded = buildStageRows(store.getSnapshot(), sid, 'logox', 100, {}, null);
  assert.equal(recallRows(folded).length, 1);
  assert.match(recallRows(folded)[0]!, /^\s*◌ Recalled 2 memories\s*$/);
  const row = folded.find(item => item.text.includes('Recalled 2 memories'))!;
  assert.equal(row.action?.kind, 'toggle_fold');
  assert.equal(row.action?.foldId, id);
  const open = buildStageRows(store.getSnapshot(), sid, 'logox', 100, {[id]: true}, null);
  assert.match(recallRows(open)[0]!, /▾/);
  assert.ok(texts(open).some(text => text.includes('alpha.md')) && texts(open).some(text => text.includes('beta.md')));
  assert.equal(texts(open).some(text => text.includes('/h/.logox')), false, 'file names only');
  const closed = buildStageRows(store.getSnapshot(), sid, 'logox', 100, {[id]: false}, null);
  assert.equal(recallRows(closed).length, 1);
  // Hover switches instantly: the row is its own hover region, no fade state.
  const hovered = buildStageRows(store.getSnapshot(), sid, 'logox', 100, {}, id);
  assert.equal(hovered.find(item => item.text.includes('Recalled'))?.hover?.foldId, id);
});

test('a single recall reads Recalled 1 memory', () => {
  const {store} = recallStore(['/h/.logox/memory/only.md']);
  assert.match(recallRows(buildStageRows(store.getSnapshot(), sid, 'logox', 100, {}, null))[0]!, /Recalled 1 memory\s*$/);
});

let counter = 0;
function tool(name: string, args: Record<string, unknown>, state: 'completed' | 'running' = 'completed'): Message {
  const id = `m${++counter}`, text = JSON.stringify(args);
  return {id, sessionId: 's', ownerId: 'logox', role: 'assistant', kind: 'tool', text: `${name}\n${text}`,
    step: {title: name, state, elapsedMs: 100, call: {id, name, arguments: text}, ...(state === 'running' ? {runningSince: Date.now()} : {})}};
}
const MEM = '/home/u/.logox/memory/';
const groupOf = (messages: Message[]) => groupToolMessages(messages).find((item): item is ToolGroup => item.type === 'group')!;

test('memoryKind reads folder, project and relative paths', () => {
  assert.equal(memoryKind(tool('Read', {file_path: MEM + 'a.md'})), 'recalled');
  assert.equal(memoryKind(tool('Read', {file_path: 'C:\\proj\\.logox\\memory\\a.md'})), 'recalled');
  assert.equal(memoryKind(tool('Edit', {file_path: '.logox/memory/a.md'})), 'wrote');
  assert.equal(memoryKind(tool('Write', {file_path: MEM + 'b.md'})), 'wrote');
  assert.equal(memoryKind(tool('Grep', {pattern: 'x', path: MEM})), 'searched');
  assert.equal(memoryKind(tool('Glob', {pattern: '**/.logox/memory/*.md'})), 'searched');
  assert.equal(memoryKind(tool('Read', {file_path: '/p/src/a.ts'})), undefined);
  assert.equal(memoryKind(tool('Read', {file_path: '/p/.logox/memory-old/a.md'})), undefined);
  assert.equal(memoryKind(tool('Grep', {pattern: 'memory'})), undefined);
});

test('memory calls read as memory work in the group summary; other calls keep their wording', () => {
  const group = groupOf([tool('Read', {file_path: MEM + 'a.md'}), tool('Read', {file_path: MEM + 'b.md'}), tool('Write', {file_path: MEM + 'c.md', content: 'x'}),
    tool('Grep', {pattern: 'x', path: MEM}), tool('Read', {file_path: '/p/src/a.ts'}), tool('Grep', {pattern: 'y'})]);
  assert.equal(group.messages.length, 6, 'the memory write joins the group');
  assert.deepEqual(group.memory, {recalled: 2, wrote: 1, searched: 1});
  assert.equal(group.counts.read, 1);
  assert.equal(group.counts.search, 1);
  assert.equal(summarizeGroup(group), 'searched 1 · read 1 file · recalled 2 memories · wrote 1 memory · searched memories');
  const row = toolGroupRow(group, {id: group.id, open: false, width: 200});
  assert.equal(row.titleSegments[0]!.text, 'Searched 1 pattern · Read 1 file · Recalled 2 memories · Wrote 1 memory · Searched memories');
  const [concise] = groupTimeline(group.messages.filter(message => message.step?.call?.name !== 'Write'));
  assert.ok(concise?.type === 'group');
  assert.equal(toolGroupRow(concise, {id: concise.id, open: false, width: 200}).titleSegments[0]!.text,
    '1 search · 1 read · Recalled 2 memories · Searched memories');
});

test('a running group uses present tense; a memory-only group needs no other calls', () => {
  const group = groupOf([tool('Read', {file_path: MEM + 'a.md'}, 'running'), tool('Edit', {file_path: MEM + 'a.md', old_string: 'a', new_string: 'b'}), tool('Glob', {pattern: '*.md', path: MEM})]);
  assert.equal(group.running, true);
  const row = toolGroupRow(group, {id: group.id, open: false, width: 200});
  assert.equal(row.titleSegments[0]!.text, 'Recalling 1 memory · Writing 1 memory · Searching memories');
  assert.equal(groupOf([tool('Read', {file_path: MEM + 'a.md'}), tool('Read', {file_path: MEM + 'a.md'})]).memory?.recalled, 1, 'one file read twice is one memory');
});
