import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {act} from 'react';
import {workbenchFrame} from '../src/commands/workbench.js';
import {palette} from '../src/tui/appearance/theme.js';
import {WorkbenchPage} from '../src/tui/panels/workbench-page.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {workbenchFixture} from './workbench-fixture.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

async function open(t: test.TestContext, actorId: string | null = null, rows = 15, columns = 84) {
  const screen = new TerminalScreen(), input = new Input(), snapshot = workbenchFixture();
  screen.columns = columns; screen.rows = rows;
  const listeners = new Set<(event: SgrMouseEvent) => void>(), reads: string[] = [];
  let instance!: ReturnType<typeof renderTerminal>, closed = false;
  await act(async () => {
    instance = renderTerminal(<MouseHost subscribe={fn => {listeners.add(fn); return () => {listeners.delete(fn);};}} color={palette.accent}>
      <WorkbenchPage view={{actorId, snapshot}} width={columns} height={rows} onClose={() => {closed = true;}}
        telemetry={async window => {
          reads.push(window.label);
          return {...snapshot.telemetry!, window, coverage: {...snapshot.telemetry!.coverage, sessionsIncluded: 42}};
        }}/>
    </MouseHost>, {stdin: input, stdout: screen, stderr: screen, interactive: true, alternateScreen: true,
      patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  t.after(async () => {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); screen.destroy();});
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const text = () => screen.lines.join('\n');
  const key = async (value: string) => {
    await act(async () => {input.write(value);});
    await flush();
  };
  const mouse = async (label: string, action: SgrMouseEvent['action'] = 'press') => {
    const y = screen.lines.findIndex(line => line.includes(label));
    assert.ok(y >= 0, label + '\n' + text());
    const x = screen.lines[y]!.indexOf(label);
    await act(async () => {for (const fn of listeners) fn({x, y, button: 0, action});});
    await flush();
  };
  await flush();
  return {text, mouse, key, reads, closed: () => closed};
}

test('Team roster restores the scrolled card after keyboard drill, horizontal switch and actor menu', async t => {
  const ui = await open(t);
  assert.match(ui.text(), /❯ Logox/);
  await ui.key('\x1b[B'); await ui.key('\x1b[B');
  const roster = ui.text();
  assert.match(roster, /❯ Techne/);
  assert.doesNotMatch(roster, /Shared:/);
  await ui.key('\r');
  assert.match(ui.text(), /Workbench · techne/);
  assert.doesNotMatch(ui.text(), /Telemetry|Evals/);
  await ui.key(']');
  assert.match(ui.text(), /Workbench · kalon/);
  await ui.mouse('[Actor ▾]');
  await ui.mouse('Aletheia');
  assert.match(ui.text(), /Workbench · aletheia/);
  await ui.mouse('[◀ Team]');
  assert.equal(ui.text(), roster);
  await ui.mouse('Techne');
  assert.match(ui.text(), /Workbench · techne/);
  await ui.mouse('Esc Back');
  assert.equal(ui.text(), roster);
  await ui.mouse('Esc Close');
  assert.equal(ui.closed(), true);
});

test('Programs and Growth jump by assetId, preserve origin, and use independent team outcomes', async t => {
  const ui = await open(t, 'techne', 22);
  await ui.mouse('Programs');
  await ui.key('\r');
  assert.match(ui.text(), /Workbench · Team/);
  assert.match(ui.text(), /❯ Assets/);
  assert.match(ui.text(), /Asset: program:design\/render/);
  assert.match(ui.text(), /Checked revision: old-revision/);
  assert.match(ui.text(), /3 returned/);
  await ui.mouse('[◀ techne]');
  assert.match(ui.text(), /❯ Programs/);
  await ui.mouse('Growth');
  assert.match(ui.text(), /Offloads: unknown/);
  assert.match(ui.text(), /\/undo: 0/);
  assert.doesNotMatch(ui.text(), /kalon|P95|3 returned/);
  await ui.key('\x1b[F');
  await ui.mouse('tool:mcp:demo:render');
  assert.match(ui.text(), /Asset: tool:mcp:demo:render/);
  assert.match(ui.text(), /P50 100 \/ P95 250 ms · n=8/);
  assert.match(ui.text(), /techne ×2 · kalon ×8/);
  await ui.mouse('render · 7 top-level');
  assert.doesNotMatch(ui.text(), /P50 100/);
  await ui.mouse('render · 7 top-level', 'move');
  assert.match(ui.text(), /sub-calls ▸/);
  await ui.key('\r');
  assert.match(ui.text(), /sub-calls ▾/);
  await ui.mouse('Esc Back');
  assert.match(ui.text(), /❯ Growth/);
  await ui.mouse('skill:project:lighting');
  assert.match(ui.text(), /Asset: skill:project:lighting/);
  assert.match(ui.text(), /Visible to: techne/);
});

test('window controls reuse the snapshot, show partial coverage and isolate historical eval spend', async t => {
  const ui = await open(t, null, 26);
  await ui.mouse('Telemetry');
  assert.match(ui.text(), /3 sessions · 2 pending or stale · unknown: offloads/);
  assert.match(ui.text(), /10.0% hit/);
  assert.match(ui.text(), /USD 4 estimated · EUR 3 estimated/);
  await ui.mouse('30d');
  assert.match(ui.text(), /42 sessions/);
  await ui.key(']'); await ui.key(']'); await ui.key(']'); await ui.key(']');
  assert.deepEqual(ui.reads, ['30d', 'all', 'session']);
  await ui.mouse('Evals');
  assert.match(ui.text(), /Isolated · Read-only snapshot/);
  assert.match(ui.text(), /Quick \(T04\+T09\)/);
  assert.match(ui.text(), /fresh\*: 70 · reused from baseline-demo/);
  assert.match(ui.text(), /Historical baseline: USD 9 estimated/);
  assert.match(ui.text(), /Actual run usage: USD 2 estimated/);
  assert.match(ui.text(), /Replay: verified/);
  await ui.mouse('T04', 'wheel_down');
  assert.match(ui.text(), /program:design\/render/);
});

test('compact tab strips cycle by mouse and actor switching keeps the current tab', async t => {
  const ui = await open(t, 'techne', 14, 38);
  assert.match(ui.text(), /Overview · 1\/4/);
  await ui.mouse('Overview');
  assert.match(ui.text(), /Programs · 2\/4/);
  await ui.key('a');
  await ui.key('\x1b[B');
  await ui.key('\r');
  assert.match(ui.text(), /Programs · 2\/4/);
  assert.match(ui.text(), /No programs recorded/);
  await ui.mouse('[◀ Team]');
  assert.match(ui.text(), /Workbench · Team/);
});

test('detached projections preserve tab ownership, decisions, paired runs and unknowns', () => {
  const s = workbenchFixture(), r = s.reports[0]!;
  const page = workbenchFrame(null, {...s, reports: [{...r, tier: 'full', replayStatus: 'mismatch', freshBaseline: {source: 'paired'}}]});
  assert.deepEqual(page.tabs.map(t => t.id), ['overview', 'assets', 'telemetry', 'evals']);
  assert.match(page.tabs[3]!.lines.join('\n'), /Full[\s\S]*Replay: mismatch[\s\S]*fresh: unknown · paired/);
  assert.match(page.tabs[1]!.lines.join('\n'), /Decisions[\s\S]*Reason: Readable[\s\S]*Provenance: review[\s\S]*Date: 2026-06-01[\s\S]*Trigger scope: src/);
  const actor = workbenchFrame('techne', s);
  assert.match(actor.tabs[2]!.lines.join('\n'), /lighting · project · stale[\s\S]*Visible to: techne/);
  assert.match(actor.tabs[3]!.lines.join('\n'), /100 in[\s\S]*50.0% coverage[\s\S]*Rework: unknown/);
  assert.doesNotMatch(actor.tabs[3]!.lines.join('\n'), /200 in|By actor|P95|kalon/);
});
