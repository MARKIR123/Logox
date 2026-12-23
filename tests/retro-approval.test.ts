import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {contrastRatio} from '../src/config/theme-legibility.js';
import type {Interaction} from '../src/runtime/contracts.js';
import {approvalSheet, type ApprovalFacts} from '../src/tui/interactions/approval-shell.js';
import {approvalModel} from '../src/tui/interactions/approval-view.js';
import {questionActionAt, type QuestionLayout} from '../src/tui/interactions/question-shell.js';
import {pushApproval} from '../src/tui/interactions/approval-stage.js';
import {createBuilder} from '../src/tui/timeline/scene.js';
import {displayWidth} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

type Request = Extract<Interaction, {kind: 'permission'}>;
const command = 'npm ci --ignore-scripts && node scripts/检查.mjs --output reports/final.json --last-word';
const request = {requestId: 'r', sessionId: 's', activityId: 'a', ownerId: 'techne', kind: 'permission', status: 'pending', title: 'Run?', tool: 'Shell', reason: 'Project mutation', mode: 'auto',
  arguments: {command, description: 'Install packages'}, suggestion: {tool: 'Shell', pattern: 'npm ci', label: 'npm ci *'}} as unknown as Request;
const facts = (extra: Partial<ApprovalFacts> = {}): ApprovalFacts => ({model: approvalModel(request, 'Techne'), actorName: 'Techne', selected: 0, noting: false, text: '', cursor: 0, error: '', focused: true, shortcuts: true, ...extra});
const words = (layout: QuestionLayout) => layout.paint!(() => undefined).map(row => row.map(part => part.text).join('').replace(/▄/g, ' '));
const KINDS: Record<string, ApprovalFacts> = {plain: facts(), quiet: facts({focused: false, shortcuts: false}), several: facts({multi: {index: 1, total: 3}}), noting: facts({noting: true, selected: 3, text: '原因 '.repeat(60), cursor: 90}), error: facts({error: 'This request was already answered'})};

test('Classic has no sheet, so its card stays in the conversation', () => {
  applyThemePreset('logox-dark', 'classic');
  assert.equal(approvalSheet(), undefined);
});

test('a sheet always holds the whole command, the risk and every choice, or there is no sheet', () => {
  let drawn = 0, refused = 0;
  for (const [name, input] of Object.entries(KINDS)) for (const width of [12, 20, 28, 40, 64, 100, 140]) for (let height = 1; height <= 30; height++) {
    const layout = approvalSheet()!(input, {width, height}), at = `${name} ${width}x${height}`;
    if (!layout) {refused++; continue;}
    drawn++;
    const rows = words(layout), packed = rows.join('').replace(/\s/g, '');
    assert.ok(layout.height <= height && rows.length === layout.height, at);
    for (const row of rows) assert.equal(displayWidth(row), width, at);
    for (const word of [command, input.model.purpose, input.model.risk, 'Allownpmci*forthissession', 'Alwaysallownpmci*inthisproject']) {
      const target = word.replace(/\s/g, '');
      // The letter keys sit at the end of the first line of a wrapped choice.
      if (word.startsWith('Al') && input.shortcuts && !input.noting) continue;
      assert.ok(packed.includes(target), `${at}: ${word}`);
    }
    assert.deepEqual([...new Set(layout.hits.flatMap(hit => typeof hit.action === 'number' ? [hit.action] : []))], [0, 1, 2, 3], at);
    if (layout.caret) assert.ok(layout.caret.x < width && layout.caret.y < layout.height, at);
    assert.equal(!!layout.caret, !!input.noting, at);
  }
  assert.ok(drawn > 200 && refused > 50);
});

test('a click lands on the choice that is written there; the arrows lead to the neighbours', () => {
  const layout = approvalSheet()!(KINDS.several!, {width: 100, height: 30})!, rows = words(layout);
  for (const [word, index] of [['Allow once', 0], ['for this session', 1], ['Always allow', 2], ['Deny and tell Techne why', 3]] as const) {
    const y = rows.findIndex(row => row.includes(word));
    assert.equal(questionActionAt(layout, 1, y), index, word);
  }
  const y = rows.findIndex(row => row.includes('2 of 3'));
  assert.deepEqual(questionActionAt(layout, rows[y]!.indexOf('‹'), y), {jump: 0});
  assert.deepEqual(questionActionAt(layout, rows[y]!.indexOf('›'), y), {jump: 2});
  assert.equal(questionActionAt(layout, 4, rows.findIndex(row => row.includes('npm ci --ignore'))), undefined, 'the command is no button');
});

test('a request without a description says its command once', () => {
  const bare = {...request, arguments: {command}} as Request, text = words(approvalSheet()!(facts({model: approvalModel(bare, 'Techne')}), {width: 120, height: 30})!).join('\n');
  assert.equal(text.split('npm ci --ignore').length, 2);
});

test('letter keys are shown only while they answer', () => {
  const keyed = (input: ApprovalFacts) => words(approvalSheet()!(input, {width: 100, height: 30})!).filter(row => / {2,}[ysan]\s*$/.test(row)).length;
  assert.equal(keyed(KINDS.plain!), 4); assert.equal(keyed(KINDS.quiet!), 0); assert.equal(keyed(KINDS.noting!), 0);
  assert.ok(words(approvalSheet()!(KINDS.quiet!, {width: 100, height: 30})!).some(row => row.includes('Tab answer here')));
});

test('every word reads on the glass in both palettes', () => {
  for (const theme of ['moonlight', 'morning']) {
    applyThemePreset(theme, 'retro-modern');
    for (const input of Object.values(KINDS)) for (const row of approvalSheet()!(input, {width: 100, height: 30, windowColor: '#D8B45A'})!.paint!(() => undefined)) for (const part of row)
      if (/[\p{L}\p{N}]/u.test(part.text)) assert.ok(contrastRatio(part.color!, part.bg!) >= 4.5, `${theme}: ${part.text}`);
  }
});

test('with the sheet in charge the conversation keeps one line that calls it back', () => {
  const scene = createBuilder(100, null);
  pushApproval(scene, request, {questionIndex: 0, selected: 0, text: '', error: ''}, {actorName: 'Techne', owner: 'techne', rail: '#888888', accent: '#888888', shortcuts: false, away: true});
  const said = scene.rows.filter(row => row.displayText?.trim());
  assert.equal(said.length, 1);
  assert.match(said[0]!.displayText!, /Techne wants to run · Shell.*Install packages/);
  assert.deepEqual(said[0]!.action, {kind: 'focus_interaction', requestId: 'r'});
});
