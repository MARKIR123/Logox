import chalk from 'chalk';
import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {RuntimeStore} from '../src/runtime/store.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {viewport, type Anchor} from '../src/tui/timeline/viewport.js';
import {actionAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {clickTimeline} from '../src/tui/timeline/timeline-click.js';
import {marginAt} from '../src/tui/timeline/message-margin.js';
import {FADE_MS, LIGHT_MS, NAV_FADE_MS, STICKY_ID, glowStep, overlayView, rulePill, scrolledUp, stickyIndex, timelineView, unseenCount} from '../src/tui/timeline/timeline-overlay.js';
import {encodeRow, TerminalPlane} from '../src/tui/terminal/terminal-plane.js';
import {activeTheme, activeThemeFamily, applyTheme, setActiveTheme} from '../src/config/theme-palette.js';
import {App} from '../src/tui/app.js';
import {mixHex, palette} from '../src/tui/appearance/theme.js';
import {JUMP_HALO_WEIGHTS, jumpHaloColor, ruleInset} from '../src/tui/input/composer-fade.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {waitFor} from './wait-for.js';

const strip = (text: string) => text.replace(/\x1b\[[\d;]*m/g, '');
const lines = (prefix: string, count: number) => Array.from({length: count}, (_, i) => `${prefix} line ${i + 1}`).join('\n\n');

function conversation() {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'main', ownerId: 'logox', kind: 'director', title: 'Main', status: 'completed', stage: 'x', detail: ''});
  store.message('s', 'user', 'user', 'First question about the parser, please explain how tokens become a tree', {activityId: 'main', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', lines('Answer one', 14), {activityId: 'main'});
  store.message('s', 'user', 'user', 'Second question about the printer', {activityId: 'main', inputKind: 'human'});
  store.message('s', 'logox', 'assistant', lines('Answer two', 14), {activityId: 'main'});
  return store;
}
const rowsOf = (store: RuntimeStore, width = 80) => buildStageRows(store.getSnapshot(), 's', 'logox', width, {}, null);
const at = (rows: readonly SceneRow[], index: number, height: number): Anchor => ({messageId: '__top__', line: Math.min(index, Math.max(0, rows.length - height))});
const top = (rows: readonly {text: string}[]) => strip(rows.map(row => row.text).join('\n'));

test('the composer jump leaves every timeline row intact, including rails, hits and open bands', () => {
  const rows = rowsOf(conversation()), height = 20, width = 80;
  const anchor = at(rows, 0, height);
  assert.equal(scrolledUp(rows, height, null), false);
  assert.ok(scrolledUp(rows, height, anchor));
  const before = viewport(rows, height, anchor);
  const up = overlayView({rows, height, width, anchor});
  assert.equal(up.overlay.unseen, 0);
  assert.equal(up.rows.length, height);
  before.rows.forEach((row, i) => assert.equal(up.rows[i], row));
});

test('the jump stays truly centered and clamps left only to clear perched actors', () => {
  const label = (width: number, count: number) => rulePill(width, undefined, count)?.segments.map(s => s.text).join('').trim();
  assert.equal(label(80, 0), '↓ Latest · End');
  assert.equal(label(80, 3), '↓ 3 new · End');
  assert.equal(label(80, 150), '↓ 99+ new · End');
  assert.equal(label(10, 3), '↓ 3');
  assert.equal(label(6, 3), undefined);
  const clear = rulePill(160, {x: 120}, 3)!;
  assert.equal(clear.x, Math.floor((160 - clear.width) / 2), 'perch on the far right does not pull the jump off center');
  const clamped = rulePill(100, {x: 58}, 3)!;
  assert.equal(clamped.x, 56 - clamped.width, 'clamps left only as far as needed to stay two cells clear of the perch');
  assert.equal(rulePill(100, {x: 6}, 3), undefined);
  const centered = rulePill(80, undefined, 0)!;
  assert.equal(centered.x, Math.floor((80 - centered.width) / 2));
});

test('replaying a memoized viewport cannot overwrite a live jump update, even across layout changes', () => {
  const jump = ruleInset();
  const layout = (count: number) => rulePill(80, undefined, count);
  const bottom = {};
  jump.sync(layout, bottom);
  let paints = 0;
  const unsubscribe = jump.subscribe(() => {paints++;});
  jump.update(0);
  jump.update(1);
  const streamed = jump.read();
  assert.deepEqual(streamed, layout(1));
  jump.sync(layout, bottom);
  assert.equal(jump.read(), streamed);
  jump.sync(undefined, bottom);
  assert.equal(jump.read(), undefined);
  jump.sync(count => rulePill(10, undefined, count), bottom);
  assert.deepEqual(jump.read(), rulePill(10, undefined, 1));
  jump.sync(layout, {});
  assert.equal(jump.read(), undefined, 'a fresh following viewport clears the label');
  unsubscribe();
  jump.update(0);
  assert.equal(paints, 2, 'only live changes notify the subscribed rule');
});

test('each window tracks new messages while scrolled up', () => {
  const store = conversation(); const before = rowsOf(store).length;
  store.message('s', 'logox', 'assistant', 'A fresh reply', {activityId: 'main'});
  store.message('s', 'logox', 'assistant', 'And another one', {activityId: 'main'});
  const rows = rowsOf(store);
  assert.ok(unseenCount(rows, before) >= 2);
  assert.equal(unseenCount(rows, rows.length), 0);
  const baselines = {current: {} as Record<string, number>};
  assert.equal(timelineView(rowsOf(conversation()), 20, 80, null, baselines, 'logox').overlay.unseen, undefined);
  assert.equal(baselines.current.logox, rowsOf(conversation()).length, 'the baseline follows the end while reading there');
  const grown = timelineView(rows, 20, 80, {messageId: '__top__', line: 0}, baselines, 'logox');
  assert.equal(grown.overlay.unseen, unseenCount(rows, before));
});

test('the sticky header pins the user message that began the exchange being read, and switches as you scroll', () => {
  const rows = rowsOf(conversation(), 80), height = 20, width = 80;
  const heads = rows.map((row, index) => row.turnStart ? index : -1).filter(index => index >= 0);
  assert.equal(heads.length, 2, 'each user message marks its turn');
  const [first, second] = heads as [number, number];
  // The message is visible: nothing pinned.
  assert.equal(overlayView({rows, height, width, anchor: at(rows, 0, height)}).overlay.sticky, undefined);
  assert.equal(stickyIndex(rows, first), -1, 'the header is the top row');
  // Scrolled into the first answer: the first message is pinned in the top row.
  const mid = first + 6;
  const view = overlayView({rows, height, width, anchor: at(rows, mid, height)});
  assert.equal(view.overlay.sticky, first);
  const sticky = strip(encodeRow(view.rows[0]!, 0, null, width));
  assert.match(sticky, /^❯ /, 'the user rail glyph');
  assert.match(sticky, /First question about the parser/);
  assert.match(sticky, /◈ Logox +↑ Jump\s*$/);
  assert.equal(stringWidthOf(sticky), width, 'a full-width row');
  const pinned = view.rows[0] as SceneRow;
  const tint = (rows[first] as SceneRow).railColor || palette.user;
  const restBg = mixHex(tint, palette.bg, 0.1);
  assert.ok(pinned.segments!.every(s => s.bg === restBg), 'sticky turn header uses a translucent tinted glass band at rest');
  assert.equal(pinned.glow?.fadeMs, NAV_FADE_MS, 'sticky turn header matches the 180 ms navigation fade tempo');
  assert.equal(view.rows[1], viewport(rows, height, at(rows, mid, height)).rows[1], 'only the top row (y = 0) is covered');
  // Past the second message: the pin follows.
  const later = overlayView({rows, height, width, anchor: at(rows, second + 4, height)});
  assert.equal(later.overlay.sticky, second);
  assert.match(strip(encodeRow(later.rows[0]!, 0, null, width)), /Second question about the printer/);
  // The header of the next exchange is the top row: nothing is hidden under a stale pin.
  assert.equal(stickyIndex(rows, second), -1);
  // A narrow pin clips with an ellipsis.
  const narrow = overlayView({rows: rowsOf(conversation(), 30), height, width: 30, anchor: {messageId: '__top__', line: first + 6}});
  const pin = (width: number) => strip(encodeRow(overlayView({rows, height, width, anchor: at(rows, mid, height)}).rows[0]!, 0, null, width));
  assert.match(pin(49), /◈ +↑ Jump/);
  assert.doesNotMatch(pin(49), /Logox/);
  assert.doesNotMatch(pin(47), /Logox|↑ Jump/, 'hiding the hint does not bring the name back');
  assert.match(strip(encodeRow(narrow.rows[0]!, 0, null, 30)), /…\s*$/);
  assert.doesNotMatch(pin(30), /◈|Logox/);
});

test('clicking the sticky header puts that message at the top of the timeline', () => {
  const rows = rowsOf(conversation()), height = 12, width = 80;
  const first = rows.findIndex(row => row.turnStart);
  const anchor = {messageId: '__top__', line: first + 8} as Anchor;
  const view = overlayView({rows, height, width, anchor});
  const row = view.rows[0] as SceneRow;
  const act = actionAt(row, 10)!;
  assert.equal(act.kind, 'jump_message'); assert.equal(row.hover?.foldId, STICKY_ID);
  assert.equal(marginAt(view.rows, 0), undefined, 'no message buttons over ↑ Jump');
  const set: (Anchor | null)[] = [];
  clickTimeline({setAnchor: (next: Anchor | null) => {set.push(next);}} as never, act, row, {x: 10, y: 0} as never);
  assert.equal(set.length, 1);
  assert.equal(viewport(rows, height, set[0]!).start, first, 'the message header is now the first row');
  assert.equal(overlayView({rows, height, width, anchor: set[0]!}).overlay.sticky, undefined, 'and the pin goes away');
});

test('an actor window pins the assignment that started its round', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'techne', kind: 'actor', title: 'Port the parser', taskTitle: 'Port the parser', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'techne', 'user', 'Port the parser to the new token stream and keep the tests green', {activityId: 'a', inputKind: 'director', source: 'logox'});
  store.message('s', 'techne', 'assistant', lines('Working', 20), {activityId: 'a'});
  const rows = buildStageRows(store.getSnapshot(), 's', 'techne', 80, {}, null);
  const head = rows.findIndex(row => row.turnStart);
  assert.ok(head >= 0, 'the assignment header is a turn start');
  const view = overlayView({rows, height: 14, width: 80, anchor: {messageId: '__top__', line: head + 7}});
  assert.equal(view.overlay.sticky, head);
  assert.match(strip(encodeRow(view.rows[0]!, 0, null, 80)), /Logox · Port the parser.*⬡ Techne +↑ Jump/);
});

test('the hover fade eases over about 150 ms in a few frames, both ways, and is immediate without motion', () => {
  let state = undefined as ReturnType<typeof glowStep>['state'] | undefined;
  const levels: number[] = [];
  for (const t of [0, 40, 80, 120, 150, 190]) {const step = glowStep(state, true, 1000 + t, true); state = step.state; levels.push(step.level); if (t >= FADE_MS) assert.equal(step.busy, false);}
  assert.equal(levels[0], 0); assert.equal(levels.at(-1), 1);
  assert.ok(levels.every((value, i) => i === 0 || value >= levels[i - 1]!), 'monotonic rise');
  assert.ok(levels.slice(1, 4).every(value => value > 0 && value < 1), 'three frames in between');
  const out = glowStep(state, false, 2000, true);
  assert.equal(out.level, 1); assert.equal(out.busy, true);
  const half = glowStep(out.state, false, 2075, true);
  assert.ok(half.level < 1 && half.level > 0, 'fades back');
  assert.deepEqual(glowStep(undefined, false, 5, true), {state: {from: 0, to: 0, since: -Infinity}, level: 0, busy: false}, 'a control nobody hovers is idle');
  const instant = glowStep(undefined, true, 0, false);
  assert.equal(instant.level, 1); assert.equal(instant.busy, false);
});

test('light on glass rises slowly out of the dark and settles as gently; Retro Modern pins its message that way', () => {
  let state = undefined as ReturnType<typeof glowStep>['state'] | undefined;
  const levels = Array.from({length: 11}, (_, i) => {const step = glowStep(state, true, 1000 + LIGHT_MS * i / 10, true, LIGHT_MS, true); state = step.state; return step.level;});
  const steps = levels.slice(1).map((level, i) => level - levels[i]!);
  assert.equal(levels[0], 0); assert.equal(levels.at(-1), 1); assert.ok(steps.every(step => step > 0));
  assert.ok(steps[0]! < 0.04 && steps[9]! < 0.04 && Math.max(...steps) === Math.max(steps[4]!, steps[5]!), steps.join());
  const before = {name: activeTheme(), family: activeThemeFamily()}, rows = rowsOf(conversation());
  try {
    setActiveTheme('moonlight', 'retro-modern'); applyTheme();
    const row = overlayView({rows, height: 20, width: 80, anchor: at(rows, 8, 20)}).rows[0] as SceneRow;
    assert.deepEqual([row.glow?.fadeMs, row.glow?.soft], [LIGHT_MS, true]);
    const look = (level: number) => row.glow!.paint(level).map(part => [part.text, !!part.bold, !!part.underline]);
    assert.deepEqual(look(1), look(0), 'only colours change on the way');
  } finally {setActiveTheme(before.name, before.family); applyTheme();}
});

test('the plane repaints the single-row sticky glass bar through the 180 ms dark-to-bright fade and settles cleanly', async () => {
  const rows = rowsOf(conversation()), height = 20, width = 80;
  const view = overlayView({rows, height, width, anchor: at(rows, 8, height)});
  assert.equal(view.rows[1], viewport(rows, height, at(rows, 8, height)).rows[1], 'only row 0 is replaced by the sticky header');
  const tint = (rows[view.overlay.sticky!] as SceneRow).railColor || palette.user;
  const restBg = mixHex(tint, palette.bg, 0.1);
  const peakBg = mixHex(tint, palette.bg, 0.22);
  assert.equal((view.rows[0] as SceneRow).glow?.fadeMs, NAV_FADE_MS);
  assert.equal(NAV_FADE_MS, 180);
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  plane.afterInkWrite('\x1b[?1049h');
  const frame = (hovered: string | null, motion = true) => ({rows: view.rows, start: view.start, width, height, selection: null, motion, hoveredFoldId: hovered});
  plane.present(frame(null)); plane.flush();
  const headerSegments = () => (plane.rows[0] as SceneRow).segments!;
  const restText = strip(headerSegments().map(s => s.text).join(''));
  assert.match(restText, /◈ Logox +↑ Jump\s*$/);
  const bgs = () => headerSegments().map(s => s.bg ?? '').join(',');
  const restBgs = bgs();
  assert.ok(headerSegments().every(s => s.bg === restBg), 'resting glass bar uses 10% tint bg');
  const restJump = headerSegments().find(s => s.text.includes('↑ Jump'))!;
  assert.equal(restJump.color, mixHex(tint, restBg, 0.55));
  assert.ok(!restJump.underline, '↑ Jump is not underlined at rest');
  writes.length = 0;
  plane.present(frame(STICKY_ID));
  const first = bgs();
  await waitFor(async () => bgs(), value => value !== first, {timeoutMs: 2000, label: 'a fade frame'});
  const seen = new Set([first]);
  await waitFor(async () => {seen.add(bgs()); return seen.size;}, count => count >= 3, {timeoutMs: 2000, label: 'several fade frames'});
  await waitFor(async () => {const before = bgs(); await delay(80); return before === bgs();}, same => same, {timeoutMs: 3000, label: 'the fade settles'});
  assert.notEqual(bgs(), restBgs, 'the sticky glass bar brightens on hover');
  assert.ok(writes.length >= 3, 'each fade frame is its own write');
  assert.ok(headerSegments().every(s => s.bg === peakBg), 'hovered glass bar settles at 22% tint bg');
  const hoverText = strip(headerSegments().map(s => s.text).join(''));
  assert.match(hoverText, /◈ Logox +↑ Jump\s*$/, 'active speaker tag stays intact on hover');
  const hoverBody = headerSegments().find(s => s.text.includes('First question'))!;
  assert.equal(hoverBody.color, mixHex(palette.fg, peakBg, 1));
  const hoverJump = headerSegments().find(s => s.text.includes('↑ Jump'))!;
  assert.equal(hoverJump.color, mixHex(tint, peakBg, 1));
  assert.equal(hoverJump.underline, true, '↑ Jump underlines past mid-fade');
  plane.present(frame(null));
  await waitFor(async () => bgs(), value => value === restBgs, {timeoutMs: 3000, label: 'fades back'});
  assert.ok(headerSegments().every(s => s.bg === restBg));
  plane.present(frame(STICKY_ID, false));
  assert.ok(headerSegments().every(s => s.bg === peakBg), 'without motion the hover applies immediately');
  plane.dispose();
});

test('expanded chat block pinned foldStickyRow keeps its expanded background tint and single-row footprint', () => {
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'a', ownerId: 'kalon', kind: 'actor', title: 'Check peer', status: 'running', stage: 'x', detail: ''});
  store.message('s', 'kalon', 'user', 'Check the peer message', {activityId: 'a', inputKind: 'director', source: 'logox'});
  store.message('s', 'kalon', 'user', '[Message from techne]\n' + lines('Detailed peer update', 16), {activityId: 'a', inputKind: 'collaboration', source: 'techne'});
  const snap = store.getSnapshot();
  const peerMsg = snap.messages.find(m => m.inputKind === 'collaboration')!;
  const rows = buildStageRows(snap, 's', 'kalon', 80, {[peerMsg.id + '-more']: true}, null);
  const foldHead = rows.findIndex(row => (row as SceneRow).foldHead);
  assert.ok(foldHead >= 0, 'open peer block marks its foldHead');
  const view = overlayView({rows, height: 20, width: 80, anchor: {messageId: '__top__', line: foldHead + 4}});
  assert.equal(view.overlay.sticky, foldHead);
  const pinned = view.rows[0] as SceneRow;
  assert.ok(pinned.segments!.every(s => Boolean(s.bg)), 'foldStickyRow preserves expanded background tint');
  assert.equal(view.rows[1], viewport(rows, 20, {messageId: '__top__', line: foldHead + 4}).rows[1], 'foldStickyRow covers only row 0');
});

// -- the whole app: End and Enter on an empty composer, the mouse on the pill, the wheel, the sticky header on screen ------------------------------------

class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}
function mount(store: RuntimeStore, height = 24, width = 80) {
  const input = new Input(), output = new TerminalScreen();
  output.columns = width; output.rows = height;
  const instance = renderTerminal(<App projectRoot={process.cwd()} stage sessionId="s" store={store} onSubmit={async () => {}} onCancel={() => {}} onClose={async () => {}}/>,
    {stdout: output, stdin: input, stderr: output, interactive: true, alternateScreen: true, incrementalRendering: true, patchConsole: false, exitOnCtrlC: false});
  const settle = async (ms = 80) => {await delay(ms); await instance.waitUntilRenderFlush();};
  const key = async (text: string) => {input.write(text); await settle();};
  const mouse = async (kind: number, x: number, y: number, release = false) => key(`\x1b[<${kind};${x + 1};${y + 1}${release ? 'm' : 'M'}`);
  return {output, settle, key, mouse, input, async close() {instance.unmount(); await instance.waitUntilExit(); input.destroy(); output.destroy();}};
}
const screen = (output: TerminalScreen) => output.lines.join('\n');

test('wheel and direct stream update the jump rule before hover and keep it through composer renders', async () => {
  const store = conversation();
  const id = store.getSnapshot().messages.at(-1)!.id;
  const structure = store.structureRevision;
  // Leave room for the perched actors so renderTerminal can skip an unchanged dock.
  const ui = mount(store, 32, 160);
  try {
    await ui.settle();
    await ui.mouse(64, 6, 4);
    const rule = await waitFor(() => ui.output.lines.find(row => row.includes('↓ Latest · End')), Boolean, {label: 'wheel leaves the bottom'});
    assert.equal(rule!.indexOf(' ↓'), rulePill(159, undefined, 0)!.x, 'the jump stays dead-centered when clear of the perch');
    store.appendMessage(id, '\n\nA streamed paragraph below the viewport.');
    store.flush();
    assert.equal(store.structureRevision, structure, 'only the direct stream received the append');
    const label = '↓ 1 new · End';
    await waitFor(() => screen(ui.output), text => text.includes(label), {label: 'stream updates the rule alone'});
    for (const key of ['a', 'b']) {
      await ui.key(key);
      assert.ok(screen(ui.output).includes(label), 'typing must preserve the live count');
    }
    ui.input.write('c');
    store.appendMessage(id, '\n\nAnother chunk in the same reply.');
    store.flush();
    await waitFor(() => screen(ui.output), text => text.includes('abc'), {label: 'input and streamed append in one turn'});
    assert.ok(screen(ui.output).includes(label));
    await ui.key('\x05');
    await waitFor(() => screen(ui.output), text => !text.includes('↓') && text.includes('A streamed paragraph'), {label: 'follow the live tail'});
  } finally {await ui.close();}
});

test('first hover after a wheel scroll brightens the zero-fill label and mirrors a ten-cell actor halo through a re-render', async () => {
  const level = chalk.level; chalk.level = 3;
  const ui = mount(conversation());
  try {
    await ui.settle();
    await ui.mouse(64, 6, 4);
    const line = await waitFor(() => ui.output.lines.find(row => row.includes('↓ Latest · End')), Boolean);
    const y = ui.output.lines.indexOf(line!), x = line!.indexOf(' ↓'), end = x + ' ↓ Latest · End '.length;
    const colors = () => ui.output.foregroundColors[y]!;
    const rest = colors();
    const accent = palette.accent;
    const backgrounds = () => ui.output.backgroundColors[y]!;
    const ruleBg = backgrounds()[x - 11];
    const assertZeroFill = () => {
      assert.deepEqual(backgrounds().slice(x - 10, end + 10), Array(end - x + 20).fill(ruleBg));
    };
    assertZeroFill();
    assert.equal(rest[x + 1], mixHex(accent, palette.bg, 0.72));
    assert.equal(rest[x + 3], mixHex(palette.fg, palette.bg, 0.68));
    assert.equal(rest[end - 2], mixHex(palette.muted, palette.bg, 0.72));
    assert.deepEqual(rest.slice(x - 10, x), Array(10).fill(accent.toLowerCase()));
    assert.deepEqual(rest.slice(end, end + 10), Array(10).fill(accent.toLowerCase()));
    const peak = mixHex(palette.strong, accent, 0.45);
    const right = JUMP_HALO_WEIGHTS.map(weight => jumpHaloColor(accent, accent, weight, 1));
    const left = [...right].reverse();
    ui.input.write(`\x1b[<35;${x + 2};${y + 1}M`);
    await waitFor(() => colors()[x + 1], value => value !== rest[x + 1] && value !== peak, {label: 'intermediate jump glow'});
    assertZeroFill();
    await ui.key('a');
    await waitFor(() => colors()[x + 1], value => value === peak, {label: 'full arrow glow'});
    // The arrow reaches its last colour a frame before the halo does.
    await waitFor(() => colors().slice(end, end + 10).join(), value => value === right.join(), {label: 'full halo'});
    assertZeroFill();
    assert.equal(colors()[x + 3], peak);
    assert.equal(colors()[end - 2], accent.toLowerCase());
    assert.deepEqual(colors().slice(x - 10, x), left);
    assert.deepEqual(colors().slice(end, end + 10), right);
    assert.equal(colors()[x - 11], rest[x - 11]);
    assert.equal(colors()[end + 10], rest[end + 10]);
    assert.equal(ui.output.lines[y], line);
    await ui.mouse(35, 0, y);
    await waitFor(() => colors()[x + 1], value => value === rest[x + 1], {label: 'arrow fades back'});
    assertZeroFill();
    assert.deepEqual(colors().slice(x - 10, end + 10), rest.slice(x - 10, end + 10));
  } finally {chalk.level = level; await ui.close();}
});

test('in the app: PageUp shows the pill and the pinned message; End and Enter jump back; a click on the pill jumps; typed text keeps End for the composer', async () => {
  const level = chalk.level; chalk.level = 3;
  const ui = mount(conversation());
  try {
    await ui.settle(200);
    assert.doesNotMatch(screen(ui.output), /↓ Latest/, 'at the bottom there is no pill');
    await ui.key('\x1b[5~'); await ui.key('\x1b[5~');
    await waitFor(async () => screen(ui.output), text => /↓ Latest · End/.test(text), {timeoutMs: 5000, label: 'the pill after scrolling up'});
    assert.match(screen(ui.output), /─ ↓ Latest · End ─/);
    await ui.key('\x1b[F');
    await waitFor(async () => screen(ui.output), text => !/↓ Latest/.test(text), {timeoutMs: 5000, label: 'End jumps to the bottom'});
    await ui.key('\x1b[5~'); await ui.key('\x1b[5~');
    await waitFor(async () => screen(ui.output), text => /↓ Latest/.test(text), {timeoutMs: 5000, label: 'up again'});
    await ui.key('\r');
    await waitFor(async () => screen(ui.output), text => !/↓ Latest/.test(text), {timeoutMs: 5000, label: 'Enter on an empty composer jumps'});
    await ui.key('\x1b[5~'); await ui.key('\x1b[5~');
    await waitFor(async () => screen(ui.output), text => /↓ Latest/.test(text), {timeoutMs: 5000, label: 'up a third time'});
    const lines = ui.output.lines;
    const y = lines.findIndex(line => /─ ↓ Latest · End ─/.test(line));
    assert.ok(y > 0);
    const x = lines[y]!.indexOf('↓');
    const rest = ui.output.foregroundColors[y]![x + 3];
    await ui.mouse(35, x, y);
    await waitFor(() => ui.output.foregroundColors[y]![x + 3], color => color !== rest, {label: 'jump hover brightens the label'});
    assert.equal(ui.output.lines[y], lines[y]);
    await ui.mouse(0, x, y); await ui.mouse(0, x, y, true);
    await waitFor(async () => screen(ui.output), text => !/↓ Latest/.test(text), {timeoutMs: 5000, label: 'a click on the pill jumps'});
    // With a draft, End belongs to the composer.
    await ui.key('\x1b[5~'); await ui.key('\x1b[5~');
    await waitFor(async () => screen(ui.output), text => /↓ Latest/.test(text), {timeoutMs: 5000, label: 'up a fourth time'});
    await ui.key('hello'); await ui.key('\x1b[F');
    assert.match(screen(ui.output), /↓ Latest/, 'End moved the caret, not the timeline');
  } finally {chalk.level = level; await ui.close();}
});

test('in the app: scrolling into an answer pins the question; clicking the pin scrolls to it', async () => {
  const ui = mount(conversation(), 20);
  try {
    await ui.settle(200);
    for (let i = 0; i < 40 && !/↑ Jump/.test(ui.output.lines[0] ?? ''); i++) await ui.mouse(64, 10, 5);
    await ui.settle(200);
    const pinned = ui.output.lines[0] ?? '';
    assert.match(pinned, /^❯ You.*question.*↑ Jump/, 'the top row is the pinned user message: ' + pinned);
    await ui.mouse(35, 6, 0); await ui.mouse(0, 6, 0); await ui.mouse(0, 6, 0, true);
    await ui.settle(300);
    const after = ui.output.lines[0] ?? '';
    assert.match(after, /^❯ You/, 'the message header is the top row after the click: ' + after);
    assert.doesNotMatch(after, /↑ Jump/, 'the pin itself is gone once its message is on screen');
    assert.match(ui.output.lines[1] ?? '', /question|Second|First/, 'the message text follows');
  } finally {await ui.close();}
});

function stringWidthOf(text: string): number {return [...text].length;}

test('the sticky header preserves hardware scrolling and leaves the composer to Ink', () => {
  const rows = rowsOf(conversation()), height = 20, width = 80;
  const first = rows.findIndex(row => row.turnStart);
  const writes: string[] = [];
  const plane = new TerminalPlane(text => writes.push(text));
  plane.afterInkWrite('\x1b[?1049h');
  const frame = (line: number) => {const view = overlayView({rows, height, width, anchor: {messageId: '__top__', line}}); return {rows: view.rows, start: view.start, width, height, selection: null};};
  plane.present(frame(first + 4)); plane.flush();
  writes.length = 0;
  plane.present(frame(first + 6)); plane.flush();
  const out = writes.join('');
  assert.ok(out.includes(`[1;${height}r[2S[r`), 'a region scroll, not a repaint of every row');
  assert.doesNotMatch(strip(out), /Latest · End/, 'the plane never paints a jump control over the timeline');
  plane.dispose();
});
