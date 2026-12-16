import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {act} from 'react';
import {workbenchBlocks, workbenchFrame} from '../src/commands/workbench.js';
import {WorkbenchEvals, type WorkbenchEvalActions} from '../src/commands/workbench-evals.js';
import {palette} from '../src/tui/appearance/theme.js';
import {WorkbenchPage} from '../src/tui/panels/workbench-page.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {workbenchFixture} from './workbench-fixture.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

async function open(t: test.TestContext, actorId: string | null = null, rows = 15, columns = 84, snapshot = workbenchFixture(),
  evals?: WorkbenchEvalActions) {
  const screen = new TerminalScreen(), input = new Input();
  screen.columns = columns; screen.rows = rows;
  const listeners = new Set<(event: SgrMouseEvent) => void>(), reads: string[] = [];
  let instance!: ReturnType<typeof renderTerminal>, closed = false;
  await act(async () => {
    instance = renderTerminal(<MouseHost subscribe={fn => {listeners.add(fn); return () => {listeners.delete(fn);};}} color={palette.accent}>
      <WorkbenchPage view={{actorId, snapshot}} width={columns} height={rows} evals={evals} onClose={() => {closed = true;}}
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
  assert.match(ui.text(), /design\/render · ! changed since check/);
  assert.doesNotMatch(ui.text(), /revision|program:|unknown/i);
  await ui.key('\r');
  assert.match(ui.text(), /Workbench · Team/);
  assert.doesNotMatch(ui.text(), /❯ Assets/);
  assert.match(ui.text(), /Asset: program:design\/render/);
  assert.match(ui.text(), /Checked revision: old-revision/);
  assert.match(ui.text(), /3 returned/);
  await ui.mouse('[◀ techne]');
  assert.match(ui.text(), /design\/render · ! changed since check/);
  await ui.mouse('Growth');
  assert.doesNotMatch(ui.text(), /Offloads|unknown|tool:|skill:|program:/i);
  assert.match(ui.text(), /\/undo: 0/);
  assert.doesNotMatch(ui.text(), /kalon|P95|3 returned/);
  await ui.key('\x1b[F');
  await ui.mouse('render ×2');
  assert.match(ui.text(), /Asset: tool:mcp:demo:render/);
  assert.match(ui.text(), /P50 100ms \/ P95 250ms · n=8/);
  assert.match(ui.text(), /techne ×2 · kalon ×8/);
  await ui.mouse('render · 7 direct');
  assert.doesNotMatch(ui.text(), /P50 100/);
  await ui.mouse('render · 7 direct', 'move');
  assert.match(ui.text(), /in Script ▸/);
  await ui.key('\r');
  assert.match(ui.text(), /in Script ▾/);
  await ui.mouse('Esc Back');
  assert.match(ui.text(), /render ×2/);
  await ui.mouse('lighting ×1');
  assert.match(ui.text(), /Asset: skill:project:lighting/);
  assert.match(ui.text(), /Visible to: techne/);
});

test('window controls reuse the snapshot, show partial coverage and isolate historical eval spend', async t => {
  const ui = await open(t, null, 26);
  await ui.mouse('Telemetry');
  assert.match(ui.text(), /3 sessions · Updating 2 sessions… · 1 field missing/);
  assert.match(ui.text(), /Cache hit: 10.0%/);
  assert.match(ui.text(), /\$4\.00 · EUR 3\.00/);
  await ui.mouse('30d');
  assert.match(ui.text(), /42 sessions/);
  await ui.key(']'); await ui.key(']'); await ui.key(']'); await ui.key(']');
  assert.deepEqual(ui.reads, ['30d', 'all', 'session']);
  await ui.mouse('Evals');
  assert.match(ui.text(), /Isolated · Read-only snapshot/);
  assert.match(ui.text(), /Quick \(T04\+T09\)/);
  assert.match(ui.text(), /fresh\*: 70 · reused/);
  assert.doesNotMatch(ui.text(), /SHA-256|program:|baseline-demo|quick-demo|a{12}|b{12}/);
  await ui.mouse('Run details');
  assert.match(ui.text(), /Reused from: baseline-demo/);
  assert.match(ui.text(), /Historical baseline: \$9\.00 estimated/);
  assert.match(ui.text(), /Actual run usage: \$2\.00 estimated/);
  assert.match(ui.text(), /Replay: verified/);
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
  await ui.key('\x1b[D');
  assert.deepEqual(calls, []);
  await ui.key('\r');
  assert.match(ui.text(), /T04, T09/);
  assert.match(ui.text(), /2 tasks × 1 side \(fresh\* reused\)/);
  assert.match(ui.text(), /Reused from: prior/);
  assert.match(ui.text(), /Last quick run: \$2\.00 · 4 reqs/);
  assert.match(ui.text(), /Includes programs\./);
  assert.equal(ui.text().match(/No memory write-back/g)?.length, 1);
  assert.match(ui.text(), /paid model requests/);
  assert.match(ui.text(), /❯ \[Back\]/);
  await ui.key('\r');
  await ui.mouse('[Full]');
  assert.match(ui.text(), /T02, T04, T06, T09/);
  assert.match(ui.text(), /4 tasks × 2 sides \(paired\)/);
  assert.match(ui.text(), /No previous run/);
  assert.match(ui.text(), /Memory and skills only\./);
  assert.doesNotMatch(ui.text(), /proof|prior|Includes programs/);
  assert.deepEqual(calls, ['quick', 'full']);
  await ui.key('\x1b[B');
  await ui.key('\r');
  assert.match(ui.text(), /personal · t09/);
  await ui.mouse('[Cancel]');
  assert.match(ui.text(), /Evaluation cancelled/);
  await ui.mouse('[Replay offline]');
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
  await ui.mouse('[Quick]');
  assert.match(ui.text(), /Last quick run: \$11\.00 · 7 personal reqs/);
  assert.equal(ui.text().match(/No memory write-back/g)?.length, 1);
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
  await ui.key('\x1b[D');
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
  await ui.mouse('Assets');
  assert.doesNotMatch(ui.text(), /revision|Asset:|P50|unknown/i);
  await ui.mouse('render · 7 direct');
  assert.match(ui.text(), /P50 ≥60s \/ P95 ≥60s/);
  assert.doesNotMatch(ui.text(), /60000/);
});

test('at 38 columns team totals stay on single lines and currency detail is available by keyboard', async t => {
  const ui = await open(t, null, 26, 38);
  assert.match(ui.text(), /Esc Close · Enter Open · ←→ Tabs *$/m);
  await ui.key('\x1b[C');
  assert.match(ui.text(), /Esc Close · Enter Expand · ←→ Tabs *$/m);
  assert.match(ui.text(), /design\/render · ! changed/);
  assert.doesNotMatch(ui.text(), /revision|in Script|Asset:|unknown/i);
  await ui.key('\x1b[C');
  const top = ui.text();
  assert.match(top, /Updating 2 sessions…/);
  assert.match(top, /Est. cost: 2 currencies/);
  assert.match(top, /Direct: 8/);
  assert.match(top, /In Script: 4/);
  assert.doesNotMatch(top, /EUR|\$4|unknown/i);
  await ui.key('\x1b[B'); await ui.key('\x1b[B'); await ui.key('\r');
  assert.match(ui.text(), /\$4\.00 estimated/);
  assert.match(ui.text(), /EUR 3\.00/);
});
