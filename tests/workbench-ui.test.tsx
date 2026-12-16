import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {act} from 'react';
import {workbenchBlocks, workbenchFrame} from '../src/commands/workbench.js';
import {WorkbenchEvals, type WorkbenchEvalActions} from '../src/commands/workbench-evals.js';
import {displayWidth} from '../src/tui/terminal/text.js';
import {palette} from '../src/tui/appearance/theme.js';
import {WorkbenchPage} from '../src/tui/panels/workbench-page.js';
import {compactTabStep, tabRow} from '../src/tui/components/tab-row.js';
import {MouseHost, type SgrMouseEvent} from '../src/tui/terminal/mouse.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';
import {workbenchFixture} from './workbench-fixture.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class Input extends PassThrough {isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}}

async function open(t: test.TestContext, actorId: string | null = null, rows = 15, columns = 84, snapshot = workbenchFixture(),
  evals?: WorkbenchEvalActions, loading = false) {
  const screen = new TerminalScreen(), input = new Input();
  screen.columns = columns; screen.rows = rows;
  const listeners = new Set<(event: SgrMouseEvent) => void>(), reads: string[] = [];
  let instance!: ReturnType<typeof renderTerminal>, closed = false;
  const page = (pending: boolean) =>
    <MouseHost subscribe={fn => {listeners.add(fn); return () => {listeners.delete(fn);};}} color={palette.accent}>
      <WorkbenchPage view={pending ? {actorId} : {actorId, snapshot}} width={columns} height={rows} evals={evals} onClose={() => {closed = true;}}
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
    await act(async () => {input.write(value);});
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

test('Tab keeps the actor tab selected during the initial scan and Right opens the loaded asset', async t => {
  const ui = await open(t, 'techne', 20, 80, workbenchFixture(), undefined, true);
  assert.match(ui.text(), /Loading project files/);
  await ui.key('\t');
  await ui.resolve();
  assert.match(ui.text(), /design\/render/);
  assert.doesNotMatch(ui.text(), /Loading project files|Environment/);
  await ui.key('\x1b[C');
  assert.match(ui.text(), /id: program:design\/render/);
  await ui.key('\x1b[D');
  await ui.key('\t');
  assert.match(ui.text(), /Active skills[\s\S]*Decisions/);
});

test('Team roster restores the scrolled card after keyboard drill, horizontal switch and actor menu', async t => {
  const ui = await open(t);
  assert.match(ui.text(), /❯ +◈ Logox/);
  await ui.key('\x1b[B'); await ui.key('\x1b[B');
  const roster = ui.text();
  assert.match(roster, /❯ +⊞ Techne/);
  assert.doesNotMatch(roster, /Shared:/);
  await ui.key('\r');
  assert.match(ui.text(), /Workbench · Techne/);
  assert.doesNotMatch(ui.text(), /Telemetry|Evals/);
  await ui.key(']');
  assert.match(ui.text(), /Workbench · Kalon/);
  await ui.mouse('a Actors');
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
  assert.match(ui.text(), /Workbench · Team/);
  assert.doesNotMatch(ui.text(), /❯ Assets/);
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
  await ui.key('\x1b[D');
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
  await ui.key('\x1b[D');
  assert.match(ui.text(), /❯ ▸ Run quick/);
  await ui.key('\x1b[D');
  assert.ok(ui.closed());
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
  await ui.mouse('Assets');
  assert.doesNotMatch(ui.text(), /revision|Asset:|P50|unknown/i);
  await ui.mouse('✗ render');
  assert.match(ui.text(), /P50 ≥60s \/ P95 ≥60s/);
  assert.doesNotMatch(ui.text(), /60000/);
});

test('at 38 columns team totals stay on single lines and currency detail is available by keyboard', async t => {
  const ui = await open(t, null, 26, 38);
  assert.match(ui.text(), /↑↓ Select · Enter Open · Esc Close *$/m);
  await ui.key('\t');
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
    assert.equal(ui.text().includes('PULSE · 7D'), split);
    assert.equal(ui.text().includes('4 calls · 20.0% cache'), !compact);
    await ui.key('\x1b[C');
    chrome();
    assert.match(ui.text(), /◀ Team +Workbench · Logox/);
    await ui.key('\x1b[D');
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
  assert.match(ui.text(), /❯ ● ⊞ Techne/);
  assert.match(ui.text(), /PULSE · 7D[\s\S]*Cache hit +━+─+ 20.0%/);
  assert.match(ui.text(), /RECENT GROWTH[\s\S]*Cache \+5.0 pts vs last week/);
  assert.doesNotMatch(ui.text().split('RECENT GROWTH')[1]!, /cache hit/i);
  assert.match(ui.text(), /TOP LOADOUT[\s\S]*lighting +━+ 5[\s\S]*render +━+─+ 2/);
  await ui.mouse('Enter Open');
  await ui.mouse('Tab/Shift+Tab Tabs');
  assert.match(ui.text(), /Maintained or used/);
  await ui.mouse('Shift+Tab Tabs');
  assert.match(ui.text(), /Environment/);
  await ui.point(97, 0);
  assert.ok(ui.closed());
});

test('assets keep status and counts in fixed columns and unused tools expand in place', async t => {
  const s = workbenchFixture();
  const ui = await open(t, null, 30, 96, {...s, tools: [...s.tools, {name: 'Edit', assetId: 'tool:Edit'}]});
  await ui.mouse('Assets');
  assert.match(ui.text(), /PROGRAMS · 1[\s\S]*SKILLS · 1[\s\S]*DECISIONS · 1[\s\S]*TOOLS · 2/);
  await ui.mouse('✗ render');
  assert.match(ui.text(), /❯ ✗ render +×10/);
  assert.match(ui.text(), /id: tool:mcp:demo:render/);
  assert.match(ui.text(), /P50 100ms \/ P95 250ms · n=8/);
  await ui.mouse('+ 1 unused built-in tools ▸');
  assert.match(ui.text(), /Edit +×0/);
  await ui.key('\r');
  assert.doesNotMatch(ui.text(), /Edit +×0/);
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
