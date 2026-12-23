import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {AssetHistory} from '../src/store/asset-history.js';
import test from 'node:test';
import {act} from 'react';
import {workbenchBlocks, workbenchFrame} from '../src/commands/workbench.js';
import {WorkbenchEvals, type WorkbenchEvalActions} from '../src/commands/workbench-evals.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {palette} from '../src/tui/appearance/theme.js';
import type {WorkbenchProviders} from '../src/commands/workbench-model.js';
import {WorkbenchPage} from '../src/tui/panels/workbench-page.js';
import {compactTabStep, tabRow} from '../src/tui/components/tab-row.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {workbenchFixture} from './workbench-fixture.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

async function open(t: test.TestContext, actorId: string | null = null, rows = 15, columns = 84, snapshot = workbenchFixture(),
  evals?: WorkbenchEvalActions, loading = false, focus: {focusActorId?: string; assetId?: string} = {}, history?: WorkbenchProviders['history']) {
  const screen = new TerminalScreen(), input = new Input();
  screen.columns = columns; screen.rows = rows;
  const listeners = new Set<(event: SgrMouseEvent) => void>(), reads: string[] = [];
  let instance!: ReturnType<typeof renderTerminal>, closed = false;
  const page = (pending: boolean) =>
    <MouseHost subscribe={fn => {listeners.add(fn); return () => {listeners.delete(fn);};}} color={palette.accent}>
      <WorkbenchPage history={history} view={pending ? {actorId, ...focus} : {actorId, snapshot, ...focus}} width={columns} height={rows} evals={evals} onClose={() => {closed = true;}}
        telemetry={async window => {
          reads.push(window.label);
          return {...snapshot.telemetry!, window,
            ...(window.label === 'session' && {daily: snapshot.telemetry!.daily?.slice(-1) ?? []}), coverage: {...snapshot.telemetry!.coverage, sessionsIncluded: 42}};
        }}/>
    </MouseHost>;
  await act(async () => {
    instance = renderTerminal(page(loading), {stdin: input, stdout: screen, stderr: screen, interactive: true, alternateScreen: true,
      patchConsole: false, exitOnCtrlC: false, maxFps: 100});
  });
  t.after(async () => {await act(async () => {instance.unmount();}); await instance.waitUntilExit(); input.destroy(); screen.destroy();});
  const flush = async () => {await act(async () => {await instance.waitUntilRenderFlush();});};
  const text = () => screen.lines.join('\n');
  const key = async (value: string) => {
    await act(async () => {
      input.write(value);
      // Ink waits for a possible escape sequence before delivering a standalone Esc.
      if (value === '\x1b') await new Promise(resolve => setTimeout(resolve, 120));
    });
    await flush();
  };
  const point = async (x: number, y: number, action: SgrMouseEvent['action'] = 'press') => {
    await act(async () => {for (const fn of listeners) fn({x, y, button: 0, action});});
    await flush();
  };
  await flush();
  const mouse = async (label: string, action: SgrMouseEvent['action'] = 'press') => {
    const y = screen.lines.findIndex(line => line.includes(label));
    assert.ok(y >= 0, label + '\n' + text());
    await point(displayWidth(screen.lines[y]!.split(label)[0]!), y, action);
  };
  const resolve = async () => {
    await act(async () => {instance.rerender(page(false));});
    await flush();
  };
  return {text, mouse, point, key, reads, resolve, closed: () => closed};
}

function editionFixture(reads: string[]) {
  const s = workbenchFixture();
  return {snapshot: {...s, tools: [...s.tools, {name: 'Read', assetId: 'tool:Read', current: true, public: true}]},
    history: async (id: string) => {
      reads.push(id);
      const files = ['SKILL.md'];
      return [
        {revision: 'ae73be06112', at: Date.UTC(2026, 11, 21, 13, 12), event: 'Updated', actor: 'techne', files,
          diff: async () => {reads.push('diff'); return '@@ -2 +2 @@\n-Use local time\n+Use UTC\n' + ' context\n'.repeat(32) + ' end of file';}},
        {revision: '31a99b11288', at: Date.UTC(2026, 11, 20, 11, 42), event: 'Created', actor: 'kalon', files,
          diff: async () => {reads.push('first'); return 'Use local time';}},
      ];
    }};
}

test('version history reads persisted skill, tool and program patches through the last row', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-editions-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const archive = new AssetHistory(dir), {snapshot} = editionFixture([]);
  for (const [assetId, kind] of [['skill:project:lighting', 'Skill'], ['tool:Read', 'Tool'], ['program:design/render', 'Program']] as const) {
    const path = 'src/fixtures/long/path/' + kind + '.txt';
    await archive.observe(assetId, 'a'.repeat(64), [{path, bytes: Buffer.from('old\n')}], 'Original');
    await archive.observe(assetId, 'b'.repeat(64), [{path, bytes: Buffer.from('line\n'.repeat(40) + kind + ' final line\n')}], 'Edited\u202e', 'techne');
    let pending: Promise<unknown> | undefined;
    function track<T>(job: Promise<T>) {pending = job; return job;}
    const ui = await open(t, 'techne', 18, 38, snapshot, undefined, false, {assetId}, id =>
      track(archive.list(id).then(entries => entries.map(item => ({...item, diff: () => track(item.diff())})))));
    await ui.key('v');
    await act(async () => {await pending;});
    await ui.resolve();
    assert.match(ui.text(), /bbbbbbbbbb[\s\S]*Edited[\s\S]*aaaaaaaaaa/);
    assert.doesNotMatch(ui.text(), /\u202e/);
    await ui.key('\r');
    await act(async () => {await pending;});
    await ui.resolve();
    assert.ok(ui.text().split('Index:')[0]!.replace(/[┃\s]/g, '').includes(path), ui.text());
    assert.doesNotMatch(ui.text(), /final line/);
    await ui.key('\x1b[F');
    assert.ok(ui.text().includes('+' + kind + ' final line'), ui.text());
  }
});

test('version history opens the selected skill on demand, folds the patch and restores the source card', async t => {
  const reads: string[] = [];
  const {snapshot, history} = editionFixture(reads);
  const ui = await open(t, 'techne', 16, 38, snapshot, undefined, false, {}, history);
  await ui.key('\t'); await ui.key('\r');
  assert.match(ui.text(), /v Versions/);
  assert.deepEqual(reads, []);
  await ui.key('v');
  assert.deepEqual(reads, ['skill:project:lighting']);
  assert.match(ui.text(), /2026-12-21 13:12 +ae73be0611[\s\S]*Updated · techne/);
  await ui.key('\r');
  assert.match(ui.text(), /31a99b1128 → ae73be0611[\s\S]*-Use local time\s+\+Use UTC/);
  await ui.key('\x1b[F');
  assert.match(ui.text(), /end of file/);
  await ui.key('\x1b'); await ui.key('\x1b[B'); await ui.key('\r');
  assert.match(ui.text(), /First record · 31a99b1128[\s\S]*Use local time/);
  assert.deepEqual(reads, ['skill:project:lighting', 'diff', 'first']);
  await ui.key('\x1b'); await ui.key('\x1b');
  assert.match(ui.text(), /v Versions/);
  await ui.key('\x1b');
  assert.match(ui.text(), /❯ lighting/);
});

test('version history is local for a direct tool, accessible from Programs and the split Assets preview', async t => {
  const reads: string[] = [], {snapshot: s, history} = editionFixture(reads);
  const tool = await open(t, 'techne', 20, 84, s, undefined, false, {assetId: 'tool:Read'}, history);
  await tool.mouse('v Versions');
  assert.match(tool.text(), /Local built-in code and interfaces only. No remote implementation history/);
  await tool.mouse('2026-12-21');
  assert.match(tool.text(), /\+Use UTC/);
  await tool.mouse('Esc Back'); await tool.mouse('Esc Back');
  assert.match(tool.text(), /Asset · Techne/);
  const member = await open(t, 'techne', 20, 84, s, undefined, false, {}, history);
  await member.mouse('Programs'); await member.key('\r'); await member.key('v');
  assert.match(member.text(), /design\/render · Program · project/);
  await member.key('\x1b'); await member.key('\x1b');
  assert.match(member.text(), /changed since check/);
  const team = await open(t, null, 20, 100, s, undefined, false, {}, history);
  await team.mouse('Assets'); await team.key('v');
  assert.match(team.text(), /design\/render · Program · project/);
  assert.deepEqual(reads, ['tool:Read', 'diff', 'program:design/render', 'program:design/render']);
});

test('version history distinguishes absent records, failed metadata and failed text reads', async t => {
  const {snapshot: s, history} = editionFixture([]);
  const ui = await open(t, 'techne', 18, 62, s, undefined, false, {assetId: 'tool:mcp:demo:render'}, async () => []);
  await ui.key('v');
  assert.match(ui.text(), /No versions recorded/);
  const failed = await open(t, 'techne', 18, 62, s, undefined, false, {assetId: 'tool:Read'}, async () => {throw Error('private');});
  await failed.key('v');
  assert.match(failed.text(), /Could not read version history/);
  const patch = await open(t, 'techne', 18, 62, s, undefined, false, {assetId: 'tool:Read'}, async id => (await history(id)).map(item =>
    ({...item, diff: async () => {throw Error('private');}})));
  await patch.key('v'); await patch.key('\r');
  assert.match(patch.text(), /Could not read this version/);
  assert.doesNotMatch(patch.text(), /private/);
});

test('compact tabs step back only on a visible previous arrow', () => {
  const tabs = ['Roster', 'Assets', 'Usage'].map(label => ({id: label, label}));
  for (const width of [6, 10, 11]) {
    const strip = tabRow({tabs, active: 'Roster', windowColor: undefined, width, x0: 2});
    const tab = strip.regions[0]!, text = strip.segments.map(segment => segment.text).join('');
    assert.equal(text.includes('‹ ›'), width === 11);
    for (let x = tab.region.x0; x < tab.region.x1; x++) {
      assert.equal(compactTabStep(tab, x), text[x - tab.region.x0] === '‹' ? -1 : 1, text + ' at column ' + x);
    }
  }
});

test('large team layout uses the resume rail from top to bottom, with a stable keyboard destination', async t => {
  const ui = await open(t, null, 55, 213);
  const rows = ui.text().split('\n');
  assert.equal(rows.find(l => l.includes('ROSTER'))!.indexOf('│'), 37);
  assert.ok(rows.slice(3, -2).every(l => l[37] === '│'));
  await ui.mouse('Techne', 'move');
  assert.match(ui.text().split('\n').at(-2)!, /Logox/);
  await ui.key('\r');
  assert.match(ui.text(), /Workbench · Logox/);
});

test('Workbench moves the sole cursor to the tab strip and back without confirming', async t => {
  const ui = await open(t);
  await ui.key('\x1b[A');
  assert.match(ui.text(), /❯ Overview/);
  assert.equal(ui.text().split('❯').length, 2);
  await ui.key('\x1b[D');
  assert.match(ui.text(), /❯ Overview/);
  await ui.key('\x1b[C');
  assert.match(ui.text(), /❯ Skills/);
  await ui.key('\x1b[D');
  await ui.key('\r');
  assert.doesNotMatch(ui.text(), /❯ Overview/);
  assert.match(ui.text(), /Workbench · Team/);
  await ui.key('\x1b[A');
  await ui.key('\x1b[B');
  assert.doesNotMatch(ui.text(), /❯ Overview/);
});

test('compact Workbench tabs stop at Evals, preserve Tab cycling and hand Enter back to the list', async t => {
  const ui = await open(t, null, 20, 38);
  await ui.key('w');
  assert.match(ui.text(), /Overview ↓ 1\/6/);
  await ui.key('\x1b[Z');
  await ui.key('d');
  assert.match(ui.text(), /Evals ↓ 6\/6/);
  await ui.key('\t');
  await ui.key('s');
  assert.match(ui.text(), /Overview · 1\/6[\s\S]*❯ +◈ Logox/);
});

test('horizontal arrows never confirm, dismiss or drill into lists and details', async t => {
  const ui = await open(t, null, 55, 213);
  for (const label of ['Workbench · Team', 'Workbench · Logox']) {
    const before = ui.text();
    assert.ok(before.includes(label));
    await ui.key('\x1b[D'); await ui.key('\x1b[C');
    assert.equal(ui.closed(), false);
    assert.equal(ui.text(), before);
    await ui.key('\r');
  }
});

test('compact member footer preserves the primary action and back before optional shortcuts', async t => {
  const ui = await open(t, 'techne', 18, 38, measured());
  assert.match(ui.text().split('\n').at(-1)!, /Enter Open · Esc Back/);
  await ui.key('m');
  assert.match(ui.text(), /Choose member/);
  await ui.key('\x1b');
  assert.match(ui.text(), /Workbench · Techne/);
});

test('category names never have a second divider alongside the underline', async t => {
  const ui = await open(t, null, 55, 213);
  for (const tab of ['Skills', 'Tools']) {
    await ui.mouse(tab);
    const lines = ui.text().split('\n');
    const y = lines.findIndex(l => l.includes('Core 1'));
    assert.ok(y > 0);
    assert.doesNotMatch(lines[y]!, /──/);
    assert.match(lines[y + 1]!, /^ +─+$/);
  }
});

test('Tab keeps the actor tab selected during the initial scan and Enter opens the loaded asset', async t => {
  const ui = await open(t, 'techne', 20, 80, workbenchFixture(), undefined, true);
  assert.match(ui.text(), /Loading project files/);
  await ui.key('\t');
  await ui.resolve();
  assert.match(ui.text(), /❯ lighting/);
  assert.doesNotMatch(ui.text(), /Loading project files|Environment/);
  await ui.mouse('Programs');
  assert.match(ui.text(), /design\/render/);
  await ui.key('\r');
  assert.match(ui.text(), /id: program:design\/render/);
  await ui.key('\x1b');
  await ui.key('\t');
  assert.match(ui.text(), /Decisions/);
  assert.doesNotMatch(ui.text(), /Active skills/);
});

test('Team roster restores the scrolled card after keyboard drill, horizontal switch and actor menu', async t => {
  const ui = await open(t);
  assert.match(ui.text(), /❯ +◈ Logox/);
  await ui.key('\x1b[B'); await ui.key('\x1b[B');
  const roster = ui.text();
  assert.match(roster, /❯ +⬡ Techne/);
  assert.doesNotMatch(roster, /Shared:/);
  await ui.key('\r');
  assert.match(ui.text(), /Workbench · Techne/);
  assert.doesNotMatch(ui.text(), /Telemetry|Evals/);
  await ui.key(']');
  assert.match(ui.text(), /Workbench · Kalon/);
  await ui.mouse('m Members');
  await ui.mouse('Aletheia');
  assert.match(ui.text(), /Workbench · Aletheia/);
  await ui.mouse('◀ Team');
  assert.equal(ui.text(), roster);
  await ui.mouse('Techne');
  assert.match(ui.text(), /Workbench · Techne/);
  await ui.mouse('Esc Back');
  assert.equal(ui.text(), roster);
  await ui.mouse('Esc Close');
  assert.equal(ui.closed(), true);
});

test('Programs and Growth jump by assetId, preserve origin, and use independent team outcomes', async t => {
  const ui = await open(t, 'techne', 28);
  await ui.mouse('Programs');
  assert.match(ui.text(), /design\/render · ! changed since check/);
  assert.doesNotMatch(ui.text(), /revision|program:|unknown/i);
  await ui.key('\r');
  assert.match(ui.text(), /Asset · Techne/);
  assert.match(ui.text(), /Runs: 2/);
  await ui.mouse('Compare');
  assert.match(ui.text(), /Techne: 2[\s\S]*Team: 4/);
  await ui.mouse('Team    Compare');
  assert.match(ui.text(), /id: program:design\/render/);
  assert.match(ui.text(), /Checked revision: old-revision/);
  assert.match(ui.text(), /3 returned/);
  await ui.mouse('◀ techne');
  assert.match(ui.text(), /design\/render · ! changed since check/);
  await ui.mouse('Growth');
  assert.doesNotMatch(ui.text(), /Offloads|unknown|tool:|skill:|program:/i);
  assert.match(ui.text(), /\/undo: 0/);
  assert.doesNotMatch(ui.text(), /kalon|P95|3 returned/);
  await ui.key('\x1b[F');
  await ui.mouse('render ×2');
  assert.match(ui.text(), /id: tool:mcp:demo:render/);
  assert.doesNotMatch(ui.text(), /P50|kalon/);
  await ui.key('\t');
  assert.match(ui.text(), /P50 100ms \/ P95 250ms · n=8/);
  assert.match(ui.text(), /kalon +━+ 8[\s\S]*techne +━+─+ 2/);
  assert.match(ui.text(), /7 direct · 3 in Script/);
  assert.match(ui.text(), /Script share +━+─+ 30.0%/);
  await ui.mouse('Esc Back');
  assert.match(ui.text(), /render ×2/);
  await ui.mouse('lighting ×1');
  assert.match(ui.text(), /id: skill:project:lighting/);
  assert.match(ui.text(), /Visible to: techne/);
});

test('window controls reuse the snapshot, show partial coverage and isolate historical eval spend', async t => {
  const ui = await open(t, null, 26);
  await ui.mouse('Telemetry');
  assert.match(ui.text(), /3 sessions · Updating 2 sessions… · 1 field missing/);
  assert.match(ui.text(), /Cache hit *: ━+─+ 10.0%/);
  assert.match(ui.text(), /\$4\.00 · EUR 3\.00/);
  await ui.mouse('Last 30 days');
  assert.match(ui.text(), /42 sessions/);
  await ui.key(']'); await ui.key(']'); await ui.key(']'); await ui.key(']');
  assert.deepEqual(ui.reads, ['30d', 'all', 'session']);
  await ui.mouse('Evals');
  assert.match(ui.text(), /Isolated · Read-only snapshot/);
  assert.match(ui.text(), /Quick · Jun 3 +80.0 +\+10.0 ✓/);
  assert.doesNotMatch(ui.text(), /SHA-256|program:|baseline-demo|quick-demo|a{12}|b{12}/);
  await ui.mouse('Quick · Jun 3');
  assert.match(ui.text(), /fresh \(reused\) +✓ verified/);
  assert.match(ui.text(), /fresh +━+─+ +70.0/);
  await ui.key('\x1b[6~');
  assert.match(ui.text(), /Reused from: baseline-demo/);
  assert.match(ui.text(), /Historical baseline: \$9\.00 estimated/);
  assert.match(ui.text(), /Actual run usage: \$2\.00 estimated/);

  await ui.key('\x1b[F');
  assert.match(ui.text(), /Snapshot SHA-256: a{12}/);
  assert.match(ui.text(), /program:design\/render/);
});

test('38-column Evals reviews the exact tier before paid requests, supports cancel and replays by ID', async t => {
  const calls: string[] = [];
  let cancelled = false;
  const evals = new WorkbenchEvals(() => ({
    async estimate({tier}) {
      calls.push(tier);
      return tier === 'quick' ? {tasks: ['t04', 't09'], freshMode: 'reused', reusedFreshRunId: 'prior',
        estimateFingerprint: 'quick-proof', note: 'Only personal will run.'} :
        {tasks: ['t02', 't04', 't06', 't09'], freshMode: 'paired', estimateFingerprint: 'full-proof', note: 'Both fresh and personal will run.'};
    },
    async start({tier}, proof) {calls.push(tier + '/' + proof); return {jobId: 'j1'};},
    async status() {return cancelled ? {state: 'cancelled'} : {state: 'running', progressText: 'personal · t09'};},
    async cancel(id) {calls.push(id); cancelled = true;},
    async replay(id) {calls.push(id); return {ok: true, details: []};},
  }));
  t.after(() => evals.close());
  const actions = evals.actions(async tier => ({tier, model: 'model', provider: 'demo', includePrograms: tier === 'quick'}));
  const base = workbenchFixture(), report = base.reports[0]!;
  const reports = [{...report, personal: {...report.personal, requests: 4}, actualRunUsage: {...report.actualRunUsage, unpricedCalls: 0}}];
  const ui = await open(t, null, 24, 38, {...base, reports}, actions);
  await ui.key('\x1b[Z');
  assert.deepEqual(calls, []);
  await ui.key('\r');
  assert.match(ui.text(), /T04, T09/);
  assert.match(ui.text(), /2 tasks × 1 side \(fresh reused\)/);
  assert.match(ui.text(), /Reused from: prior/);
  assert.match(ui.text(), /Last quick run: \$2\.00 · 4 reqs/);
  assert.match(ui.text(), /Includes programs\./);
  assert.equal(ui.text().match(/No memory write-back/g)?.length, 1);
  assert.match(ui.text(), /paid model requests/);
  assert.match(ui.text(), /❯ ▸ Back/);
  await ui.point(34, ui.text().split('\n').findIndex(line => line.includes('Confirm and start')));
  assert.deepEqual(calls, ['quick']);
  await ui.key('\r');
  await ui.mouse('▸ Run full');
  assert.match(ui.text(), /T02, T04, T06, T09/);
  assert.match(ui.text(), /4 tasks × 2 sides \(paired\)/);
  assert.match(ui.text(), /No previous run/);
  assert.match(ui.text(), /Memory and skills only\./);
  assert.doesNotMatch(ui.text(), /proof|prior|Includes programs/);
  assert.deepEqual(calls, ['quick', 'full']);
  await ui.key('\x1b[B');
  await ui.key('\r');
  assert.match(ui.text(), /personal · t09/);
  await ui.mouse('▸ Cancel');
  assert.match(ui.text(), /Evaluation cancelled/);
  await ui.mouse('Quick · Jun 3');
  await ui.mouse('▸ Replay offline');
  await ui.key('\x1b');
  assert.match(ui.text(), /Replay verified/);
  assert.deepEqual(calls, ['quick', 'full', 'full/full-proof', 'j1', 'quick-demo']);
});

test('confirmation skips other providers and models and distinguishes personal requests from paired spend', async t => {
  const base = workbenchFixture(), r = base.reports[0]!;
  const newer = {...r, startedAt: '2026-06-05T00:00:00Z'};
  const reports = [
    {...newer, runId: 'other-provider', fingerprint: {...r.fingerprint, provider: 'other'}},
    {...newer, runId: 'other-model', fingerprint: {...r.fingerprint, model: 'other'}},
    {...r, runId: 'paired', startedAt: '2026-06-04T00:00:00Z', freshBaseline: {source: 'paired' as const},
      actualRunUsage: {...r.actualRunUsage, unpricedCalls: 0, costs: [{...r.actualRunUsage.costs[0]!, estimated: 11}]},
      personal: {...r.personal, requests: 7}},
    r,
  ];
  const ready = {state: 'idle'} as const;
  const actions: WorkbenchEvalActions = {
    subscribe: () => () => {}, snapshot: () => ready,
    async estimate(tier) {
      return {tier, ...r.fingerprint, ready, includePrograms: false, async confirm() {assert.fail();},
        estimate: {tasks: ['t04', 't09'], freshMode: 'paired', estimateFingerprint: 'proof', note: 'No memory write-back'}};
    },
    async cancel() {assert.fail();}, async replay() {assert.fail();},
  };
  const ui = await open(t, null, 24, 84, {...base, reports}, actions);
  await ui.mouse('Evals');
  await ui.mouse('▸ Run quick');
  assert.match(ui.text(), /Last quick run: \$11\.00 · 7 personal reqs/);
  assert.equal(ui.text().match(/No memory write-back/g)?.length, 1);
  await ui.key('\x1b');
  assert.match(ui.text(), /❯ ▸ Run quick/);
  await ui.key('\x1b');
  assert.ok(ui.closed());
});

test('compact tab strips cycle by mouse and actor switching keeps the current tab', async t => {
  const ui = await open(t, 'techne', 14, 38);
  assert.match(ui.text(), /Overview · 1\/6/);
  await ui.mouse('Overview');
  assert.match(ui.text(), /Skills · 2\/6/);
  await ui.key('m');
  await ui.key('\x1b[B');
  await ui.key('\r');
  assert.match(ui.text(), /Skills · 2\/6/);
  assert.match(ui.text(), /No skills available/);
  await ui.mouse('◀ Team');
  assert.match(ui.text(), /Workbench · Team/);
});

test('detached projections preserve tab ownership, decisions, paired runs and absent measurements', () => {
  const s = workbenchFixture(), r = s.reports[0]!;
  const page = workbenchFrame(null, {...s, reports: [{...r, tier: 'full', replayStatus: 'mismatch', freshBaseline: {source: 'paired'}}]});
  assert.deepEqual(page.tabs.map(t => t.id), ['overview', 'assets', 'telemetry', 'evals']);
  assert.match(page.tabs[3]!.lines.join('\n'), /Full[\s\S]*Replay: mismatch[\s\S]*fresh: — · paired/);
  assert.match(page.tabs[1]!.lines.join('\n'), /Decisions[\s\S]*Reason: Readable[\s\S]*Provenance: review[\s\S]*Date: 2026-06-01[\s\S]*Trigger scope: src/);
  const actor = workbenchFrame('techne', s);
  assert.match(actor.tabs[2]!.lines.join('\n'), /lighting · project · stale[\s\S]*Visible to: techne/);
  assert.match(actor.tabs[2]!.lines.join('\n'), /Decisions[\s\S]*layout · project/);
  assert.doesNotMatch(actor.tabs[2]!.lines.join('\n'), /Shared memory/);
  assert.match(actor.tabs[3]!.lines.join('\n'), /100 in[\s\S]*Script coverage: 50.0%/);
  assert.doesNotMatch([...page.tabs, ...actor.tabs].flatMap(tab => tab.lines).join('\n'), /unknown|Rework:|↑|↓/i);
  assert.doesNotMatch(actor.tabs[3]!.lines.join('\n'), /200 in|By actor|P95|kalon/);
});

test('Growth keeps three bounded groups and short primary values at 38 columns', async t => {
  const base = workbenchFixture(), stats = base.telemetry!.actors.techne!;
  const telemetry = {...stats, singleCallStreakCount: 2, longestSingleCallStreak: 5,
    replayedReasoningTokens: 248000, modelWaitMs: 2559000, toolMs: 18400,
    userInterrupts: 1, reworkCount: 2, prosocheInterventions: 3,
    usage: {...base.telemetry!.team.usage, inputTokens: 1200000, outputTokens: 0}};
  const snapshot = {...base, actors: base.actors.map(a => a.actorId === 'techne' ? {...a, telemetry} : a)};
  const blocks = workbenchBlocks({actorId: 'techne', snapshot}, 'growth');
  const groups = new Map<string, number>();
  let group = '';
  for (const item of blocks.flatMap(b => b.rows)) {
    if (item.kind === 'rule') group = item.title!;
    if (item.kind === 'field') groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  assert.deepEqual([...groups], [['Cost · 7d', 3], ['Efficiency', 4], ['Corrections', 4]]);
  const ui = await open(t, 'techne', 32, 38, snapshot);
  await ui.key('\x1b[Z');
  const text = ui.text();
  assert.match(text, /Tokens: 1.2M/);
  assert.match(text, /Est. cost: 2 currencies/);
  assert.match(text, /Single-call streaks: 2/);
  assert.match(text, /Replayed reasoning: 248k/);
  assert.match(text, /Model wait: 42m39s/);
  assert.doesNotMatch(text, /unknown|2559000|in Script|EUR|18.4s|1200000/);
  await ui.mouse('Single-call streaks');
  assert.match(ui.text(), /≥3 consecutive single-tool turns/);
  await ui.key('\r');
  assert.doesNotMatch(ui.text(), /consecutive/);
  await ui.mouse('Model wait');
  assert.match(ui.text(), /Tools: 18.4s/);
  await ui.mouse('Est. cost');
  assert.match(ui.text(), /\$4\.00 estimated/);
  assert.match(ui.text(), /EUR 3\.00/);
});

test('team assets put growth first, order tools by combined use and bound the stale list', () => {
  const base = workbenchFixture(), telemetry = base.telemetry!, tool = Object.values(telemetry.assets.tools)[0]!;
  const active = {...tool, name: 'Read', assetId: 'tool:Read', topLevelNonScriptCalls: 0, scriptSubCalls: 11};
  const skills = Array.from({length: 8}, (_, i) => ({...Object.values(telemetry.assets.skills)[0]!,
    name: 'skill-' + i, assetId: 'skill:project:skill-' + i}));
  const snapshot = {...base, skills, tools: [{name: 'Edit', assetId: 'tool:Edit'}, ...base.tools, active],
    telemetry: {...telemetry, assets: {...telemetry.assets, tools: {...telemetry.assets.tools, [active.assetId]: active},
      skills: Object.fromEntries(skills.map(skill => [skill.assetId, skill]))}}};
  const [overview, assets, dashboard] = workbenchFrame(null, snapshot).tabs.map(tab => tab.lines.join('\n'));
  assert.equal(overview!.match(/8 stale skills/g)?.length, 1);
  assert.doesNotMatch(overview!, /Stale ·/);
  assert.match(assets!, /Programs.*Skills.*skill-7.*Decisions.*Tools · 7d.*Read · 0 direct.*render · 7 direct.*Edit/s);
  assert.match(dashboard!, /Stale skills.*skill-4.*\+3 more in Assets/s);
  assert.doesNotMatch(dashboard!, /skill-5/);
});

test('an empty telemetry window distinguishes background indexing from no data', () => {
  const base = workbenchFixture();
  const empty = (sessionsStaleOrPending: number) => workbenchFrame(null, {...base, telemetry: {...base.telemetry!,
    coverage: {sessionsIncluded: 0, sessionsStaleOrPending, missingFields: []}}}).tabs[2]!.lines;
  assert.deepEqual(empty(3), ['Indexing 3 sessions in the background…']);
  assert.deepEqual(empty(0), ['No metered sessions in this window yet.']);
});

test('asset latency shows overflow as a lower bound only inside details', async t => {
  const base = workbenchFixture(), telemetry = base.telemetry!, tool = Object.values(telemetry.assets.tools)[0]!;
  const tools = {[tool.assetId]: {...tool, latency: {...tool.latency, p50Ms: 60000, p95Ms: 60000}}};
  const ui = await open(t, null, 23, 84, {...base, telemetry: {...telemetry, assets: {...telemetry.assets, tools}}});
  await ui.mouse('Tools');
  assert.doesNotMatch(ui.text(), /revision|Asset:|P50|unknown/i);
  await ui.mouse('render');
  assert.match(ui.text(), /P50 ≥60s \/ P95 ≥60s/);
  assert.doesNotMatch(ui.text(), /60000/);
});

test('at 38 columns team totals stay on single lines and currency detail is available by keyboard', async t => {
  const ui = await open(t, null, 26, 38);
  assert.match(ui.text(), /↑↓ Select · Enter Open · Esc Close *$/m);
  for (let i = 0; i < 3; i++) await ui.key('\t');
  assert.match(ui.text(), /❯ ! design\/render +×4/);
  assert.doesNotMatch(ui.text(), /revision|in Script|id:|unknown/i);
  await ui.key('\t');
  const top = ui.text();
  assert.match(top, /Updating 2 sessions…/);
  assert.match(top, /Est. cost *: 2 currencies/);
  assert.match(top, /8 direct · 4 in Script/);
  assert.match(top, /In Script *: 33.3%/);
  assert.doesNotMatch(top, /EUR|\$4|unknown/i);
  await ui.key('\r');
  assert.match(ui.text(), /\$4\.00 estimated/);
  assert.match(ui.text(), /EUR 3\.00/);
});

function dailyFixture() {
  const s = workbenchFixture(), telemetry = s.telemetry!;
  const day = Math.floor(Date.parse(telemetry.generatedAt) / 86_400_000);
  const daily = [{day: day - 15, calls: 412, sessions: 3, tokens: 200},
    {day: day - 1, calls: 9, sessions: 2, tokens: 90}, {day, calls: 3, sessions: 1, tokens: 120}];
  return {...s, telemetry: {...telemetry, daily}};
}

for (const [width, height] of [[38, 28], [49, 28], [50, 28], [89, 28], [90, 28], [120, 28], [120, 12]] as const) {
  test('workbench viewport ' + width + '×' + height + ' preserves one cursor and hierarchical navigation', async t => {
    const ui = await open(t, null, height, width, dailyFixture());
    const split = width >= 90 && height >= 14, compact = width < 50 || height < 14;
    const chrome = () => {
      const lines = ui.text().split('\n');
      assert.match(lines[0]!, /Workbench · .*×$/);
      assert.doesNotMatch(lines[1]!, /❯/);
      assert.match(lines[2]!, /^ +─+$/);
      assert.ok(lines.every(l => displayWidth(l) <= width), ui.text());
      assert.ok((ui.text().match(/❯/g)?.length ?? 0) <= 1);
      assert.match(lines.at(-1)!, /Esc (Close|Back)$/);
    };
    chrome();
    assert.match(ui.text(), /No measured runs · 7d/);
    assert.doesNotMatch(ui.text(), /cache/i);
    await ui.key('\r');
    chrome();
    assert.match(ui.text(), /◀ Team +Workbench · Logox/);
    await ui.key('\x1b');
    for (const title of ['lighting', 'render']) {
      await ui.key('\t');
      chrome();
      assert.ok(ui.text().includes('❯ ' + title), ui.text());
      assert.doesNotMatch(ui.text(), /USAGE · 7D|×10/);
      await ui.key('\r');
      assert.match(ui.text(), /USAGE · 7D/);
      await ui.key('\x1b');
      assert.ok(ui.text().includes('❯ ' + title));
    }
    await ui.key('\t');
    chrome();
    assert.equal(ui.text().includes('USAGE · 7D'), split);
    await ui.key('\r');
    assert.match(ui.text(), /USAGE · 7D/);
    if (!split) {
      await ui.mouse('◀ Team');
      assert.doesNotMatch(ui.text(), /USAGE · 7D/);
    }
    await ui.key('\t');
    chrome();
    assert.equal(ui.text().includes('WEEKS · UTC'), !compact);
    assert.equal(ui.text().includes('Most active') && /Most active.*Total tokens/.test(ui.text()), split);
    await ui.key('\t');
    chrome();
    assert.match(ui.text(), /HISTORY · V1/);
    assert.equal(ui.text().includes('SCORE COMPARISON'), split);
    await ui.key('\x1b[Z');
    assert.match(ui.text(), /Telemetry/);
    await ui.point(width - 3, 0);
    assert.ok(ui.closed());
  });
}

test('floor hides chrome and ignores actions until close', async t => {
  const ui = await open(t, null, 12, 37);
  await ui.key('\t'); await ui.key('\r');
  assert.equal(ui.text().trim(), 'Widen to 38 columns · Esc Close');
  await ui.mouse('Esc Close');
  assert.ok(ui.closed());
});

test('calendar uses cross-session UTC days, hover and keyboard selection while only KPIs change windows', async t => {
  const ui = await open(t, null, 32, 120, dailyFixture());
  await ui.mouse('Telemetry');
  const calendar = () => ui.text().split('\n').slice(4, 14).join('\n');
  const weeks = calendar();
  assert.match(weeks, /16 WEEKS · UTC/);
  assert.match(ui.text(), /Active days +: 2 +Cache hit +: ━+─+ 10.0%/);
  assert.match(ui.text(), /Current streak: 2 days +In Script +: ━+─+ 33.3%/);
  assert.match(ui.text(), /Busiest day Jun 2 · 9 calls · Cache served 10.0% of input/);
  await ui.mouse('█', 'move');
  assert.match(ui.text(), /May 19 · 412 calls · 3 sessions · UTC day/);
  await ui.mouse('█');
  await ui.mouse('Telemetry', 'move');
  assert.match(ui.text(), /May 19 · 412 calls/);
  await ui.key('\x1b[B');
  assert.match(ui.text(), /May 20 · 0 calls/);
  await ui.key('\x1b[A');
  assert.match(ui.text(), /May 19 · 412 calls/);
  await ui.key('d');
  assert.match(ui.text(), /May 26 · 0 calls/);
  await ui.key('a');
  await ui.mouse('Last 30 days');
  assert.equal(calendar(), weeks);
  assert.match(ui.text(), /Active days +: 3/);
  assert.match(ui.text(), /Busiest day May 19 · 412 calls/);
  await ui.mouse('Session');
  assert.equal(calendar(), weeks);
  assert.match(ui.text(), /Active days +: 1/);
  await ui.mouse('[ ] Window');
  assert.deepEqual(ui.reads, ['30d', 'session', 'all']);
  await ui.key(']');
  await ui.key(']');
  assert.equal(calendar(), weeks);
  assert.deepEqual(ui.reads, ['30d', 'session', 'all']);
});

test('live roster preview shows only changes in Growth and ranked loadout, with status slots reserved', async t => {
  const s = workbenchFixture(), stats = s.telemetry!.actors.techne!;
  const actors = s.actors.map(a => a.actorId === 'techne' ? {...a, state: 'Running',
    previousWeek: {...stats, usage: {...stats.usage, cacheReadTokens: 15}},
    telemetry: {...stats, topSkills: [{...stats.topSkills[0]!, count: 5}]}} : a.actorId === 'kalon' ? {...a, state: 'Failed'} : a);
  const ui = await open(t, null, 28, 100, {...s, actors});
  assert.equal(ui.text().match(/●/g)?.length, 2);
  await ui.mouse('↓ Select');
  await ui.mouse('↓ Select');
  assert.match(ui.text(), /❯ ● ⬡ Techne/);
  assert.match(ui.text(), /No measured runs · 7d/);
  assert.doesNotMatch(ui.text(), /cache|activity level/i);
  assert.match(ui.text(), /USED · 7D[\s\S]*lighting ×5 · skill · project[\s\S]*render ×2/);
  await ui.mouse('Enter Open');
  await ui.mouse('Tab/Shift+Tab Tabs');
  assert.match(ui.text(), /❯ lighting/);
  await ui.mouse('Shift+Tab Tabs');
  assert.match(ui.text(), /Environment/);
  await ui.point(97, 0);
  assert.ok(ui.closed());
});

function measured() {
  const s = workbenchFixture(), t = s.telemetry!, stats = t.actors.techne!, id = 'tool:mcp:demo:render';
  const day = Math.floor(Date.parse(t.generatedAt) / 86400000);
  const tool = {...t.assets.tools[id]!, topLevelNonScriptCalls: 2, scriptSubCalls: 0, byActor: {techne: 2},
    outcomes: {succeeded: 1, failed: 0, timeout: 1, denied: 0, unexecuted: 0, skipped: 0},
    latency: {boundsVersion: 1 as const, counts: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0], p50Ms: 50, sampleCount: 2},
    daily: [{day: day - 2, calls: 1, samples: 1, failed: 0, timeout: 0}, {day, calls: 1, samples: 1, failed: 0, timeout: 1}],
    recent: [{time: Date.parse(t.generatedAt), actorId: 'techne', outcome: 'timeout' as const, sessionId: 'session-a', child: true, callId: 'outer-7', revision: '1234abcdef1234'}]};
  const previousWeek = {...stats, tools: {[id]: {...tool, outcomes: {...tool.outcomes, succeeded: 0, denied: 7, skipped: 2}}}};
  return {...s, actors: s.actors.map(a => a.actorId !== 'techne' ? a : {...a, previousWeek,
    changes: ['Reused across sessions · design/render'], telemetry: {...stats, tools: {[id]: tool}}})};
}

for (const width of [38, 100]) test('live growth and scoped trace at ' + width + ' columns', async t => {
  const ui = await open(t, null, 30, width, measured(), undefined, true, {focusActorId: 'techne'});
  await ui.resolve();
  assert.match(ui.text(), /❯ +⬡ Techne/);
  assert.match(ui.text(), /Reused across sessions[\s\S]*Error rate 100.0% ↓ 50.0%[\s\S]*Small sample/);
  assert.match(ui.text(), /Errors 1\/1 → 1\/2[\s\S]*····─·█[\s\S]*Lower render 1\/1 → 1\/2/);
  await ui.key('\x1b[B');
  assert.doesNotMatch(ui.text(), /Lower render/);
  await ui.key('\x1b[A');
  await ui.key('\r');
  assert.match(ui.text(), /Reused across sessions/);
  await ui.mouse('Lower render');
  assert.match(ui.text(), /1\/2 · 50.0%[\s\S]*1234abcdef[\s\S]*session-a[\s\S]*outer-7/);
  assert.doesNotMatch(ui.text(), /kalon|P95/);
  await ui.key('\t');
  assert.match(ui.text(), /P95/);
  await ui.key('\t');
  assert.match(ui.text(), /Techne: 1\/2 · 50.0%[\s\S]*Team: 2\/8 · 25.0%/);
  await ui.key(']');
  assert.match(ui.text(), /Kalon: 8/);
  await ui.key('\x1b');
  assert.match(ui.text(), /❯ Lower render/);
});

test('a lower error rate is visible even when the raw error count grew', async t => {
  const s = measured(), a = s.actors[2]!, id = 'tool:mcp:demo:render', sample = a.telemetry!.tools![id]!;
  const window = (errors: number, runs: number) => ({...a.telemetry!, tools: {[id]: {...sample, daily: [],
    outcomes: {...sample.outcomes, failed: errors, succeeded: runs - errors, timeout: 0}}}});
  const ui = await open(t, null, 24, 88, {...s, actors: [{...a, telemetry: window(16, 1000), previousWeek: window(3, 10)}]});
  assert.match(ui.text(), /Error rate 30.0% ↓ 1.6%[\s\S]*Lower render 3\/10 → 16\/1000/);
  assert.doesNotMatch(ui.text(), /Small sample/);
});

test('member library keeps a shared card across actors, scroll, refresh, scope switch and Esc', async t => {
  const s = workbenchFixture();
  const tools = Array.from({length: 40}, (_, i) => ({assetId: 'tool:File' + i, name: 'File' + i,
    description: 'Inspect document ' + i, current: true, visibleActors: i ? ['techne', 'kalon'] : ['techne']}));
  const ui = await open(t, 'techne', 19, 112, {...s, tools});
  await ui.mouse('Tools');
  await ui.key('\x1b[C');
  assert.match(ui.text(), /❯ File1 /);
  await ui.key(']');
  assert.match(ui.text(), /Workbench · Techne/);
  await ui.key('m');
  await ui.mouse('Kalon');
  assert.match(ui.text(), /Workbench · Kalon[\s\S]*❯ File1 /);
  assert.doesNotMatch(ui.text(), /File0 /);
  await ui.key('\x1b[F');
  await ui.key('\x1b[A');
  await ui.resolve();
  const before = ui.text();
  assert.match(before, /❯ File6 /);
  assert.doesNotMatch(before, /File1 /);
  await ui.key('\r');
  assert.match(ui.text(), /Inspect document 6[\s\S]*No recorded use by Kalon/);
  await ui.mouse('Team    Compare');
  await ui.key('\x1b');
  await t.waitFor(() => assert.equal(ui.text(), before));
  await ui.point(4, 5, 'wheel_up');
  assert.notEqual(ui.text(), before);
});

test('skill description and revision evidence are scrollable, scoped, and distinct from scanned bytes', async t => {
  const s = workbenchFixture(), telemetry = s.telemetry!, now = 'a'.repeat(64), prior = 'b'.repeat(64);
  const item = {...s.skills[0]!, revision: now, description: 'Use this skill for careful tuning. '.repeat(6) + 'End of description.'};
  const skills = {[item.assetId]: {...telemetry.assets.skills[item.assetId]!, activations: 3, byActor: {techne: 1, kalon: 2},
    byRevision: {[prior]: 2}, unknownRevision: 1, byActorRevision: {techne: {unknown: 1}, kalon: {[prior]: 2}}}};
  const ui = await open(t, 'techne', 30, 62, {...s, skills: [item],
    actors: s.actors.map(a => a.actorId === 'techne' ? {...a, skills: [item]} : a),
    telemetry: {...telemetry, assets: {...telemetry.assets, skills}}});
  await ui.key('\t');
  assert.match(ui.text(), /Use this skill/);
  await ui.key('\r');
  assert.match(ui.text(), /Activations: 1[\s\S]*Scanned · aaaaaaaaaa[\s\S]*Unknown ×1/);
  assert.doesNotMatch(ui.text(), /bbbbbbbbbb|aaaaaaaaaa ×/);
  await ui.key('\r');
  assert.match(ui.text(), /End of\s+description/);
  await ui.key('\t');
  assert.match(ui.text(), /Activations: 3[\s\S]*bbbbbbbbbb ×2[\s\S]*Unknown ×1/);
  await ui.mouse('Scanned ·');
  assert.match(ui.text(), /Observed SHA-256/);
  await ui.mouse('◀ Skills');
  assert.match(ui.text(), /❯ lighting/);
});

test('Skills opens the selected source, not the namesake with more use', async t => {
  const s = measured(), t0 = s.telemetry!, id = 'skill:built-in:lighting';
  const other = {...s.skills[0]!, assetId: id, scope: 'built-in' as const, stale: false};
  const skills = {...t0.assets.skills, [id]: {...other, activations: 22, byActor: {techne: 7, kalon: 15}}};
  const ui = await open(t, 'techne', 28, 85, {...s, skills: [...s.skills, other],
    actors: s.actors.map(a => a.actorId === 'techne' ? {...a, skills: [...a.skills, other]} : a),
    telemetry: {...t0, assets: {...t0.assets, skills}}});
  await ui.mouse('Skills');
  await ui.mouse('lighting · built-in');
  assert.match(ui.text(), /Activations: 7[\s\S]*id: skill:built-in:lighting/);
  await ui.mouse('Compare');
  assert.match(ui.text(), /Techne: 7[\s\S]*Team: 22/);
  await ui.key('\x1b');
  assert.match(ui.text(), /❯ lighting · built-in/);
  await ui.mouse('lighting · project');
  assert.match(ui.text(), /Activations: 1[\s\S]*id: skill:project:lighting/);
});

test('direct tool follows the requested owner across first load and refresh', async t => {
  const ui = await open(t, 'techne', 24, 78, measured(), undefined, true, {assetId: 'tool:mcp:demo:render'});
  await ui.resolve();
  assert.match(ui.text(), /Asset · Techne[\s\S]*session-a/);
  await ui.mouse('Compare');
  await ui.resolve();
  assert.match(ui.text(), /Team: 2\/8/);
  await ui.key('\x1b');
  // Ink defers a bare Esc in case it prefixes another chunk (e.g. an arrow).
  await t.waitFor(() => assert.ok(ui.closed()), {timeout: 1000});
  assert.ok(ui.closed());
});

test('direct tool entry never substitutes another asset and closes in one step', async t => {
  const ui = await open(t, 'techne', 24, 78, measured(), undefined, true, {assetId: 'tool:absent'});
  await ui.resolve();
  assert.match(ui.text(), /No record for this asset.[\s\S]*tool:absent/);
  assert.doesNotMatch(ui.text(), /render/);
  await ui.key('\x1b');
  assert.ok(ui.closed());
});

test('team tools are alphabetic including unused entries and open full-width details', async t => {
  const s = workbenchFixture();
  const ui = await open(t, null, 30, 96, {...s, tools: [...s.tools, {name: 'Edit', assetId: 'tool:Edit', description: 'Replace a passage.', public: true, current: true}]});
  await ui.mouse('Assets');
  assert.match(ui.text(), /PROGRAMS · 1[\s\S]*DECISIONS · 1/);
  assert.doesNotMatch(ui.text(), /SKILLS ·|TOOLS ·/);
  await ui.mouse('Tools');
  assert.match(ui.text(), /❯ Edit .*╮  ╭─  render/);
  assert.match(ui.text(), /Replace a passage/);
  assert.doesNotMatch(ui.text(), /×10|×0|P50/);
  await ui.key(']');
  assert.match(ui.text(), /Workbench · Team/);
  await ui.key('m');
  await ui.mouse('Logox');
  assert.match(ui.text(), /Workbench · Logox/);
  await ui.mouse('Esc Back');
  assert.match(ui.text(), /Workbench · Team[\s\S]*❯ Edit/);
  await ui.key('\x1b[C');
  const selected = ui.text();
  assert.match(selected, /❯ render/);
  await ui.key('\r');
  assert.doesNotMatch(ui.text(), /Replace a passage/);
  assert.match(ui.text(), /id: tool:mcp:demo:render/);
  assert.match(ui.text(), /P50 100ms \/ P95 250ms · n=8/);
  await ui.mouse('◀ Tools');
  assert.equal(ui.text(), selected);
  await ui.mouse('Replace a passage');
  assert.match(ui.text(), /No usage recorded/);
});

test('activity links change categories, pin a day, open details and return to the correct source', async t => {
  const s = workbenchFixture(), telemetry = s.telemetry!, shared = s.skills[0]!;
  const today = Math.floor(Date.parse(telemetry.generatedAt) / 86400000);
  const craft = {...shared, assetId: 'skill:project:crafting', name: 'crafting', category: 'craft', public: false,
    learnedBy: 'techne', learnedAt: '2026-06-02', revision: 'c'.repeat(64)};
  const old = {...shared, name: 'former', assetId: 'skill:user:former', current: false};
  const capabilityDays = [
    {assetId: shared.assetId, day: today, count: 5, errors: 0, actorId: 'techne'},
    {assetId: craft.assetId, day: today - 1, count: 2, errors: 0, actorId: 'techne'},
    {assetId: craft.assetId, day: today, count: 1, errors: 0, actorId: 'kalon', revisions: {[craft.revision]: 1}},
    {assetId: old.assetId, day: today, count: 40, errors: 0, actorId: 'techne'},
  ];
  const ui = await open(t, 'techne', 44, 156, {...s, skills: [shared, craft, old], telemetry: {...telemetry, capabilityDays}});
  await ui.mouse('Skills');
  assert.match(ui.text(), /2 skills[\s\S]*14 weeks[\s\S]*Crossed paths[\s\S]*❯ crafting/);
  assert.doesNotMatch(ui.text(), /former/);
  await ui.mouse('lighting', 'move');
  assert.match(ui.text(), /lighting +→ +Shared/);
  assert.match(ui.text(), /❯ crafting/);
  await ui.mouse('lighting');
  assert.match(ui.text(), /❯ lighting/);
  await ui.key('\r');
  assert.match(ui.text(), /id: skill:project:lighting/);
  await ui.key('\x1b');
  assert.match(ui.text(), /❯ lighting/);
  await ui.mouse('◀ Reference');
  assert.match(ui.text(), /❯ 01 +lighting[\s\S]*╭─ +crafting/);
  await ui.mouse('Techne → Kalon');
  assert.match(ui.text(), /❯ crafting/);
  await ui.mouse('█');
  assert.match(ui.text(), /On Jun 03[\s\S]*Esc for 7 days/);
  assert.doesNotMatch(ui.text(), /02 +crafting/);
  await ui.mouse('◀ 7 days');
  assert.match(ui.text(), /02 +crafting/);
  await ui.key(']');
  assert.match(ui.text(), /❯ lighting/);
  await ui.mouse('Tools');
  await ui.mouse('Skills');
  assert.match(ui.text(), /❯ lighting/);
  await ui.key('m');
  await ui.mouse('Logox');
  assert.doesNotMatch(ui.text(), /❯ crafting/);
});

test('tool rankings honor effective scope and open the ranked tool rather than its neighbour', async t => {
  const s = workbenchFixture(), telemetry = s.telemetry!, day = Math.floor(Date.parse(telemetry.generatedAt) / 86400000);
  const tools = ['Edit', 'Read', 'Private'].map((name, i) => ({name, assetId: 'tool:' + name, public: i !== 2,
    current: true, category: i === 0 ? 'core' : 'files', visibleActors: ['techne']}));
  const capabilityDays = tools.map(({assetId}, i) => ({day, assetId, actorId: 'techne', count: i + 1, errors: i}));
  const ui = await open(t, null, 38, 138, {...s, tools, telemetry: {...telemetry, capabilityDays}});
  await ui.mouse('Tools');
  assert.match(ui.text(), /2 tools +3 calls · 1 error[\s\S]*01 +Read[\s\S]*❯ Edit/);
  assert.doesNotMatch(ui.text(), /Private/);
  await ui.key('w');
  assert.match(ui.text(), /❯ Core 1/);
  await ui.key('a');
  assert.match(ui.text(), /❯ Core 1/);
  await ui.key('d');
  assert.match(ui.text(), /❯ Files 1/);
  await ui.key('d');
  assert.match(ui.text(), /❯ Files 1/);
  await ui.key('a');
  await ui.key('\x1b[A');
  await ui.key('\r');
  assert.match(ui.text(), /❯ Read/);
  await ui.key('\r');
  assert.match(ui.text(), /id: tool:Read/);
  await ui.key('\x1b');
  await ui.mouse('◀ Reference');
  assert.match(ui.text(), /❯ 01 +Read/);
});

test('split Evals align meters and decimals and replay only the focused ID by keyboard or click', async t => {
  const s = workbenchFixture(), run = s.reports[0]!, calls: string[] = [];
  const ready = {state: 'idle'} as const;
  const actions: WorkbenchEvalActions = {subscribe: () => () => {}, snapshot: () => ready,
    async estimate() {assert.fail();}, async cancel() {assert.fail();}, async replay(id) {calls.push(id);}};
  const second = {...run, runId: 'other', tier: 'full' as const, deltaScore: 1,
    personal: {...run.personal, meanScore: 9.5, requests: 3}};
  const ui = await open(t, null, 30, 100, {...s, reports: [run, second]}, actions);
  await ui.mouse('Evals');
  await ui.key('r');
  assert.deepEqual(calls, []);
  await ui.mouse('Full · Jun 3');
  const lines = ui.text().split('\n');
  const col = (label: string, token: string) => lines.find(l => l.includes(label) && l.includes(token))!.indexOf(token);
  assert.equal(col('Quick · Jun 3', '.0 ✓'), col('Full · Jun 3', '.0 ✓'));
  assert.equal(col('fresh  ', '━'), col('personal  ', '━'));
  assert.match(ui.text(), /3 reqs/);
  assert.match(ui.text(), /CARRIED ASSETS[\s\S]*program:design\/render/);
  assert.doesNotMatch(ui.text(), /\[Run|\[Replay|fresh\*/);
  await ui.key('r');
  await ui.key('\x1b[A');
  await ui.mouse('▸ Replay offline');
  assert.deepEqual(calls, ['other', 'quick-demo']);
});
