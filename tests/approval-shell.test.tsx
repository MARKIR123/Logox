import test from 'node:test';
import assert from 'node:assert/strict';
import {contrastRatio} from '../src/config/theme-legibility.js';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {blockBand} from '../src/tui/retro/block.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {approvalPresentation} from '../src/tui/interactions/approval-presentation.js';
import {classicApproval, type ApprovalShell} from '../src/tui/interactions/approval-shell.js';
import {pushApproval} from '../src/tui/interactions/approval-stage.js';
import {approvalModel} from '../src/tui/interactions/approval-view.js';
import {approvalBody} from '../src/tui/interactions/interaction-card.js';
import {actionAt, createBuilder} from '../src/tui/timeline/scene.js';
import {palette} from '../src/tui/appearance/theme.js';

function requests(store: RuntimeStore) {
  const base = {sessionId: 's', activityId: 'a', ownerId: 'techne', title: 'Run?', tool: 'Shell', reason: 'Project mutation', mode: 'auto', kind: 'permission'} as const;
  for (const sessionOnly of [true, false]) store.interactions.open({...base, arguments: {command: 'npm ci', description: 'Install packages'},
    suggestion: {tool: 'Shell', pattern: 'npm ci', label: 'npm ci *', ...(sessionOnly ? {sessionOnly: true as const} : {})}});
  return store.interactions.list().filter(item => item.kind === 'permission');
}
const draft = {questionIndex: 0, selected: 2, text: 'Check lockfile', error: '', noting: true};
const text = (parts: readonly {text: string}[]) => parts.map(part => part.text).join('');

test('theme marks and narrow denial copy cannot change permission choices, scope, prompt or command', () => {
  const store = new RuntimeStore();
  try {
    const request = requests(store)[0]!;
    const model = approvalModel(request, 'Techne');
    const custom: ApprovalShell = accent => {
      const paint = classicApproval(accent);
      return {...paint, marks: {...paint.marks, command: ' ', selected: 'WRONG', risk: '!', caret: '_'}};
    };
    const plan = approvalPresentation(request, 'Techne', draft, palette.accent, {multi: undefined, shortcuts: true, innerWidth: 22, shell: custom});
    assert.deepEqual(plan.model, model);
    assert.deepEqual(plan.choices.map(row => [row.index, row.key]), [[0, 'allow_once'], [1, 'allow_session'], [2, 'deny']]);
    assert.equal(text(plan.target), '$ npm ci');
    assert.equal(text(plan.purpose), 'Install packages');
    assert.equal(text(plan.risk), '! Project mutation  ·  mode auto');
    assert.match(text(plan.choices[1]!.segments), /Allow npm ci \* for this session\s+s$/);
    assert.match(text(plan.choices[2]!.segments), /^❯ Deny and explain…\s+n$/);
    assert.match(text(plan.note!), /Check lockfile_$/);
    const ink = approvalBody(request, draft, palette.accent, 'Techne', true);
    assert.deepEqual(ink.model, model);
    assert.equal(text(ink.note!).trim(), 'Tell Techne why › Check lockfile▌');
    assert.deepEqual(ink.rows.map(row => row.key), ['allow_once', 'allow_session', 'deny', 'note']);
  } finally {store.interactions.close();}
});

test('a standalone row builder keeps each request and index on all wrapped option rows and both switching targets', () => {
  const store = new RuntimeStore();
  try {
    for (const [index, request] of requests(store).entries()) {
      const scene = createBuilder(38, null);
      pushApproval(scene, request, {...draft, noting: false}, {actorName: 'Techne', owner: 'techne', rail: palette.accent, accent: palette.accent, shortcuts: true, multi: {index, total: 2}});
      const choices = scene.rows.filter(row => row.action?.kind === 'select_answer');
      const ids = new Set<string>();
      for (const row of choices) {
        const action = actionAt(row, row.gutterCols);
        assert.ok(action?.kind === 'select_answer');
        assert.equal(action.requestId, request.requestId);
        ids.add(String(action.value));
      }
      assert.deepEqual([...ids], index === 0 ? ['0', '1', '2'] : ['0', '1', '2', '3']);
      const nav = scene.rows.find(row => row.text.includes('Prev'))!;
      for (const [at, value] of [[0, '-1'], [1, '1']] as const) {
        assert.deepEqual(actionAt(nav, nav.hits![at]!.startCol), {kind: 'cycle_approval', requestId: request.requestId, value});
      }
    }
  } finally {store.interactions.close();}
});

test('Retro Modern sets a standalone request on one band in the asker colour and changes no word, choice or target', () => {
  const before = {name: activeTheme(), family: activeThemeFamily()}, store = new RuntimeStore();
  const draw = (request: ReturnType<typeof requests>[number]) => {
    const scene = createBuilder(90, null);
    pushApproval(scene, request, {...draft, noting: false}, {actorName: 'Techne', owner: 'techne', rail: palette.accent, accent: palette.accent, shortcuts: true});
    return scene.rows;
  };
  const said = (rows: ReturnType<typeof draw>) => rows.map(row => (row.displayText ?? '').replace(/[❯▲!]/g, ' ').trimEnd()).filter(Boolean);
  const targets = (rows: ReturnType<typeof draw>) => rows.filter(row => row.action?.kind === 'select_answer').map(row => row.action);
  try {
    const [request] = requests(store);
    applyThemePreset('logox-dark', 'classic');
    const classic = draw(request!);
    assert.ok(classic.every(row => !row.band));
    for (const theme of ['moonlight', 'morning']) {
      applyThemePreset(theme, 'retro-modern');
      const rows = draw(request!), bands = new Set(rows.flatMap(row => row.band ? [row.band.color] : []));
      assert.deepEqual([...bands], [blockBand('techne')]);
      assert.ok(!rows[0]!.band && rows.slice(1).every(row => row.band?.rail), 'one blank row of air, then an unbroken band');
      assert.deepEqual(said(rows), said(classic)); assert.deepEqual(targets(rows), targets(classic));
      for (const row of rows) for (const piece of row.segments ?? []) if (piece.color && /[\p{L}\p{N}]/u.test(piece.text)) assert.ok(contrastRatio(piece.color, blockBand('techne')) >= 4.5, piece.text);
    }
  } finally {store.interactions.close(); setActiveTheme(before.name, before.family); applyTheme();}
});
