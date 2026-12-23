import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {stripVTControlCharacters} from 'node:util';
import chalk from 'chalk';
import {createElement, Fragment} from 'react';
import {renderToString} from 'ink';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {ownerColor, type ActorStyles} from '../src/tui/appearance/actor-style.js';
import {retroFooter as footer} from '../src/tui/retro/footer.js';
import {PILL_LABELS} from '../src/tui/status/actor-pills.js';
import type {FooterProjection} from '../src/tui/status/footer-facts.js';
import type {FooterView} from '../src/tui/status/footer-shell.js';
import {displayWidth, segmenter} from '../src/tui/terminal/text.js';

const before = {name: activeTheme(), family: activeThemeFamily(), level: chalk.level};
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme(); chalk.level = before.level;});

const WIDTHS = [8, 14, 30, 46, 80, 120], THEMES = ['moonlight', 'morning'];
const NOW = Date.UTC(2026, 11, 22, 2, 0);

function slice(line: string, from: number, to: number): string {
  let x = 0, out = '';
  for (const {segment} of segmenter.segment(line)) {if (x >= from && x < to) out += segment; x += displayWidth(segment);}
  return out;
}

interface Options {theme?: string; busy?: boolean; notice?: string; widget?: FooterView['hoveredWidget']; persistent?: boolean}
function draw(width: number, options: Options = {}) {
  chalk.level = 3; applyThemePreset(options.theme ?? 'moonlight', 'retro-modern');
  const {busy = false, notice = '', widget = null} = options;
  const roles = Object.fromEntries([['logox', 'Logox', '◈'], ['techne', 'Techne', '⬡'], ['kalon', 'Kalon', '✧'], ['aletheia', 'Aletheia', '◬']]
    .map(([id, name, symbol]) => [id!, {name: name!, symbol: symbol!, color: ownerColor(id!)}])) as unknown as ActorStyles;
  const status = {ownerId: 'logox', name: 'Logox', symbol: '◈', model: {provider: 'openai', model: 'gpt-6.3-astra'}, effort: 'high', permission: 'auto',
    context: {tokens: 48000, window: 200000, high: 160000}, state: 'Ready', usage: {window: {input: 20000, output: 3000, cached: 160000}, session: {input: 1, output: 1, cached: 1}}};
  const persistent = options.persistent ? [1, 2].map(n => ({id: 'n' + n, kind: 'read', sessionId: 's', at: NOW, tone: 'info', parts: [{text: 'Round saved', action: {kind: 'command', name: 'resume'}}]})) : [];
  const data = {facts: {status, hasStatus: true, now: NOW, currentView: 'logox', own: false, demoScene: false, fallback: undefined, pending: 0, notice, noticeTone: 'info', persistent,
    closing: false, newlineEnter: false, actors: busy ? [{id: 'x', ownerId: 'aletheia', state: 'approval'}, {id: 'y', ownerId: 'kalon', state: 'question'}] : [],
    actorDetail: () => ({}), jobs: [], running: 0, runningJobs: busy ? {count: 2, oldestMs: 240000} : undefined},
  appearance: {decoration: undefined, layout: undefined, themeVersion: 1}} as unknown as FooterProjection;
  const view: FooterView = {width, footerHeight: 2, roles, windowColor: ownerColor('logox'), hoveredPill: null, hoveredWidget: widget, hoveredNotice: null, menuHeight: 0, queuedHere: 0, theaterHover: undefined};
  const pills = footer.pills(data, view), layout = footer.status(data, view, pills), plan = footer.plan(data, view, pills, layout);
  const raw = renderToString(createElement(Fragment, null, plan.bar), {columns: width});
  return {pills, layout, plan, roles, lines: stripVTControlCharacters(raw).split('\n')};
}
function* cases() {
  for (const theme of THEMES) for (const width of WIDTHS) for (const busy of [false, true]) yield {theme, width, busy, name: `${theme} ${width} ${busy ? 'busy' : 'calm'}`};
}

test('the widgets stand in order and clear of each other and of the attention marks', () => {
  for (const {theme, width, busy, name} of cases()) {
    const {layout, pills} = draw(width, {theme, busy}), limit = pills.length ? pills[0]!.startX : width;
    let at = 0;
    for (const region of layout.regions) {
      assert.ok(region.startX >= at && region.endX > region.startX, `${name}: ${JSON.stringify(layout.regions)}`);
      at = region.endX;
    }
    assert.ok(at <= limit, `${name}: widgets end at ${at}, limit ${limit}`);
    let end = 0;
    for (const pill of pills) {assert.ok(pill.startX >= end && pill.endX <= width, name); end = pill.endX;}
  }
});

test('the words under each widget\'s hit area are that widget\'s', () => {
  const says: Record<string, RegExp> = {role: /Logox/, permission: /auto|rarely asks/i, model: /gpt-6/, effort: /high/, context: /24%/, cache: /%|:|~/, state: /ready/};
  for (const {theme, width, busy, name} of cases()) {
    const {layout, lines} = draw(width, {theme, busy});
    for (const {id, startX, endX} of layout.regions) {
      const own = layout.parts.filter(part => part.widget === id).map(part => part.text).join(''), shown = slice(lines[0]!, startX, endX);
      assert.equal(shown, own, `${name} ${id}`);
      if (says[id]) assert.match(shown, says[id]!, `${name} ${id}`);
    }
    // Attention marks dock first, so only a calm footer is sure to have room for these.
    if (width >= 80 && !busy) assert.ok(layout.regions.some(region => region.id === 'context') && layout.regions.some(region => region.id === 'model'), name);
  }
});

test('the footer is never wider than the window and draws each mark over its hit area', () => {
  for (const {theme, width, busy, name} of cases()) {
    const {pills, lines, roles} = draw(width, {theme, busy});
    for (const line of lines) assert.ok(displayWidth(line) <= width, `${name}: "${line}"`);
    if (busy && width >= 46) assert.ok(pills.length > 0, name);
    for (const pill of pills) {
      const label = pill.state === 'jobs' ? pill.name : [roles[pill.ownerId]!.name, PILL_LABELS[pill.state]].join(' ');
      const words = ` ${pill.icon} ${pill.compact ? '' : label + ' '}`;
      assert.equal(slice(lines[0]!, pill.startX, pill.endX), words, `${name}: "${lines[0]}"`);
    }
  }
});

test('no footer text needs a patched font', () => {
  for (const {theme, width, busy, name} of cases()) for (const extra of [{}, {widget: 'model' as const}, {persistent: true}])
    assert.doesNotMatch(draw(width, {theme, busy, ...extra}).lines.join('\n'), /\p{Co}/u, name);
});

test('the second row stays empty until there is something to say', () => {
  const wrong: string[] = [];
  for (const {theme, width, busy, name} of cases()) {
    const {lines} = draw(width, {theme, busy});
    if (lines.length !== 2 || lines[1]!.trim() !== '') wrong.push(`${name}: ${lines.length} rows, second "${lines[1]}"`);
  }
  assert.deepEqual(wrong, []);
});

test('the second row carries a notice, a widget\'s detail or a persistent notice', () => {
  for (const theme of THEMES) for (const width of [30, 46, 80, 120]) {
    assert.match(draw(width, {theme, notice: 'Copied 3 lines'}).lines[1]!, /Copied 3 lines/, `${width}`);
    assert.match(draw(width, {theme, widget: 'model'}).lines[1]!, /gpt-6\.3-astra/, `${width}`);
    assert.match(draw(width, {theme, persistent: true}).lines[1]!, /Round saved/, `${width}`);
  }
});

test('the clickable areas of a persistent notice point at its drawn words', () => {
  const wrong: string[] = [];
  for (const theme of THEMES) for (const width of WIDTHS) {
    const {plan, lines} = draw(width, {theme, persistent: true}), regions = plan.footerNote.notice!.regions;
    if (width >= 30) assert.deepEqual(regions.map(region => region.id), ['part:0', 'badge', 'dismiss'], `${width}`);
    for (const {id, x0, x1} of regions) {
      const shown = slice(lines[1]!, x0, x1);
      const right = id === 'badge' ? shown === '+1' : id === 'dismiss' ? shown === '×' : shown.length > 0 && 'Round saved'.startsWith(shown.replace(/…$/, ''));
      if (!right || x1 > width) wrong.push(`${theme} ${width}: ${id} [${x0},${x1}) shows "${shown}" in "${lines[1]}"`);
    }
  }
  assert.deepEqual(wrong, []);
});
