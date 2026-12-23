import test, {afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {applyThemePreset} from '../src/config/theme-presets.js';
import {retroStart} from '../src/tui/retro/start.js';
import {displayWidth, segmenter} from '../src/tui/terminal/text.js';
import type {StartModel} from '../src/tui/timeline/start-shell.js';

const before = {name: activeTheme(), family: activeThemeFamily()};
beforeEach(() => applyThemePreset('moonlight', 'retro-modern'));
afterEach(() => {setActiveTheme(before.name, before.family); applyTheme();});

const model: StartModel = {version: '9.9.9', info: ['Logox', '  Project   demo', '  Model   something with a long name '.repeat(3)], recent: [
  {sessionId: 's1', title: 'Alpha: fix the tide clock', status: 'Completed', when: '2h ago'},
  {sessionId: 's2', title: '中文标题很长很长'.repeat(12), status: '已完成', when: '昨天'},
  {sessionId: 's3', title: 'Gamma 🚀 launch notes', status: 'Paused', when: 'Dec 10'}]};
const paint = (width: number, height: number, now = 1000) => retroStart(model, {width, height, now, pointer: null, motion: false});
const columns = (row: readonly {readonly text: string}[]) => {
  const cells: string[] = [];
  for (const {segment} of segmenter.segment(row.map(part => part.text).join(''))) {cells.push(segment); for (let i = 1; i < displayWidth(segment); i++) cells.push('');}
  return cells;
};
const WIDTHS = [28, 29, 40, 59, 60, 75, 76, 97, 98, 132, 213], HEIGHTS = [9, 10, 13, 14, 17, 18, 27, 36, 50];

test('every size from 28x9 is filled exactly, and each hit lies on the title it opens', () => {
  let hits = 0;
  for (const width of WIDTHS) for (const height of HEIGHTS) {
    const frame = paint(width, height)!;
    assert.equal(frame.lines.length, height, `${width}x${height}`);
    for (const [y, line] of frame.lines.entries()) assert.equal(columns(line).length, width, `${width}x${height} row ${y}`);
    assert.equal(frame.busy, false);
    for (const hit of frame.hits ?? []) {
      assert.ok(hit.x0 >= 0 && hit.x1 <= width && hit.y >= 0 && hit.y < height);
      if (hit.sessionId === null) {assert.match(columns(frame.lines[hit.y]!).slice(hit.x0, hit.x1).join(''), /^Ctrl\+R.All sessions$/); continue;}
      const title = model.recent.find(item => item.sessionId === hit.sessionId)!.title, text = columns(frame.lines[hit.y]!).slice(hit.x0, hit.x1).join('');
      assert.ok(text.includes([...title].slice(0, 4).join('')), `${width}x${height}: "${text}" for ${hit.sessionId}`);
      hits++;
    }
  }
  assert.ok(hits > 100);
});

test('a smaller screen has no start page', () => {
  for (const [width, height] of [[27, 9], [28, 8], [1, 1], [213, 8], [27, 50]] as const) assert.equal(paint(width, height), undefined, `${width}x${height}`);
});

test('what is lit is what Enter opens, and only a session on the page can be it', () => {
  const lit = (height: number, pick?: string | null, pointer: {x: number; y: number} | null = null) => {
    const frame = retroStart(model, {width: 132, height, now: 1000, pointer, motion: false, ...(pick === undefined ? {} : {pick})})!;
    const rows = frame.lines.map(line => line.map(part => part.text).join('')), marked = rows.flatMap((row, y) => row.includes('❯') ? [frame.hits!.find(hit => hit.y === y)?.sessionId] : []);
    assert.ok(marked.length < 2);
    return {hits: frame.hits, chosen: marked[0]};
  };
  assert.equal(lit(36).chosen, 's1'); assert.equal(lit(36, 's2').chosen, 's2'); assert.equal(lit(36, 'gone').chosen, 's1'); assert.equal(lit(36, null).chosen, undefined);
  // A resting hand does not take the light from the arrows.
  const third = lit(36, 's2').hits!.find(hit => hit.sessionId === 's3')!;
  assert.equal(lit(36, 's2', {x: third.x0 + 5, y: third.y}).chosen, 's2');
  let short = 0;
  for (let height = 9; height < 36; height++) {
    const frame = lit(height, 's3'), shown = frame.hits!.flatMap(hit => hit.sessionId ?? []);
    assert.equal(frame.chosen, shown.includes('s3') ? 's3' : shown[0]);
    if (shown.length && shown.length < 3) short++;
  }
  assert.ok(short > 0, 'some height shows only part of the list');
});

test('without motion the picture stands still', () => {
  for (const [width, height] of [[40, 12], [132, 36]] as const) assert.deepEqual(paint(width, height, 1000), paint(width, height, 9_876_543));
});

test('the page is the way back: recent sessions with where the last one stopped, what waits, and the keys that work', () => {
  const details = ['Pick up where you left off', '  Last session  Alpha · 2h ago · +7 earlier', '  Stopped at    Merge the patch · plan 2/5 left', '  Waiting       2 new in /anamnesis', '  Continue      Enter Last session'];
  const text = (over: Partial<StartModel>, extra: object = {}) => retroStart({...model, ...over}, {width: 150, height: 40, now: 1000, pointer: null, motion: false, ...extra})!
    .lines.map(line => line.map(part => part.text).join('').replaceAll('▄', ' ').replace(/ {2,}/g, '  '));
  const rows = text({details}), at = (words: string) => rows.findIndex(row => row.includes(words));
  assert.match(rows[at('Alpha')]!, /❯  ?Alpha: fix the tide clock.*Merge the patch · plan 2\/5 left.*2h ago/);
  assert.ok(at('Alpha') < at('Gamma') && at('Gamma') < at('2 new in /anamnesis') && at('2 new in /anamnesis') < at('Enter Open'));
  assert.doesNotMatch(rows.join('\n'), /Last session|\/studio|\/skills/);
  assert.match(text({details}, {pick: 's3'})[at('Gamma')]!, /❯  ?Gamma/);
  // Once something is typed Enter sends it, and no session is lit any more.
  const typed = text({details}, {pick: null}).join('\n');
  assert.match(typed, /Ctrl\+R.All sessions/); assert.doesNotMatch(typed, /❯|Choose|Enter/);
  // A first visit has nothing to go back to and says only how to begin.
  const first = text({recent: [], info: ['openai/x'], details: ['Workspace', '  /studio   Open team & work in your browser']}).join('\n');
  assert.match(first, /Type.to start/); assert.doesNotMatch(first, /studio|Enter/);
  // Without a model, how to set one up takes the place of the sessions.
  assert.match(text({recent: [], info: ['Welcome', '  • Run /login to connect providers']}).join('\n'), /Run \/login/);
});
