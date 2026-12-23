import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {computeAnamnesisOverview, readProjectNotices, readProjectUsageRecords} from '../src/anamnesis/overview.js';
import {memoryReadKey, skillReadKey} from '../src/anamnesis/read-state.js';
import {SkillStore} from '../src/anamnesis/skills.js';
import type {UsageRecord} from '../src/context/budget.js';
import type {Activity} from '../src/runtime/contracts.js';
import type {ReadNotice} from '../src/runtime/notices.js';
import type {AnamnesisData} from '../src/runtime/anamnesis-view.js';
import {palette} from '../src/tui/appearance/theme.js';
import {anamnesisLayout, initialAnamnesisState, stepAnamnesis} from '../src/tui/panels/anamnesis-layout.js';
import {groupSection, roundedCard} from '../src/tui/panels/card-frame.js';

const priceConfig = {
  models: {
    'openai/test-model': {prices: {currency: 'USD', input: 2.0, output: 10.0, cache_read: 0.2, cache_write: 2.5}},
  },
};

test('computeAnamnesisOverview derives Library, Activity, Use and Cost figures accurately from fixtures (no terminal)', () => {
  const memories = [
    {name: 'prefer-tabs', scope: 'project' as const, type: 'feedback' as const, description: 'Tabs', content: 'Use tabs.', filePath: '/p/prefer-tabs.md', learnedAt: '2026-12-05', learnedBy: 'logox'},
    {name: 'build-step', scope: 'project' as const, type: 'project' as const, description: 'Build first', content: 'npm run build', filePath: '/p/build-step.md', learnedAt: '2026-12-04', learnedBy: 'techne'},
    {name: 'role', scope: 'user' as const, type: 'user' as const, description: 'Staff', content: 'Staff eng.', filePath: '/u/role.md', learnedAt: '2026-12-01', learnedBy: 'logox'},
  ];
  const skills = [
    {name: 'run-fast', path: '/p/run-fast.md', scope: 'project' as const, actor: 'techne', category: 'testing', description: 'Run one test', body: 'Run compiled js.', learnedAt: '2026-12-05', learnedBy: 'techne'},
    {name: 'check-diffs', path: '/u/check-diffs.md', scope: 'user' as const, actor: 'logox', category: 'git', description: 'Diff before commit', body: 'Check git diff.', learnedAt: '2026-12-02', learnedBy: 'logox'},
    {name: 'stale-habit', path: '/p/stale-habit.md', scope: 'project' as const, actor: 'kalon', category: 'css', description: 'Never loaded', body: 'Unused.', learnedAt: '2026-12-03', learnedBy: 'kalon'},
  ];
  const readKeys = new Set([memoryReadKey('user', 'role'), skillReadKey('check-diffs')]);
  const skillUsage = {
    project: {'run-fast': {count: 6}},
    user: {'check-diffs': {count: 2}},
    sessions: {project: {'run-fast': ['s1', 's2', 's3']}, user: {'check-diffs': ['s1', 's2']}},
  };
  const sessionUsage: UsageRecord[] = [
    {id: 'u1', model: 'openai/test-model', category: 'task', input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0},
    {id: 'u2', model: 'openai/test-model', category: 'harvest', input: 50_000, output: 2_000, cacheRead: 40_000, cacheWrite: 0},
    {id: 'u3', model: 'openai/test-model', category: 'anamnesis', input: 10_000, output: 1_000, cacheRead: 0, cacheWrite: 0},
  ];
  const projectUsage: UsageRecord[] = [
    ...sessionUsage, // overlaps with sessionUsage -> must deduplicate by id
    {id: 'prev-h1', model: 'openai/test-model', category: 'harvest', input: 40_000, output: 1_000, cacheRead: 30_000, cacheWrite: 0},
  ];
  const notices: ReadNotice[] = [
    {
      id: 'harvest:s2:100', kind: 'read', sessionId: 's2', at: 1_765_000_000_000, tone: 'info',
      parts: [
        {text: 'Harvested 14:20'},
        {text: 'recap', action: {kind: 'jump-activity', activityId: 'a1'}},
        {text: '2 memories', action: {kind: 'open-anamnesis', tab: 'memory', items: ['project/prefer-tabs', 'project/build-step'], counts: {created: 1, updated: 1, deleted: 0}}},
        {text: '2 skills', action: {kind: 'open-anamnesis', tab: 'skills', items: ['run-fast', 'check-diffs'], counts: {created: 1, patched: 1, promoted: 0}}},
        {text: 'compacted 60% → 25%'},
        {text: 'Restore full context', button: true, action: {kind: 'command', name: 'fold', args: 'restore logox'}},
      ],
    },
    {
      id: 'harvest:s1:50', kind: 'read', sessionId: 's1', at: 1_764_900_000_000, tone: 'info',
      parts: [
        {text: 'Harvested 10:00'},
        // Legacy open-page harvest notice from an earlier session is still parsed accurately.
        {text: '1 skill', action: {kind: 'open-page', title: 'Learned skills', text: '## Promoted · logox/git/check-diffs (project → user)', markdown: true}},
        {text: 'full context kept'},
      ],
    },
  ];
  const activities: Activity[] = [
    {
      sessionId: 's2', activityId: 'a1', ownerId: 'anamnesis', kind: 'anamnesis', title: 'Anamnesis', status: 'completed',
      stage: 'Done', version: 1, createdAt: 1_765_000_010_000,
      detail: 'Learned skills\n• run-fast (created, project techne/testing)\n\nSkill changes refused\n• bad-skill: body over 8 KiB',
    },
  ];

  const overview = computeAnamnesisOverview({
    memories, skills, archivedLearned: {project: 1, user: 0}, readKeys, skillUsage,
    sessionUsage, projectUsage, notices, activities, config: priceConfig,
  });

  // Library
  assert.deepEqual(overview.library, {
    memoriesTotal: 3, memoriesProject: 2, memoriesUser: 1, memoriesUnread: 2,
    skillsTotal: 3, skillsProject: 2, skillsUser: 1, skillsUnread: 2,
    archivedTotal: 1, archivedProject: 1, archivedUser: 0,
  });
  // Activity
  assert.equal(overview.activity.harvestsSession, 1);
  assert.equal(overview.activity.harvestsProject, 2, 'deduplicated session + prior session');
  assert.equal(overview.activity.transcriptSession, 1);
  assert.equal(overview.activity.transcriptProject, 1);
  assert.equal(overview.activity.lastRunAt, 1_765_000_010_000);
  assert.equal(overview.activity.memoriesWritten, 2);
  assert.equal(overview.activity.skillsCreated, 1);
  assert.equal(overview.activity.skillsPatched, 1);
  assert.equal(overview.activity.skillsPromoted, 1);
  assert.equal(overview.activity.skillsRefused, 1);
  assert.equal(overview.activity.recaps, 1);
  assert.equal(overview.activity.dreams, 2);
  assert.equal(overview.activity.compactionsApplied, 1);
  assert.equal(overview.activity.compactionsKept, 1);
  // Use
  assert.deepEqual(overview.use.topUsed, [
    {name: 'run-fast', scope: 'project', actor: 'techne', uses: 6, sessions: 3},
    {name: 'check-diffs', scope: 'user', actor: 'logox', uses: 2, sessions: 2},
  ]);
  assert.equal(overview.use.neverUsed, 1);
  // Cost
  assert.equal(overview.cost.sessionHarvest.tokens, 52_000);
  assert.equal(overview.cost.sessionAnamnesis.tokens, 11_000);
  assert.equal(overview.cost.sessionTotal.tokens, 63_000);
  assert.equal(overview.cost.projectTotal.tokens, 104_000);
  assert.ok(overview.cost.sessionTotal.usd! > 0 && overview.cost.projectTotal.usd! > overview.cost.sessionTotal.usd!);
  assert.ok(overview.cost.sessionSharePct! > 0 && overview.cost.sessionSharePct! < 100);
});

test('disk helpers read project usage files, cross-session notices, and archived learned skills safely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'logox-overview-disk-'));
  try {
    const stateDir = join(root, 'state');
    await mkdir(join(stateDir, 'usage'), {recursive: true});
    await mkdir(join(stateDir, 'sessions', 's1'), {recursive: true});
    await mkdir(join(stateDir, 'sessions', 's2'), {recursive: true});
    await writeFile(join(stateDir, 'usage', 'a.json'), JSON.stringify([
      {id: 'r1', model: 'openai/x', category: 'harvest', input: 1000, output: 200, cacheRead: 500, cacheWrite: 0},
    ]));
    await writeFile(join(stateDir, 'usage', 'corrupt.json'), 'not json');
    await writeFile(join(stateDir, 'sessions', 's1', 'notices.json'), JSON.stringify([
      {id: 'harvest:s1:1', kind: 'read', sessionId: 's1', at: 1000, tone: 'info', parts: [{text: 'Harvested 10:00'}, {text: 'recap'}]},
    ]));
    // s2 disk file should be ignored in favor of liveNotices for s2
    await writeFile(join(stateDir, 'sessions', 's2', 'notices.json'), JSON.stringify([
      {id: 'harvest:s2:stale', kind: 'read', sessionId: 's2', at: 2000, tone: 'info', parts: [{text: 'Stale'}]},
    ]));
    const liveS2: ReadNotice[] = [{id: 'harvest:s2:live', kind: 'read', sessionId: 's2', at: 3000, tone: 'info', parts: [{text: 'Harvested 11:00'}]}];

    const usage = await readProjectUsageRecords(stateDir);
    assert.equal(usage.length, 1);
    assert.equal(usage[0]!.id, 'r1');

    const notices = await readProjectNotices(stateDir, 's2', liveS2);
    assert.deepEqual(notices.map(n => n.id).sort(), ['harvest:s1:1', 'harvest:s2:live']);

    // Archived learned vs archived hand-written skills
    const projSkills = join(root, 'project', '.logox', 'skills');
    const userSkills = join(root, 'home', '.logox', 'skills');
    await mkdir(join(projSkills, '.archive', 'techne', 'testing'), {recursive: true});
    await mkdir(join(projSkills, '.archive', 'techne', 'testing', 'old-learned'), {recursive: true});
    await writeFile(join(projSkills, '.archive', 'techne', 'testing', 'old-learned', 'SKILL.md'), '---\nname: old-learned\ndescription: x\nmetadata: {logox-origin: learned}\n---\nBody.\n');
    await writeFile(join(projSkills, '.archive', 'techne', 'testing', 'old-manual.md'), '---\nname: old-manual\ndescription: x\n---\nBody.\n');
    const store = new SkillStore({user: userSkills, project: projSkills});
    assert.deepEqual(await store.listArchivedLearned(), {project: 1, user: 0});
  } finally {await rm(root, {recursive: true, force: true});}
});

test('Overview tab renders four rounded group cards and clicking a figure opens Memory or Skills filtered to it', () => {
  const data: AnamnesisData = {
    overview: {
      library: {memoriesTotal: 3, memoriesProject: 2, memoriesUser: 1, memoriesUnread: 2, skillsTotal: 2, skillsProject: 1, skillsUser: 1, skillsUnread: 1, archivedTotal: 1, archivedProject: 1, archivedUser: 0},
      activity: {harvestsSession: 2, harvestsProject: 5, transcriptSession: 0, transcriptProject: 1, lastRunAt: Date.UTC(2026, 11, 5, 14, 30), memoriesWritten: 4, skillsCreated: 2, skillsPatched: 1, skillsPromoted: 1, skillsRefused: 0, recaps: 2, dreams: 4, compactionsApplied: 1, compactionsStaged: 0, compactionsKept: 1, compactionsRestored: 0},
      use: {topUsed: [{name: 'run-fast', scope: 'project', actor: 'techne', uses: 4, sessions: 2}], neverUsed: 1},
      cost: {
        sessionHarvest: {requests: 2, tokens: 12_400, usd: 0.0042, partial: false},
        sessionAnamnesis: {requests: 0, tokens: 0, usd: 0, partial: false},
        sessionTotal: {requests: 2, tokens: 12_400, usd: 0.0042, partial: false},
        projectTotal: {requests: 6, tokens: 48_000, usd: 0.0185, partial: false},
        sessionSharePct: 3.4,
      },
    },
    memories: [
      {id: 'project/prefer-tabs', name: 'prefer-tabs', scope: 'project', type: 'feedback', description: 'Tabs', content: 'Use tabs.', filePath: '/p/prefer-tabs.md', unread: true},
      {id: 'user/role', name: 'role', scope: 'user', type: 'user', description: 'Staff', content: 'Staff.', filePath: '/u/role.md', unread: false},
    ],
    skills: [
      {id: 'run-fast', name: 'run-fast', scope: 'project', actor: 'techne', category: 'testing', description: 'Run one test', body: 'Use node --test.', filePath: '/p/run-fast.md', learnedAt: '2026-12-05', uses: 4, unread: false},
      {id: 'unused-tip', name: 'unused-tip', scope: 'user', actor: 'logox', category: 'git', description: 'Never loaded', body: 'Check status.', filePath: '/u/unused-tip.md', learnedAt: '2026-12-04', uses: 0, unread: true},
    ],
    controls: [{id: 'recap', label: 'Recap now', value: 'Write a note'}],
  };

  const state = initialAnamnesisState(data);
  assert.equal(state.tab, 'overview', 'Overview is the first and default tab');
  const plan = anamnesisLayout({data, state, width: 82, height: 34, y: 0, pointer: null, hoverColor: palette.accent});
  const rendered = plan.rows.map(r => r.map(s => s.text).join('')).join('\n');
  for (const title of ['Library', 'Activity', 'Use', 'Cost']) assert.match(rendered, new RegExp('^ *' + title + ' *$', 'm'), title + ' is an unboxed heading');
  assert.doesNotMatch(rendered, /[╭╮╰╯│]/, 'Overview sections draw no box');
  assert.match(rendered, /2 session · 5 project/);
  assert.match(rendered, /4 uses · 2 sessions/);
  assert.match(rendered, /12\.4k tok · \$0\.0042 \(3\.4% of session\)/);

  // Clicking "Unread skills" jumps to Skills tab filtered to unread (`unused-tip` only).
  const unreadSkillsHit = plan.hits.find(h => h.command.kind === 'jump' && h.command.target.kind === 'skills' && h.command.target.filter === 'unread');
  assert.ok(unreadSkillsHit, 'Unread skills row is clickable');
  const afterUnread = stepAnamnesis(state, unreadSkillsHit.command, plan, data).state;
  assert.equal(afterUnread.tab, 'skills');
  assert.equal(afterUnread.skillFilter, 'unread');
  const filteredPlan = anamnesisLayout({data, state: afterUnread, width: 82, height: 24, y: 0, pointer: null, hoverColor: palette.accent});
  const filteredText = filteredPlan.rows.map(r => r.map(s => s.text).join('')).join('\n');
  assert.match(filteredText, /Filter: unread \(1\) · Clear filter/);
  assert.match(filteredText, /unused-tip/);
  assert.ok(!filteredText.includes('run-fast'), 'read skill filtered out');

  // Esc clears the filter back to all skills without closing the page.
  const cleared = stepAnamnesis(afterUnread, {kind: 'back'}, filteredPlan, data);
  assert.equal(cleared.effect, undefined, 'does not close page while clearing filter');
  assert.equal(cleared.state.skillFilter, 'all');

  // Clicking "Never used" jumps to Skills tab filtered to `unused`.
  const neverUsedHit = plan.hits.find(h => h.command.kind === 'jump' && h.command.target.kind === 'skills' && h.command.target.filter === 'unused');
  assert.ok(neverUsedHit, 'Never used row is clickable');
  const afterUnused = stepAnamnesis(state, neverUsedHit.command, plan, data).state;
  assert.equal(afterUnused.tab, 'skills');
  assert.equal(afterUnused.skillFilter, 'unused');

  // Clicking a top-used skill opens it directly on the Skills tab and emits markRead.
  const topHit = plan.hits.find(h => h.command.kind === 'jump' && h.command.target.kind === 'skill-item' && h.command.target.id === 'run-fast');
  assert.ok(topHit, 'top-used skill row is clickable');
  const opened = stepAnamnesis(state, topHit.command, plan, data);
  assert.equal(opened.state.tab, 'skills');
  assert.equal(opened.state.open?.id, 'run-fast');
  assert.deepEqual(opened.effect, {kind: 'markRead', itemKind: 'skill', id: 'run-fast'});
});

test('selection on cards follows the pickers: border, cursor and title in accent, NEW! in anamnesis colour, never a background; overview sections are unboxed', () => {
  const card = roundedCard({width: 40, title: 'run-fast', description: 'Run one test file', meta: 'techne · project', selected: true, unread: true});
  assert.ok(card.flat().every(seg => !('bg' in seg) || seg.bg === undefined), 'no cell of a selected card has a background');
  assert.equal(card[0]![0]!.color, palette.accent, 'selected+unread top border uses accent');
  assert.equal(card[0]![1]!.color, palette.anamnesis, 'NEW! stays palette.anamnesis');
  assert.equal(card[4]![0]!.color, palette.accent, 'selected+unread bottom border uses accent');
  const title = card[1]!;
  assert.ok(title.some(seg => seg.text === '❯ ' && seg.color === palette.accent));
  assert.ok(title.some(seg => seg.text.startsWith('run-fast') && seg.color === palette.accent));
  const selectedGroup = groupSection({width: 100, title: 'Library', rows: [{label: 'Memories', value: '3', selected: true, interactive: true}, {label: 'Skills', value: '0', tone: 'muted'}]});
  assert.ok(selectedGroup.flat().every(seg => !('bg' in seg) || seg.bg === undefined), 'no cell of a section has a background');
  assert.equal(selectedGroup.length, 4, 'heading, two entries and a blank closing row');
  assert.ok(selectedGroup[0]!.some(seg => seg.text === 'Library' && seg.color === palette.strong && seg.bold), 'heading is a bold strong label');
  assert.ok(selectedGroup[1]!.some(seg => seg.text === '❯ ' && seg.color === palette.accent));
  assert.ok(selectedGroup[1]!.some(seg => seg.text === '3' && seg.color === palette.accent), 'selected value takes the window colour');
  assert.ok(selectedGroup[2]!.some(seg => seg.text === '0' && seg.color === palette.muted && !seg.bold), 'zero stays muted');
  const valueEnd = (row: readonly {text: string}[]) => row.map(seg => seg.text).join('').trimEnd().length;
  assert.equal(valueEnd(selectedGroup[1]!), 72, 'values align at the section cap on wide panes');
  assert.ok(selectedGroup.every(row => row.reduce((sum, seg) => sum + seg.text.length, 0) === 100), 'every row fills the width');
});

test('Overview still counts session harvest outcomes from activity cards after the harvest notice auto-clears', () => {
  const activities: Activity[] = [
    {
      sessionId: 's3', activityId: 'a9', ownerId: 'anamnesis', kind: 'anamnesis', title: 'Anamnesis', status: 'completed',
      stage: 'Saved 1 memory', version: 1, createdAt: 1_765_000_050_000,
      detail: "Remembered in this project's memory\n• prefer-tabs (feedback): Use tabs\n\nLearned skills\n• run-fast (created, project techne/testing)\n• check-diffs (patched, user logox/git)",
    },
  ];
  const usage: UsageRecord[] = [{id: 'h1', model: 'openai/test-model', category: 'harvest', input: 1000, output: 100, cacheRead: 800, cacheWrite: 0}];
  const overview = computeAnamnesisOverview({
    memories: [], skills: [], archivedLearned: {project: 0, user: 0}, readKeys: new Set(),
    skillUsage: {project: {}, user: {}, sessions: {project: {}, user: {}}},
    sessionUsage: usage, projectUsage: usage, notices: [], activities, config: priceConfig,
  });
  assert.equal(overview.activity.harvestsSession, 1);
  assert.equal(overview.activity.memoriesWritten, 1);
  assert.equal(overview.activity.skillsCreated, 1);
  assert.equal(overview.activity.skillsPatched, 1);
  assert.equal(overview.activity.dreams, 1);
});
