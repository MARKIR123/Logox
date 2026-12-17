import test from 'node:test';
import assert from 'node:assert/strict';
import {act} from 'react';
import {render} from 'ink';
import chalk from 'chalk';
import {PassThrough} from 'node:stream';
import {App} from '../src/tui/app.js';
import {TerminalPlaneContext} from '../src/tui/terminal/terminal.js';
import {TerminalPlane, type PlaneFrame} from '../src/tui/terminal/terminal-plane.js';
import type {SceneRow} from '../src/tui/timeline/scene.js';
import {RowDocument} from '../src/tui/timeline/row-document.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {builtinActors} from '../src/actors/builtins.js';
import {applyTheme, palette} from '../src/config/theme-palette.js';
import {TerminalScreen} from './terminal-screen.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {
  isTTY = true;
  setRawMode(): this {return this;}
  ref(): this {return this;}
  unref(): this {return this;}
}
class CapturedPlane extends TerminalPlane {
  captured: PlaneFrame | undefined;
  constructor() {super(() => {});}
  override present(frame: PlaneFrame): void {super.present(frame); this.captured = frame;}
  override get rows() {return this.captured?.rows ?? [];}
  override get time() {return 100;}
}

test('typing keeps the direct streaming frame until a layout change needs a fresh paint', async () => {
  const input = new Input(), output = new TerminalScreen(), plane = new CapturedPlane();
  const store = new RuntimeStore();
  store.activities.create({sessionId: 's', activityId: 'live', ownerId: 'logox', kind: 'director',
    title: 'Reply', status: 'running', stage: 'Replying', detail: ''});
  const id = store.message('s', 'logox', 'assistant', 'Stream probe', {activityId: 'live'});
  const director = builtinActors.find(actor => actor.id === 'logox')!;
  const props = {store, sessionId: 's', stage: true, getActors: () => builtinActors,
    getStatus: () => ({ownerId: director.id, name: director.name, color: director.color, state: 'Ready', context: {tokens: 20, window: 100}}),
    onSubmit: async () => {}, onCancel: () => {}, onClose: async () => {}};
  let instance: ReturnType<typeof render> | undefined;
  const flush = () => act(async () => {await instance!.waitUntilRenderFlush();});
  try {
    await act(async () => {instance = render(<TerminalPlaneContext.Provider value={plane}><App projectRoot={process.cwd()} {...props}/></TerminalPlaneContext.Provider>,
      {stdin: input, stdout: output, stderr: output, interactive: true, patchConsole: false, exitOnCtrlC: false});});
    await flush();
    await act(async () => {input.write('a');});
    await flush();
    await act(async () => {store.appendMessage(id, ' updated'); store.flush();});
    const pushed = plane.captured;
    assert.ok(pushed?.streaming && pushed.rows.some(row => row.text.includes('probe updated')));
    await act(async () => {input.write('b');});
    await flush();
    assert.ok(output.lines.some(line => line.includes('ab')), 'the composer echoed both keys');
    assert.equal(plane.captured, pushed, 'a composer-only update must not resubmit the stream');
    await act(async () => {store.message('s', 'logox', 'assistant', 'New message');});
    await flush();
    assert.notEqual(plane.captured, pushed);
    assert.ok(plane.rows.some(row => row.text.includes('New message')));
  } finally {
    if (instance) {await act(async () => {instance!.unmount();}); await instance.waitUntilExit();}
    plane.dispose(); input.destroy(); output.destroy();
  }
});

test('a live theme change updates the Logox title, composer and footer with stable runtime data', async t => {
  const repaint = t.mock.method(RowDocument.prototype, 'invalidateAppearance');
  const previous = {...palette}, input = new Input(), output = new TerminalScreen(), plane = new CapturedPlane();
  const previousChalkLevel = chalk.level;
  const store = new RuntimeStore();
  store.message('s', 'logox', 'assistant', 'Theme switch probe');
  const snapshot = store.getSnapshot();
  const director = builtinActors.find(actor => actor.id === 'logox')!;
  const status = {ownerId: director.id, name: director.name, color: director.color, state: 'Ready', context: {tokens: 20, window: 100}};
  const props = {store, sessionId: 's', stage: true, getActors: () => builtinActors,
    getStatus: () => status, onSubmit: async () => {}, onCancel: () => {}, onClose: async () => {}};
  const view = () => <TerminalPlaneContext.Provider value={plane}><App projectRoot={process.cwd()} {...props}/></TerminalPlaneContext.Provider>;
  const color = () => {
    const row = plane.rows.find(row => row.text.includes('Theme switch probe')) as SceneRow | undefined;
    assert.ok(row, 'History frame contains the assistant body');
    return row.segments?.find(segment => segment.text.includes('Theme switch probe'))?.color;
  };
  const outputColor = (content: RegExp) => {
    const codes = [...output.text.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m([^\x1b]*)/g)];
    const rgb = codes.findLast(match => content.test(match[4]!))?.slice(1, 4);
    return rgb && '#' + rgb.map(channel => Number(channel).toString(16).padStart(2, '0')).join('');
  };
  const assertAccent = (accent: string) => {
    const header = plane.rows.find(row => row.railGlyph === '◈');
    assert.equal(header?.railColor, accent, 'Timeline speaker header');
    assert.equal(outputColor(/❯ /), accent, 'Composer prompt');
    assert.equal(outputColor(/────/), accent, 'Composer border');
    assert.equal(outputColor(/Logox/), accent, 'Statusbar role');
    assert.equal(outputColor(/^█{3}$/), accent, 'Statusbar context fill');
  };
  let instance: ReturnType<typeof render> | undefined;
  try {
    chalk.level = 3;
    applyTheme({fg: '#112233', accent: '#6699bb'});
    await act(async () => {instance = render(view(), {stdin: input, stdout: output, stderr: output,
      interactive: true, patchConsole: false, exitOnCtrlC: false, maxFps: 100});});
    await act(async () => {await instance!.waitUntilRenderFlush();});
    assert.equal(color(), '#112233');
    assertAccent('#6699bb');
    output.text = '';
    await act(async () => {
      applyTheme({fg: '#445566', accent: '#e8b476'});
      instance!.rerender(view());
    });
    await act(async () => {await instance!.waitUntilRenderFlush();});
    assert.equal(store.getSnapshot(), snapshot, 'No message or runtime change triggers this refresh');
    assert.equal(repaint.mock.callCount(), 1, 'a mounted actor view repaints its existing document');
    assert.equal(color(), '#445566');
    assertAccent('#e8b476');
  } finally {
    if (instance) {await act(async () => {instance!.unmount();}); await instance.waitUntilExit();}
    plane.dispose(); input.destroy(); output.destroy(); applyTheme(previous); chalk.level = previousChalkLevel;
  }
});
