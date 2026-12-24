import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import stringWidth from 'string-width';
import {
  collectProjectReentry,
  formatReentryTime,
  formatRestoreSummary,
  formatSessionStopHint,
  formatWelcomeBody,
  readOpenBulletinNotes,
  readOpenPlansBySession,
  readSessionOpenPlan,
  readSessionStopEvidence,
} from '../src/app/reentry.js';
import {sessionRows} from '../src/app/session-browser.js';
import type {SessionApplication} from '../src/project-host.js';
import {DIRECTOR_ID} from '../src/runtime/director-id.js';
import {renderPlan} from '../src/runtime/plan-file.js';
import {Journal} from '../src/store/journal.js';
import {SessionManager} from '../src/store/sessions.js';
import {splashLines} from '../src/tui/appearance/emblem.js';
import {echoesControl} from '../src/tui/input/echoes-control.js';

const colors = {blue: '#7da1de', bone: '#e8e4da', title: '#7da1de', muted: '#8d95a6', line: '#3b4252'};
const lineText = (line: readonly {text: string}[]) => line.map(segment => segment.text).join('');

async function withTempProject(fn: (dirs: {root: string; cwd: string; dataDir: string}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'logox-reentry-'));
  const cwd = join(root, 'project');
  const dataDir = join(root, 'data');
  await mkdir(cwd, {recursive: true});
  await mkdir(dataDir, {recursive: true});
  try {
    await fn({root, cwd, dataDir});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

test('first-time project welcome presents calm /studio, /skills and Echoes guide without fabricating to-dos', () => {
  const {body, hasReentry} = formatWelcomeBody({
    modelLabel: 'anthropic/claude-opus-5-5',
    brief: {otherSessions: 0, unreadMemories: 3, unreadSkills: 2, openBulletin: []},
  });
  assert.equal(hasReentry, false);
  assert.match(body, /^anthropic\/claude-opus-5-5 · Type \/help for assistance\n\nWorkspace/);
  assert.match(body, /\/studio\s+.*browser.*quote/i);
  assert.match(body, /\/skills\s+.*skills/i);
  assert.match(body, /Echoes\s+.*Alt\+F/i);
  assert.doesNotMatch(body, /Pick up where you left off/);
  assert.doesNotMatch(body, /new in \/anamnesis/);

  const unconfigured = formatWelcomeBody({modelLabel: undefined});
  assert.match(unconfigured.body, /No model is connected yet\.\n  \/setup    Connect a model/);
  assert.match(unconfigured.body, /\/studio/);
  assert.match(unconfigured.body, /\/skills/);
  assert.match(unconfigured.body, /Alt\+F/);
});

test('collectProjectReentry gathers real stopping-point evidence, open plan, bulletin notes and unread counts without reading full JSONL', async () => {
  await withTempProject(async ({cwd, dataDir}) => {
    const now = new Date(2026, 11, 20, 10, 30).getTime();
    const yesterday = new Date(2026, 11, 19, 21, 15).getTime();
    const stateDir = join(dataDir, 'state');
    const journal = new Journal(join(stateDir, 'sessions'));
    const manager = SessionManager.forData(dataDir, cwd, {writable: true});

    // Seed a real prior session with a finished round, an interrupted task, a paused dispatch, and a held human message.
    const prevId = 'sess-prev-1';
    await manager.touch(prevId, 'Polish studio layout');
    await journal.append({
      version: 1, sessionId: prevId, ownerId: DIRECTOR_ID, activityId: 'act-1',
      role: 'user', text: 'Polish the studio layout', time: yesterday - 60_000,
    });
    await journal.append({
      version: 1, sessionId: prevId, ownerId: DIRECTOR_ID, activityId: 'act-1',
      role: 'assistant', text: 'Adjusted grid spacing.\n<synopsis title="Studio grid spacing">Balanced left/right pane widths.</synopsis>',
      time: yesterday,
    });
    await journal.finishRecord(prevId, DIRECTOR_ID, 'act-1', 'completed');
    await journal.checkpoint(prevId, {
      activityId: 'act-2', ownerId: DIRECTOR_ID, source: 'direct',
      prompt: 'Wire browser quote bridge', taskTitle: 'Wire browser quote bridge',
      status: 'running', time: yesterday + 10_000, inputKind: 'human',
    });
    await journal.checkpoint(prevId, {
      activityId: 'act-3', ownerId: 'techne', source: DIRECTOR_ID,
      prompt: 'Audit local token check', taskTitle: 'Audit local token check',
      status: 'queued', time: yesterday + 15_000, inputKind: 'director', parentActivityId: 'act-2', batchId: 'batch-1',
    });
    // A deliberate user-stopped checkpoint must NOT inflate interruptedTasks.
    await journal.checkpoint(prevId, {
      activityId: 'act-user-stop', ownerId: DIRECTOR_ID, source: 'direct',
      prompt: 'User cancelled experiment', taskTitle: 'User cancelled experiment',
      status: 'cancelled', stopReason: 'cancelled_by_user', time: yesterday + 12_000, inputKind: 'human',
    });
    await journal.saveHeld(prevId, [{
      id: 'held-1', sessionId: prevId, ownerId: DIRECTOR_ID, windowId: DIRECTOR_ID, text: 'Also check 38-col narrow tier', time: yesterday + 20_000,
    }]);

    // Seed an active plan file for that session using the canonical `renderPlan()` serializer.
    await mkdir(join(cwd, '.logox', 'plans'), {recursive: true});
    await writeFile(join(cwd, '.logox', 'plans', 'p1.md'), renderPlan({
      id: 'p1',
      title: 'Polish studio delivery',
      status: 'active',
      sessionId: prevId,
      createdAt: yesterday - 30_000,
      updatedAt: yesterday,
      nodes: [
        {id: '1', title: 'Design layout', owner: DIRECTOR_ID, after: [], acceptance: [], links: [], accepted: {by: DIRECTOR_ID, at: yesterday, evidence: []}},
        {id: '2', title: 'Verify local bridge security', owner: 'techne', after: ['1'], acceptance: [], links: []},
        {id: '3', title: 'Check pixel palette', owner: 'kalon', after: ['1'], acceptance: [], links: []},
      ],
    }), 'utf8');

    // Seed `.logox/bulletin.md` with one real open handoff question and one fenced decoy.
    await writeFile(join(cwd, '.logox', 'bulletin.md'), [
      '# Bulletin',
      '',
      '```md',
      '## [handoff:fake] Inside fence',
      '- Open: Should be ignored',
      '```',
      '',
      '## [handoff:studio-auth] Studio local channel',
      '- Open: Confirm token refresh on browser reload',
    ].join('\n'), 'utf8');

    const brief = await collectProjectReentry({
      cwd,
      dataDir,
      currentSessionId: 'sess-current',
      journal,
      unreadAnamnesis: async () => ({memories: 2, skills: 1}),
      now,
    });

    assert.equal(brief.otherSessions, 1);
    assert.equal(brief.unreadMemories, 2);
    assert.equal(brief.unreadSkills, 1);
    assert.deepEqual(brief.openBulletin, [
      {id: 'studio-auth', title: 'Studio local channel', open: 'Confirm token refresh on browser reload'},
    ]);
    assert.ok(brief.latestSession);
    assert.equal(brief.latestSession.id, prevId);
    assert.equal(brief.latestSession.lastRoundTitle, 'Studio grid spacing');
    assert.equal(brief.latestSession.interruptedTasks, 1);
    assert.equal(brief.latestSession.pausedTasks, 1);
    assert.equal(brief.latestSession.heldMessages, 1);
    assert.deepEqual(brief.latestSession.openPlan, {
      title: 'Polish studio delivery',
      total: 3,
      remaining: 2,
      nextStep: 'Verify local bridge security',
    });

    const formatted = formatWelcomeBody({modelLabel: 'openai/gpt-5', brief, now});
    assert.equal(formatted.hasReentry, true);
    assert.match(formatted.body, /Pick up where you left off/);
    assert.match(formatted.body, /Last session\s+Polish studio layout/);
    assert.match(formatted.body, /Stopped at\s+.*interrupted · 1 paused · 1 held · plan 2\/3 left/);
    assert.match(formatted.body, /Waiting\s+3 new in \/anamnesis · Board: Confirm token refresh on browser reload/);
    assert.match(formatted.body, /Continue\s+Enter Last session · Ctrl\+R All sessions/);
  });
});

test('readOpenBulletinNotes refuses symlinked bulletin files and readSessionOpenPlan ignores closed plans', async () => {
  await withTempProject(async ({root, cwd}) => {
    await mkdir(join(cwd, '.logox', 'plans'), {recursive: true});
    const outside = join(root, 'outside.md');
    await writeFile(outside, '## [handoff:leak] Outside\n- Open: Secret outside file\n', 'utf8');
    try {
      await symlink(outside, join(cwd, '.logox', 'bulletin.md'));
      assert.deepEqual(await readOpenBulletinNotes(cwd), []);
    } catch {
      // On Windows without symlink privileges, skip symlink creation gracefully.
    }

    await writeFile(join(cwd, '.logox', 'plans', 'p2.md'), renderPlan({
      id: 'p2',
      title: 'Closed plan',
      status: 'closed',
      sessionId: 's1',
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now(),
      nodes: [
        {id: '1', title: 'Done', owner: DIRECTOR_ID, after: [], acceptance: [], links: [], accepted: {by: DIRECTOR_ID, at: Date.now(), evidence: []}},
      ],
    }), 'utf8');
    assert.equal(await readSessionOpenPlan(cwd, 's1'), undefined);
  });
});

test('formatRestoreSummary stays silent on clean resumes and reports exact unfinished counts when work stopped', () => {
  assert.equal(formatRestoreSummary({interruptedTasks: 0, pausedTasks: 0, heldMessages: 0}), undefined);
  assert.equal(
    formatRestoreSummary({
      interruptedTasks: 1,
      pausedTasks: 2,
      heldMessages: 1,
      openPlan: {title: 'Studio bridge', total: 4, remaining: 2},
    }),
    'Resumed · 1 interrupted task · 2 paused dispatches · 1 held message in Inbox · open plan "Studio bridge" (2/4 left)',
  );
});

test('sessionRows appends stopping-point hints only for sessions with real unfinished evidence', () => {
  const source = {sessionId: 'current'} as unknown as SessionApplication;
  const now = new Date(2026, 11, 20, 10, 0).getTime();
  const rows = sessionRows(
    source,
    [
      {version: 1, id: 's-stopped', project: '/p', created: now - 1000, updated: now, title: 'Stopped work'},
      {version: 1, id: 's-clean', project: '/p', created: now - 2000, updated: now - 1000, title: 'Clean work'},
    ],
    new Map([
      ['s-stopped', {id: 's-stopped', title: 'Stopped work', updated: now, interruptedTasks: 1, pausedTasks: 0, heldMessages: 2}],
      ['s-clean', {id: 's-clean', title: 'Clean work', updated: now - 1000, interruptedTasks: 0, pausedTasks: 0, heldMessages: 0}],
    ]),
  );
  assert.match(rows[0]!.description ?? '', /interrupted · 2 held$/);
  assert.doesNotMatch(rows[1]!.description ?? '', /interrupted|held|paused|plan/);
  assert.equal(formatSessionStopHint({interruptedTasks: 0, pausedTasks: 0, heldMessages: 0}), '');
});

test('splashLines renders re-entry details cleanly within width and height across large, regular (120x24), small and stacked terminals', () => {
  const info = ['anthropic/claude-opus-5-5 · Type /help for assistance'];
  const details = [
    'Pick up where you left off',
    '  Last session  Polish studio layout · Yesterday 21:15',
    '  Stopped at    Wire browser quote bridge · interrupted · 1 held',
    '  Waiting       2 new in /anamnesis',
    '  Continue      Ctrl+R Resume · /studio · /skills · Alt+F Echoes',
  ];

  // Without details: legacy row counts remain identical.
  assert.equal(splashLines({width: 120, height: 24, colors, title: 'Session abc', info, version: '0.1.0'})!.length, 17);

  // With details: fits within height and width on every tier, including compact 120x19 timelineHeight.
  for (const [width, height] of [[160, 40], [120, 28], [120, 19], [100, 26], [60, 40]] as const) {
    const rendered = splashLines({width, height, colors, title: 'Session abc', info, details, version: '0.1.0'})!;
    assert.ok(rendered.length <= height, `${width}x${height}: ${rendered.length} <= ${height}`);
    assert.ok(rendered.every(line => stringWidth(lineText(line)) <= width), `${width}x${height} width`);
    const joined = rendered.map(lineText).join('\n');
    assert.match(joined, /Pick up where you left off/, `${width}x${height} shows re-entry header`);
    assert.match(joined, /Polish studio layout/, `${width}x${height} shows last session`);
  }
});

test('echoesControl supports resume mode on welcome hairline without breaking boolean quote/echoes callers', () => {
  const resume = echoesControl(100, '#7da1de', 'resume')!;
  assert.equal(resume.segments.map(s => s.text).join(''), ' Resume · Ctrl+R ');
  const echoes = echoesControl(100, '#7da1de', false)!;
  assert.equal(echoes.segments.map(s => s.text).join(''), ' ⌕ Echoes · Alt+F ');
  for (const width of [10, 12, 24, 38, 80]) {
    const idle = echoesControl(width, '#7da1de', 'echoes')!;
    const hover = echoesControl(width, '#7da1de', 'echoes', true)!;
    const text = hover.segments.map(s => s.text).join('');
    assert.ok(hover.x >= 0 && hover.x + hover.width === width - 2);
    assert.equal(stringWidth(text), hover.width);
    assert.ok(text.endsWith(idle.segments.map(s => s.text).join('')));
    if (width >= 38) assert.match(text, /Search/);
  }
  const quote = echoesControl(100, '#7da1de', true)!;
  assert.equal(quote.segments.map(s => s.text).join(''), ' Quote · Alt+Q ');
});

test('readOpenPlansBySession finds p137 ahead of p60..p99 in numeric order and shares one bounded scan across sessions', async () => {
  await withTempProject(async ({cwd}) => {
    const dir = join(cwd, '.logox', 'plans');
    await mkdir(dir, {recursive: true});
    const now = Date.now();
    // Create 40 closed plans p60..p99 (lexicographically greater than "p137.md") plus active p137 and p136.
    for (let n = 60; n <= 99; n++) {
      await writeFile(join(dir, `p${n}.md`), renderPlan({
        id: `p${n}`,
        title: `Old plan ${n}`,
        status: 'closed',
        sessionId: `old-${n}`,
        createdAt: now - 100_000,
        updatedAt: now - 50_000,
        nodes: [{id: '1', title: 'Done', owner: DIRECTOR_ID, after: [], acceptance: [], links: [], accepted: {by: DIRECTOR_ID, at: now - 50_000, evidence: []}}],
      }), 'utf8');
    }
    await writeFile(join(dir, 'p137.md'), renderPlan({
      id: 'p137',
      title: 'Release polish p137',
      status: 'active',
      sessionId: 'sess-latest',
      createdAt: now - 5_000,
      updatedAt: now,
      nodes: [
        {id: '1', title: 'Ship studio', owner: DIRECTOR_ID, after: [], acceptance: [], links: [], accepted: {by: DIRECTOR_ID, at: now, evidence: []}},
        {id: '2', title: 'Verify reentry', owner: 'techne', after: ['1'], acceptance: [], links: []},
      ],
    }), 'utf8');
    await writeFile(join(dir, 'p136.md'), renderPlan({
      id: 'p136',
      title: 'Parallel session p136',
      status: 'active',
      sessionId: 'sess-other',
      createdAt: now - 8_000,
      updatedAt: now - 1_000,
      nodes: [
        {id: '1', title: 'Audit skills', owner: 'kalon', after: [], acceptance: [], links: []},
      ],
    }), 'utf8');

    const latest = await readSessionOpenPlan(cwd, 'sess-latest', now);
    assert.deepEqual(latest, {title: 'Release polish p137', total: 2, remaining: 1, nextStep: 'Verify reentry'});

    const allOpen = await readOpenPlansBySession(cwd, {now});
    assert.equal(allOpen.size, 2);
    assert.equal(allOpen.get('sess-latest')?.title, 'Release polish p137');
    assert.equal(allOpen.get('sess-other')?.title, 'Parallel session p136');
  });
});

test('formatReentryTime formats today, yesterday and earlier dates honestly', () => {
  const now = new Date(2026, 11, 20, 10, 30).getTime();
  assert.equal(formatReentryTime(new Date(2026, 11, 20, 9, 5).getTime(), now), 'Today 09:05');
  assert.equal(formatReentryTime(new Date(2026, 11, 19, 21, 15).getTime(), now), 'Yesterday 21:15');
  assert.equal(formatReentryTime(new Date(2026, 11, 15, 14, 0).getTime(), now), 'Dec 15');
  assert.equal(formatReentryTime(new Date(2025, 10, 8, 14, 0).getTime(), now), 'Nov 8 2025');
});
