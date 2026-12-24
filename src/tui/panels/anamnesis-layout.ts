/**
 * Pure layout and reducer for `/anamnesis`: four tabs (`Overview`, `Memory`, `Skills`, `Controls`), unboxed label/value sections for Overview,
 * rounded-corner item cards for Memory and learned Skills (with unread Anamnesis border + `NEW!`, accent border + `❯` on selection),
 * full-text detail view on open, external edit (`e`), delete/archive with inline confirmation (`x`), and promote/demote (`p`).
 * Drawing and mouse hit-testing come from this one plan.
 */
import type {
  AnamnesisControlId, AnamnesisData, AnamnesisMemoryFilter, AnamnesisMemoryItem,
  AnamnesisOverview, AnamnesisOverviewCostBucket, AnamnesisSkillFilter, AnamnesisSkillItem, AnamnesisTabId, AnamnesisTarget,
} from '../../runtime/anamnesis-view.js';
import {litRuleSegments, TAB_SPECULAR_SPREAD, type RuleLight} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {panePadding, panelRows} from '../components/panel-frame.js';
import {inRegion, type Pointer, type Region} from '../terminal/mouse.js';
import {clipLine, displayWidth as stringWidth, safeText, wrapCells} from '../terminal/text.js';
import {tabRow, tabRowLights} from '../components/tab-row.js';
import {CARD_HEIGHT, groupSection, roundedCard, type GroupCardRow} from './card-frame.js';
import type {Seg} from './settings-layout.js';
import {selectionLook} from '../appearance/selection.js';
import {familyPart} from '../appearance/family.js';
import {isNew, orderMemories, orderSkills, recollectionControls, recollectionMemories, recollectionNote, recollectionOverview, recollectionSkills, type RecollectionBody} from '../retro/recollection.js';
import type {GridDirection} from './workbench-grid.js';

export const EMPTY_MEMORY_TEXT = 'No records yet. Anamnesis saves them when a prompt cache is about to expire, and you can ask any actor to remember something.';
export const EMPTY_SKILLS_TEXT = 'No learned skills yet. Anamnesis writes them during cache harvests; hand-written skills live in /skills.';
/** Retro Modern lays out the body itself and puts what belongs together side by side (`retro/recollection.ts`); indices always follow the shown order. */
const ownBody = familyPart(false, true);
export const ANAMNESIS_TABS: readonly AnamnesisTabId[] = ['overview', 'memory', 'skills', 'controls'];

export interface AnamnesisOpenItem {
  readonly kind: 'memory' | 'skill';
  readonly id: string;
  readonly scroll: number;
}
export interface AnamnesisConfirm {
  readonly kind: 'memory' | 'skill';
  readonly id: string;
  readonly prompt: string;
}
export interface AnamnesisViewState {
  readonly tabsFocused?: boolean;
  readonly tab: AnamnesisTabId;
  readonly selected: Readonly<Record<AnamnesisTabId, number>>;
  readonly scroll: Readonly<Record<AnamnesisTabId, number>>;
  readonly memoryFilter: AnamnesisMemoryFilter;
  readonly skillFilter: AnamnesisSkillFilter;
  readonly open?: AnamnesisOpenItem | undefined;
  readonly confirm?: AnamnesisConfirm | undefined;
  /** One-shot status line shown on open (e.g. when a linked item was deleted since the harvest); cleared on next action. */
  readonly status?: string | undefined;
}

export type OverviewTarget =
  | {readonly kind: 'memory'; readonly filter: AnamnesisMemoryFilter}
  | {readonly kind: 'skills'; readonly filter: AnamnesisSkillFilter}
  | {readonly kind: 'skill-item'; readonly id: string}
  | {readonly kind: 'memory-item'; readonly id: string};

export type AnamnesisCommand =
  | {readonly kind: 'focus'; readonly tabs: boolean} | {readonly kind: 'adjacent'; readonly delta: -1 | 1}
  | {readonly kind: 'tab'; readonly tab: AnamnesisTabId}
  | {readonly kind: 'tabStep'; readonly delta: -1 | 1}
  | {readonly kind: 'move'; readonly delta: number}
  | {readonly kind: 'select'; readonly index: number}
  | {readonly kind: 'scroll'; readonly delta: number}
  | {readonly kind: 'edge'; readonly end: boolean}
  | {readonly kind: 'open'; readonly index: number}
  | {readonly kind: 'jump'; readonly target: OverviewTarget}
  | {readonly kind: 'clearFilter'}
  | {readonly kind: 'revision'}
  | {readonly kind: 'edit'}
  | {readonly kind: 'delete'}
  | {readonly kind: 'confirm'; readonly yes: boolean}
  | {readonly kind: 'promote'}
  | {readonly kind: 'back'};

export type AnamnesisEffect =
  | {readonly kind: 'revision'; readonly target: AnamnesisTarget}
  | {readonly kind: 'close'}
  | {readonly kind: 'markRead'; readonly itemKind: 'memory' | 'skill'; readonly id: string}
  | {readonly kind: 'edit'; readonly itemKind: 'memory' | 'skill'; readonly id: string}
  | {readonly kind: 'remove'; readonly itemKind: 'memory' | 'skill'; readonly id: string}
  | {readonly kind: 'promote'; readonly itemKind: 'memory' | 'skill'; readonly id: string}
  | {readonly kind: 'control'; readonly id: AnamnesisControlId};

export interface AnamnesisHit {readonly region: Region; readonly command: AnamnesisCommand}
export interface AnamnesisLayout {
  readonly tabs: readonly Seg[];
  readonly tabRule: readonly Seg[];
  readonly tabLights?: readonly RuleLight[] | undefined;
  readonly rows: readonly (readonly Seg[])[];
  readonly hits: readonly AnamnesisHit[];
  readonly footer: {readonly text: string; readonly actions: readonly {readonly label: string; readonly command: AnamnesisCommand}[]};
  readonly state: AnamnesisViewState;
  readonly bodyRows: number;
  readonly detailMaxScroll: number;
  readonly overviewTargets: readonly OverviewTarget[];
  readonly overviewMaxScroll: number;
  /** Where an arrow key leads on a page of tiles; without it the page is a list. */
  readonly step?: ((direction: GridDirection) => number) | undefined;
}

export function initialAnamnesisState(data: AnamnesisData): AnamnesisViewState {
  const tab: AnamnesisTabId = data.initialTab ?? 'overview';
  const controlIndex = data.initialControl ? Math.max(0, data.controls.findIndex(item => item.id === data.initialControl)) : 0;
  let memoryIndex = 0, skillIndex = 0;
  let memoryFilter: AnamnesisMemoryFilter = 'all';
  let skillFilter: AnamnesisSkillFilter = 'all';
  let open: AnamnesisOpenItem | undefined;
  let status = data.initialNotice;
  if (data.initialFilterItems?.length) {
    if (tab === 'memory') memoryFilter = {kind: 'harvest', items: [...data.initialFilterItems]};
    else if (tab === 'skills') skillFilter = {kind: 'harvest', items: [...data.initialFilterItems]};
  }
  if (data.initialOpen) {
    if (tab === 'memory') {
      const at = visibleMemories(data, memoryFilter).findIndex(item => item.id === data.initialOpen || item.name === data.initialOpen);
      if (at >= 0) {memoryIndex = at; open = {kind: 'memory', id: visibleMemories(data, memoryFilter)[at]!.id, scroll: 0};}
      else if (!status) status = data.initialOpen + ' no longer exists.';
    } else if (tab === 'skills') {
      const target = data.initialOpen.toLowerCase();
      const at = visibleSkills(data, skillFilter).findIndex(item => item.id === target || item.name === target);
      if (at >= 0) {skillIndex = at; open = {kind: 'skill', id: visibleSkills(data, skillFilter)[at]!.id, scroll: 0};}
      else if (!status) status = data.initialOpen + ' no longer exists.';
    }
  }
  return {
    tab,
    selected: {overview: 0, memory: memoryIndex, skills: skillIndex, controls: controlIndex},
    scroll: {overview: 0, memory: 0, skills: 0, controls: 0},
    memoryFilter,
    skillFilter,
    ...(open ? {open} : {}),
    ...(status ? {status} : {}),
  };
}

function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).find(line => line.trim())?.replace(/^#+\s*/, '').trim() ?? '';
}

export function memoryCardMeta(item: AnamnesisMemoryItem): string {
  return [item.actor, item.scope, item.type, item.learnedAt].filter(Boolean).join(' · ');
}

export function skillCardMeta(item: AnamnesisSkillItem): string {
  const actorPart = item.category ? item.actor + '/' + item.category : item.actor;
  const usesText = item.uses === 1 ? '1 use' : item.uses + ' uses';
  return [actorPart, item.scope, item.learnedAt, usesText].filter(Boolean).join(' · ');
}

export function visibleMemories(data: AnamnesisData, filter: AnamnesisMemoryFilter): readonly AnamnesisMemoryItem[] {
  const memories = ownBody() ? orderMemories(data.memories) : data.memories;
  if (filter === 'unread') return memories.filter(item => item.unread);
  if (typeof filter === 'object') {
    const allowed = new Set(filter.items);
    return memories.filter(item => allowed.has(item.id) || allowed.has(item.name));
  }
  return memories;
}

export function visibleSkills(data: AnamnesisData, filter: AnamnesisSkillFilter): readonly AnamnesisSkillItem[] {
  const skills = ownBody() ? orderSkills(data.skills) : data.skills;
  if (filter === 'unread') return skills.filter(item => item.unread);
  if (filter === 'unused') return skills.filter(item => item.uses === 0);
  if (typeof filter === 'object') {
    const allowed = new Set(filter.items.map(item => item.toLowerCase()));
    return skills.filter(item => allowed.has(item.id) || allowed.has(item.name.toLowerCase()));
  }
  return skills;
}

function tabLabel(id: AnamnesisTabId, data: AnamnesisData): string {
  if (id === 'overview') return 'Overview';
  if (id === 'controls') return 'Controls';
  const list: readonly (AnamnesisMemoryItem | AnamnesisSkillItem)[] = id === 'memory' ? data.memories : data.skills;
  const unread = list.filter(item => item.unread).length;
  const base = id === 'memory' ? 'Memory' : 'Skills';
  if (!list.length) return base;
  if (ownBody()) {const fresh = list.filter(isNew).length; return `${base} ${list.length}${fresh ? ` · ${fresh} new` : ''}`;}
  return unread ? `${base} (${list.length} · ${unread} new)` : `${base} (${list.length})`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M tok';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k tok';
  return n + ' tok';
}

function formatUsd(bucket: AnamnesisOverviewCostBucket): string {
  if (bucket.usd === undefined) return bucket.requests ? 'unpriced' : '$0.0000';
  return (bucket.partial ? '~' : '') + '$' + bucket.usd.toFixed(4);
}

function formatCostValue(bucket: AnamnesisOverviewCostBucket, extra?: string): string {
  const base = formatTokens(bucket.tokens) + ' · ' + formatUsd(bucket);
  return extra ? base + ' (' + extra + ')' : base;
}

function formatRunTime(at: number | undefined): string {
  if (at === undefined) return 'none yet';
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Builds a fallback Overview directly from `data.memories` and `data.skills` when `data.overview` is omitted (e.g. minimal fixtures). */
function fallbackOverview(data: AnamnesisData): AnamnesisOverview {
  const memProject = data.memories.filter(m => m.scope === 'project').length;
  const skillProject = data.skills.filter(s => s.scope === 'project').length;
  const topUsed = [...data.skills].filter(s => s.uses > 0).sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name)).slice(0, 5)
    .map(s => ({name: s.name, scope: s.scope, actor: s.actor, uses: s.uses, sessions: 0}));
  const zero: AnamnesisOverviewCostBucket = {requests: 0, tokens: 0};
  return {
    library: {
      memoriesTotal: data.memories.length, memoriesProject: memProject, memoriesUser: data.memories.length - memProject,
      memoriesUnread: data.memories.filter(m => m.unread).length,
      skillsTotal: data.skills.length, skillsProject: skillProject, skillsUser: data.skills.length - skillProject,
      skillsUnread: data.skills.filter(s => s.unread).length,
      archivedTotal: 0, archivedProject: 0, archivedUser: 0,
    },
    activity: {
      harvestsSession: 0, harvestsProject: 0, transcriptSession: 0, transcriptProject: 0,
      memoriesWritten: 0, skillsCreated: 0, skillsPatched: 0, skillsPromoted: 0, skillsRefused: 0,
      recaps: 0, dreams: 0, compactionsApplied: 0, compactionsStaged: 0, compactionsKept: 0, compactionsRestored: 0,
    },
    use: {topUsed, neverUsed: data.skills.filter(s => s.uses === 0).length},
    cost: {sessionHarvest: zero, sessionAnamnesis: zero, sessionTotal: zero, projectTotal: zero},
  };
}

interface OverviewEntry {
  readonly label: string;
  readonly value: string;
  readonly tone?: GroupCardRow['tone'];
  readonly target?: OverviewTarget;
}

interface OverviewCardSpec {
  readonly title: string;
  readonly entries: readonly OverviewEntry[];
}

function buildOverviewCards(overview: AnamnesisOverview): OverviewCardSpec[] {
  const {library, activity, use, cost} = overview;
  const scopeSplit = (p: number, u: number) => p + u ? ` (${p} project · ${u} user)` : '';
  const plural = (n: number, one: string, more: string) => n + ' ' + (n === 1 ? one : more);

  const libraryEntries: OverviewEntry[] = [
    {label: 'Memories', value: library.memoriesTotal + scopeSplit(library.memoriesProject, library.memoriesUser), target: {kind: 'memory', filter: 'all'}},
    {label: 'Unread memories', value: String(library.memoriesUnread), tone: library.memoriesUnread ? 'accent' : 'muted', ...(library.memoriesUnread ? {target: {kind: 'memory', filter: 'unread'}} : {})},
    {label: 'Learned skills', value: library.skillsTotal + scopeSplit(library.skillsProject, library.skillsUser), target: {kind: 'skills', filter: 'all'}},
    {label: 'Unread skills', value: String(library.skillsUnread), tone: library.skillsUnread ? 'accent' : 'muted', ...(library.skillsUnread ? {target: {kind: 'skills', filter: 'unread'}} : {})},
    {label: 'Archived learned', value: library.archivedTotal + scopeSplit(library.archivedProject, library.archivedUser), tone: library.archivedTotal ? 'normal' : 'muted'},
  ];

  const skillParts = [
    activity.skillsCreated + ' created',
    activity.skillsPatched + ' patched',
    activity.skillsPromoted + ' promoted',
    ...(activity.skillsRefused ? [activity.skillsRefused + ' refused'] : []),
  ];
  const compactionParts = [
    ...(activity.compactionsApplied ? [activity.compactionsApplied + ' applied'] : []),
    ...(activity.compactionsStaged ? [activity.compactionsStaged + ' staged'] : []),
    ...(activity.compactionsKept ? [activity.compactionsKept + ' kept'] : []),
    ...(activity.compactionsRestored ? [activity.compactionsRestored + ' restored'] : []),
  ];
  const recapDreamParts = [
    plural(activity.recaps, 'recap', 'recaps'),
    plural(activity.dreams, 'dream', 'dreams'),
    ...(activity.transcriptProject ? [activity.transcriptProject + ' manual'] : []),
  ];

  const activityEntries: OverviewEntry[] = [
    {label: 'Harvests', value: `${activity.harvestsSession} session · ${activity.harvestsProject} project`},
    {label: 'Last run', value: formatRunTime(activity.lastRunAt), tone: activity.lastRunAt !== undefined ? 'normal' : 'muted'},
    {label: 'Memories written', value: String(activity.memoriesWritten), tone: activity.memoriesWritten ? 'normal' : 'muted'},
    {label: 'Skills changed', value: skillParts.join(' · '), tone: activity.skillsCreated + activity.skillsPatched + activity.skillsPromoted + activity.skillsRefused ? 'normal' : 'muted'},
    {label: 'Recaps & dreams', value: recapDreamParts.join(' · '), tone: activity.recaps + activity.dreams + activity.transcriptProject ? 'normal' : 'muted'},
    {label: 'Compactions', value: compactionParts.length ? compactionParts.join(' · ') : '0', tone: compactionParts.length ? 'normal' : 'muted'},
  ];

  const useEntries: OverviewEntry[] = [
    ...(use.topUsed.length
      ? use.topUsed.map(item => ({
        label: item.name,
        value: `${plural(item.uses, 'use', 'uses')} · ${plural(item.sessions, 'session', 'sessions')}`,
        target: {kind: 'skill-item' as const, id: item.name},
      }))
      : [{label: 'Most-used skills', value: 'none yet', tone: 'muted' as const}]),
    {
      label: 'Never used',
      value: plural(use.neverUsed, 'skill', 'skills'),
      tone: use.neverUsed ? 'warning' : 'muted',
      ...(use.neverUsed ? {target: {kind: 'skills', filter: 'unused'}} : {}),
    },
  ];

  const shareText = cost.sessionSharePct !== undefined ? cost.sessionSharePct.toFixed(1) + '% of session' : undefined;
  const costEntries: OverviewEntry[] = [
    {label: 'Harvest (session)', value: formatCostValue(cost.sessionHarvest), tone: cost.sessionHarvest.requests ? 'normal' : 'muted'},
    {label: 'Recap / dream (session)', value: formatCostValue(cost.sessionAnamnesis), tone: cost.sessionAnamnesis.requests ? 'normal' : 'muted'},
    {label: 'Session total', value: formatCostValue(cost.sessionTotal, shareText), tone: cost.sessionTotal.requests ? 'normal' : 'muted'},
    {label: 'Project total', value: formatCostValue(cost.projectTotal), tone: cost.projectTotal.requests ? 'normal' : 'muted'},
  ];

  return [
    {title: 'Library', entries: libraryEntries},
    {title: 'Activity', entries: activityEntries},
    {title: 'Use', entries: useEntries},
    {title: 'Cost', entries: costEntries},
  ];
}

function projectTarget(data: AnamnesisData, open: AnamnesisOpenItem): AnamnesisTarget | undefined {
  const items = open.kind === 'memory' ? data.memories : data.skills;
  const item = items.find(entry => entry.id === open.id);
  if (item?.scope === 'project') return {kind: open.kind, scope: item.scope, name: item.name, filePath: item.filePath};
  return undefined;
}

function detailRows(data: AnamnesisData, open: AnamnesisOpenItem, columns: number, accent: string): {readonly title: string; readonly rows: Seg[][]} | undefined {
  const field = (label: string, value: string, tone: 'normal' | 'muted' = 'normal'): Seg[][] => {
    const head = label + ':', headWidth = stringWidth(head) + 1;
    const style = tone === 'muted' ? {color: palette.muted} : {color: palette.fg, bold: true};
    if (headWidth > Math.floor(columns / 2)) {
      return [[{text: head, color: palette.panelLabel}], ...wrapCells(value, columns - 2).map(line => [{text: '  ' + line, ...style}])];
    }
    return wrapCells(value, columns - headWidth).map((line, i) => i === 0
      ? [{text: head, color: palette.panelLabel}, {text: ' ' + line, ...style}]
      : [{text: ' '.repeat(headWidth) + line, ...style}]);
  };
  const bodyLines = (text: string): Seg[][] => text.split(/\r?\n/).flatMap(line =>
    line.trim() ? wrapCells(line, columns).map(part => [{text: part, color: palette.fg}]) : [[{text: ' ', color: palette.fg}]]);

  if (open.kind === 'memory') {
    const item = data.memories.find(entry => entry.id === open.id);
    if (!item) return undefined;
    const rows: Seg[][] = [
      ...field('Description', item.description),
      ...field('Scope', item.scope + ' · ' + item.type),
      ...(item.actor ? field('Actor', item.actor) : []),
      ...(item.learnedAt ? field('Learned', item.learnedAt, 'muted') : []),
      ...field('File', item.filePath, 'muted'),
      [{text: ' ', color: palette.fg}],
      [{text: 'Content', color: accent, bold: true}],
      ...bodyLines(item.content),
    ];
    return {title: 'Memory · ' + item.id, rows};
  }
  const item = data.skills.find(entry => entry.id === open.id);
  if (!item) return undefined;
  const usesText = item.uses === 1 ? '1 use' : item.uses + ' uses';
  const learnedMeta = [item.learnedAt, item.learnedBy ? 'by ' + item.learnedBy : undefined].filter(Boolean).join(' · ');
  const rows: Seg[][] = [
    ...field('Description', item.description),
    ...field('Actor', item.category ? item.actor + '/' + item.category : item.actor),
    ...field('Scope', item.scope),
    ...(learnedMeta ? field('Learned', learnedMeta, 'muted') : []),
    ...field('Usage', usesText, 'muted'),
    ...field('File', item.filePath, 'muted'),
    [{text: ' ', color: palette.fg}],
    [{text: 'Content', color: accent, bold: true}],
    ...bodyLines(item.body),
  ];
  return {title: 'Skills · ' + item.name, rows};
}

export function anamnesisLayout(input: {
  data: AnamnesisData; state: AnamnesisViewState; width: number; height: number; y: number;
  pointer: Pointer | null; hoverColor: string; error?: string; notice?: string;
  /** The pointer has not moved since the last key or wheel step, so the choice speaks and not the row that happens to lie under it. */ resting?: boolean;
}): AnamnesisLayout {
  const {data, width, height, y, pointer, hoverColor, error = '', notice = ''} = input;
  const padding = panePadding(width), columns = Math.max(1, width - 2 * padding), frame = panelRows(height);
  const bodyY = y + frame.bodyY;
  const padSeg = (): Seg => ({text: ' '.repeat(padding), color: palette.fg});

  const tab = input.state.tab;
  const memoryFilter = input.state.memoryFilter;
  const skillFilter = input.state.skillFilter;
  const shownMemories = visibleMemories(data, memoryFilter);
  const shownSkills = visibleSkills(data, skillFilter);

  const overview = data.overview ?? fallbackOverview(data);
  const own = ownBody();
  const overviewCards = own ? [] : buildOverviewCards(overview);
  // The body below replaces the empty frame; here it only tells what can be chosen.
  const ownOverview = (selectedTarget: number, area = {height: Math.max(1, frame.bodyHeight - 2), scroll: 0, pointer: null as Pointer | null}) =>
    recollectionOverview({overview, memories: visibleMemories(data, 'all'), skills: visibleSkills(data, 'all'), empty: EMPTY_MEMORY_TEXT}, {...area, columns, selected: selectedTarget, windowColor: hoverColor});
  const overviewTargets: readonly OverviewTarget[] = own ? ownOverview(-1).targets : overviewCards.flatMap(card => card.entries.flatMap(entry => entry.target ? [entry.target] : []));

  const countFor = (t: AnamnesisTabId): number =>
    t === 'overview' ? overviewTargets.length
      : t === 'memory' ? shownMemories.length
        : t === 'skills' ? shownSkills.length
          : data.controls.length;

  const clampSel = (t: AnamnesisTabId) => {
    const n = countFor(t);
    return n ? Math.max(0, Math.min(n - 1, input.state.selected[t] ?? 0)) : 0;
  };
  const selected: Record<AnamnesisTabId, number> = {
    overview: clampSel('overview'), memory: clampSel('memory'), skills: clampSel('skills'), controls: clampSel('controls'),
  };
  const tabsFocused = input.state.tabsFocused === true;
  let open = input.state.open;
  if (open) {
    if (open.kind === 'memory') {
      if (!data.memories.some(item => item.id === open!.id)) {
        const slash = open.id.indexOf('/');
        const flipped = slash > 0 ? (open.id.slice(0, slash) === 'project' ? 'user/' : 'project/') + open.id.slice(slash + 1) : '';
        if (flipped && data.memories.some(item => item.id === flipped)) open = {...open, id: flipped};
        else open = undefined;
      }
    } else if (!data.skills.some(item => item.id === open!.id)) {
      open = undefined;
    }
  }
  let confirm = input.state.confirm;
  if (confirm) {
    const exists = confirm.kind === 'memory'
      ? data.memories.some(item => item.id === confirm!.id)
      : data.skills.some(item => item.id === confirm!.id);
    if (!exists) confirm = undefined;
  }

  const hits: AnamnesisHit[] = [];

  // Row 0 of body: tab strip (or detail breadcrumb when an item is open).
  const tabRowY = bodyY;
  const tabsSegs: Seg[] = [padSeg()];
  let tabRuleSegs: Seg[];
  let tabLights: readonly RuleLight[] | undefined;
  if (open) {
    const backLabel = '← Back';
    const backRegion: Region = {y: tabRowY, x0: padding, x1: padding + stringWidth(backLabel)};
    const backHover = inRegion(pointer, backRegion);
    hits.push({region: backRegion, command: {kind: 'back'}});
    tabsSegs.push({text: backLabel, color: backHover ? hoverColor : palette.muted, ...(backHover ? {bold: true} : {})});
    const detail = detailRows(data, open, columns, hoverColor);
    const crumb = ' · ' + (ownBody() ? open.kind === 'memory' ? 'Memory' : 'Skills' : detail?.title ?? open.id);
    tabsSegs.push({text: clipLine(crumb, Math.max(1, columns - stringWidth(backLabel))), color: hoverColor, bold: true});
    tabRuleSegs = [padSeg(), {text: '─'.repeat(columns), color: palette.line}];
  } else {
    const strip = tabRow({tabs: ANAMNESIS_TABS.map(id => ({id, label: tabLabel(id, data)})), active: tab, focused: tabsFocused, windowColor: hoverColor, width: columns, y: tabRowY, x0: padding, pointer});
    for (const cell of strip.regions) hits.push({region: cell.region, command: cell.id === '' ? {kind: 'tabStep', delta: 1} : {kind: 'tab', tab: cell.id as AnamnesisTabId}});
    tabsSegs.push(...strip.segments);
    tabLights = tabRowLights(strip);
    tabRuleSegs = [padSeg(), ...litRuleSegments({width: columns, color: hoverColor, baseColor: palette.line, lights: tabLights, spread: TAB_SPECULAR_SPREAD})];
  }

  const contentTop = bodyY + 2;
  const contentHeight = Math.max(1, frame.bodyHeight - 2);
  const rows: Seg[][] = [];

  let reserved = 0;
  if (confirm) {
    const confirmY = contentTop + 1;
    const yesText = '  [y] / Enter Confirm';
    const sepText = ' · ';
    const noText = 'any other key Cancel';
    const yesRegion: Region = {y: confirmY, x0: padding, x1: padding + stringWidth(yesText)};
    const noX = padding + stringWidth(yesText + sepText);
    const noRegion: Region = {y: confirmY, x0: noX, x1: noX + stringWidth(noText)};
    const yesHover = inRegion(pointer, yesRegion), noHover = inRegion(pointer, noRegion);
    hits.push({region: yesRegion, command: {kind: 'confirm', yes: true}});
    hits.push({region: noRegion, command: {kind: 'confirm', yes: false}});
    rows.push([padSeg(), {text: clipLine('▲ ' + confirm.prompt, columns), color: palette.warning, bold: true}]);
    rows.push([padSeg(),
      {text: yesText, color: yesHover ? hoverColor : palette.muted, ...(yesHover ? {bold: true} : {})},
      {text: sepText, color: palette.muted},
      {text: noText, color: noHover ? hoverColor : palette.muted, ...(noHover ? {bold: true} : {})},
    ]);
    rows.push([{text: ' ', color: palette.fg}]);
    reserved = 3;
  }

  // Filter banner when Memory or Skills tab is filtered (from Overview or a multi-item harvest link).
  const activeFilterLabel = !open && !confirm
    ? (tab === 'memory' && memoryFilter !== 'all'
      ? (typeof memoryFilter === 'object' ? 'this harvest' : 'unread') + ' (' + shownMemories.length + ')'
      : tab === 'skills' && skillFilter !== 'all'
        ? (typeof skillFilter === 'object' ? 'this harvest' : skillFilter === 'unused' ? 'never used' : 'unread') + ' (' + shownSkills.length + ')'
        : undefined)
    : undefined;
  if (activeFilterLabel) {
    const filterY = contentTop + reserved;
    const prefix = 'Filter: ' + activeFilterLabel + ' · ';
    const clearLabel = 'Clear filter';
    const clearX = padding + stringWidth(prefix);
    const clearRegion: Region = {y: filterY, x0: clearX, x1: clearX + stringWidth(clearLabel)};
    const clearHover = inRegion(pointer, clearRegion);
    hits.push({region: clearRegion, command: {kind: 'clearFilter'}});
    rows.push([
      padSeg(),
      {text: prefix, color: palette.muted},
      {text: clearLabel, color: hoverColor, bold: true},
    ]);
    reserved += 1;
    if (ownBody()) {rows.push([]); reserved += 1;}
  }

  const listTop = contentTop + reserved;
  const listHeight = Math.max(1, contentHeight - reserved);
  const nextScroll: Record<AnamnesisTabId, number> = {...input.state.scroll};
  let detailMaxScroll = 0;
  let overviewMaxScroll = 0;
  let step: AnamnesisLayout['step'];
  let bodyRows = listHeight;

  const items = tab === 'memory' ? shownMemories.length : tab === 'skills' ? shownSkills.length : 1;
  if (own && (open || items)) {
    const near = pointer && !confirm ? {x: pointer.x - padding, y: pointer.y - listTop} : null;
    // A line of air above the key hints.
    const area = {columns, height: listHeight > 8 ? listHeight - 1 : listHeight, pointer: near, windowColor: hoverColor, selected: tabsFocused ? -1 : selected[tab], scroll: open ? open.scroll : input.state.scroll[tab] ?? 0};
    const memory = open?.kind === 'memory' ? data.memories.find(item => item.id === open!.id) : undefined, skill = open?.kind === 'skill' ? data.skills.find(item => item.id === open!.id) : undefined;
    const body: RecollectionBody = memory ? recollectionNote({kind: 'memory', item: memory}, area) : skill ? recollectionNote({kind: 'skill', item: skill}, area)
      : tab === 'overview' ? ownOverview(area.selected, area) : tab === 'memory' ? recollectionMemories(shownMemories, input.resting ? {...area, pointer: null} : area)
        : tab === 'skills' ? recollectionSkills(shownSkills, area) : recollectionControls(data.controls, area);
    for (const line of body.rows) rows.push([padSeg(), ...line]);
    if (!confirm) for (const hit of body.hits) hits.push({region: {y: listTop + hit.y, x0: padding + hit.x0, x1: padding + hit.x1}, command: hit.command});
    if (open) {open = {...open, scroll: body.scroll}; detailMaxScroll = body.maxScroll ?? 0; bodyRows = body.page ?? listHeight;}
    else {nextScroll[tab] = body.scroll; step = body.step; if (tab === 'overview') overviewMaxScroll = body.maxScroll ?? 0;}
  } else if (open) {
    const detail = detailRows(data, open, columns, hoverColor)!;
    detailMaxScroll = Math.max(0, detail.rows.length - listHeight);
    const clamped = Math.max(0, Math.min(detailMaxScroll, open.scroll));
    open = {...open, scroll: clamped};
    for (const line of detail.rows.slice(clamped, clamped + listHeight)) {
      rows.push([padSeg(), ...line]);
    }
  } else if (tab === 'overview') {
    // Build all 4 unboxed sections vertically (title row, entries, blank row) and track which virtual row holds each interactive target.
    interface VirtualOverviewRow {readonly segs: Seg[]; readonly target?: OverviewTarget; readonly targetIndex?: number}
    const virtualRows: VirtualOverviewRow[] = [];
    const targetRowPositions: number[] = [];
    const selTarget = selected.overview;

    // First pass: map virtual row indices for hover detection and scroll clamping.
    let targetCursor = 0;
    const cardRowMeta: {readonly card: OverviewCardSpec; readonly startRow: number; readonly targetIndices: (number | undefined)[]}[] = [];
    let cursorRow = 0;
    for (const card of overviewCards) {
      const targetIndices: (number | undefined)[] = [];
      card.entries.forEach((entry, idx) => {
        if (entry.target) {
          targetRowPositions.push(cursorRow + 1 + idx);
          targetIndices.push(targetCursor++);
        } else {
          targetIndices.push(undefined);
        }
      });
      cardRowMeta.push({card, startRow: cursorRow, targetIndices});
      cursorRow += card.entries.length + 2;
    }

    overviewMaxScroll = Math.max(0, cursorRow - listHeight);
    let scroll = Math.max(0, Math.min(overviewMaxScroll, input.state.scroll.overview ?? 0));
    const selRow = targetRowPositions[selTarget];
    if (selRow !== undefined) {
      if (selRow - 1 < scroll) scroll = Math.max(0, selRow - 1);
      if (selRow + 1 >= scroll + listHeight) scroll = Math.max(0, selRow + 2 - listHeight);
    }
    scroll = Math.max(0, Math.min(overviewMaxScroll, scroll));
    nextScroll.overview = scroll;

    const hoveredVirtualRow = pointer && pointer.x >= padding && pointer.x < padding + columns && pointer.y >= listTop && pointer.y < listTop + listHeight
      ? scroll + (pointer.y - listTop) : -1;

    for (const {card, startRow, targetIndices} of cardRowMeta) {
      const groupRows: GroupCardRow[] = card.entries.map((entry, idx) => {
        const tIdx = targetIndices[idx];
        const vRow = startRow + 1 + idx;
        return {
          label: entry.label,
          value: entry.value,
          ...(entry.tone ? {tone: entry.tone} : {}),
          interactive: Boolean(entry.target),
          selected: !tabsFocused && tIdx !== undefined && tIdx === selTarget,
          hovered: Boolean(entry.target) && vRow === hoveredVirtualRow,
        };
      });
      const drawn = groupSection({width: columns, title: card.title, rows: groupRows, hoverColor});
      drawn.forEach((segs, rowOffset) => {
        const entryIdx = rowOffset - 1;
        const entry = entryIdx >= 0 && entryIdx < card.entries.length ? card.entries[entryIdx] : undefined;
        const tIdx = entryIdx >= 0 && entryIdx < targetIndices.length ? targetIndices[entryIdx] : undefined;
        virtualRows.push({segs, ...(entry?.target ? {target: entry.target} : {}), ...(tIdx !== undefined ? {targetIndex: tIdx} : {})});
      });
    }

    virtualRows.slice(scroll, scroll + listHeight).forEach((entry, offset) => {
      const rowY = listTop + offset;
      rows.push([padSeg(), ...entry.segs]);
      if (entry.target) {
        hits.push({region: {y: rowY, x0: padding, x1: padding + columns}, command: {kind: 'jump', target: entry.target}});
      }
    });
  } else if (tab === 'memory' || tab === 'skills') {
    const cards = tab === 'memory'
      ? shownMemories.map(item => ({
        title: item.id,
        description: item.description || firstNonEmptyLine(item.content),
        meta: memoryCardMeta(item),
        unread: item.unread,
      }))
      : shownSkills.map(item => ({
        title: item.name,
        description: item.description || firstNonEmptyLine(item.body),
        meta: skillCardMeta(item),
        unread: item.unread,
      }));

    if (!cards.length) {
      const empty = activeFilterLabel
        ? 'No matching items in this filter. Press Esc or click Clear filter to show all.'
        : tab === 'memory' ? EMPTY_MEMORY_TEXT : EMPTY_SKILLS_TEXT;
      for (const line of wrapCells(empty, columns).slice(0, listHeight)) {
        rows.push([padSeg(), {text: line, color: palette.muted, ...(own ? {} : {italic: true})}]);
      }
      nextScroll[tab] = 0;
    } else {
      const totalRows = cards.length * CARD_HEIGHT;
      const maxScroll = Math.max(0, totalRows - listHeight);
      const selIndex = selected[tab];
      const selTop = selIndex * CARD_HEIGHT, selBottom = selTop + CARD_HEIGHT;
      let scroll = Math.max(0, Math.min(maxScroll, input.state.scroll[tab] ?? 0));
      if (selTop < scroll) scroll = selTop;
      if (selBottom > scroll + listHeight) scroll = Math.max(0, selBottom - listHeight);
      scroll = Math.max(0, Math.min(maxScroll, scroll));
      nextScroll[tab] = scroll;

      let hoveredIndex = -1;
      if (!confirm && pointer && pointer.x >= padding && pointer.x < padding + columns && pointer.y >= listTop && pointer.y < listTop + listHeight) {
        const virtualRow = scroll + (pointer.y - listTop);
        const idx = Math.floor(virtualRow / CARD_HEIGHT);
        if (idx >= 0 && idx < cards.length) hoveredIndex = idx;
      }

      const startCard = Math.floor(scroll / CARD_HEIGHT);
      const endCard = Math.min(cards.length, Math.ceil((scroll + listHeight) / CARD_HEIGHT));
      const renderedRows: {readonly segs: Seg[]; readonly cardIndex: number}[] = [];
      for (let i = startCard; i < endCard; i++) {
        const card = roundedCard({
          width: columns,
          title: cards[i]!.title,
          description: cards[i]!.description,
          meta: cards[i]!.meta,
          unread: cards[i]!.unread,
          selected: !tabsFocused && i === selIndex,
          hovered: i === hoveredIndex,
          unreadColor: palette.anamnesis,
          hoverColor,
        });
        for (const rowSegs of card) renderedRows.push({segs: rowSegs, cardIndex: i});
      }
      const skip = scroll - startCard * CARD_HEIGHT;
      renderedRows.slice(skip, skip + listHeight).forEach((entry, offset) => {
        const rowY = listTop + offset;
        rows.push([padSeg(), ...entry.segs]);
        if (!confirm) hits.push({region: {y: rowY, x0: padding, x1: padding + columns}, command: {kind: 'open', index: entry.cardIndex}});
      });
    }
  } else {
    const controls = data.controls;
    const selIndex = selected.controls;
    const maxScroll = Math.max(0, controls.length - listHeight);
    let scroll = Math.max(0, Math.min(maxScroll, input.state.scroll.controls ?? 0));
    if (selIndex < scroll) scroll = selIndex;
    if (selIndex >= scroll + listHeight) scroll = selIndex - listHeight + 1;
    nextScroll.controls = scroll;
    controls.slice(scroll, scroll + listHeight).forEach((rowItem, offset) => {
      const idx = scroll + offset, rowY = listTop + offset;
      const isSelected = !tabsFocused && idx === selIndex;
      const region: Region = {y: rowY, x0: padding, x1: padding + columns};
      const isHovered = !confirm && inRegion(pointer, region);
      const labelText = rowItem.label;
      const valueMax = Math.max(0, columns - 2 - stringWidth(labelText) - 2);
      const valueText = valueMax > 0 ? clipLine(rowItem.value, valueMax) : '';
      const gap = Math.max(1, columns - 2 - stringWidth(labelText) - stringWidth(valueText));
      const look = selectionLook({selected: isSelected, hovered: isHovered && !isSelected, windowColor: hoverColor, rest: {color: palette.fg}});
      const valueColor = rowItem.warning ? palette.warning : palette.muted;
      rows.push([
        {text: ' '.repeat(padding), color: palette.fg},
        {text: look.lead, color: look.leadColor, bold: isSelected},
        {text: labelText, color: look.color, bold: look.bold},
        {text: ' '.repeat(gap), color: palette.fg},
        ...(valueText ? [{text: valueText, color: valueColor}] : []),
        {text: ' '.repeat(padding), color: palette.fg},
      ]);
      if (!confirm) hits.push({region, command: {kind: 'open', index: idx}});
    });
  }

  while (rows.length < contentHeight) rows.push([{text: ' ', color: palette.fg}]);

  // Footer hints and clickable footer actions.
  const footerActions: {label: string; command: AnamnesisCommand}[] = [];
  if (confirm) {
    footerActions.push({label: 'y Confirm', command: {kind: 'confirm', yes: true}}, {label: 'any other key Cancel', command: {kind: 'confirm', yes: false}});
  } else if (tabsFocused) {
    footerActions.push({label: 'Enter Content', command: {kind: 'focus', tabs: false}}, {label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}}, {label: 'Esc Back', command: {kind: 'back'}});
  } else if (open) {
    footerActions.push({label: 'e Edit', command: {kind: 'edit'}});
    if (projectTarget(data, open)) footerActions.push({label: 'v Revision', command: {kind: 'revision'}});
    if (open.kind === 'memory') {
      const memory = data.memories.find(item => item.id === open!.id);
      footerActions.push({label: 'x Delete', command: {kind: 'delete'}});
      if (memory) footerActions.push({label: memory.scope === 'project' ? 'p Promote' : 'p Demote', command: {kind: 'promote'}});
    } else {
      const skill = data.skills.find(item => item.id === open!.id);
      footerActions.push({label: 'x Archive', command: {kind: 'delete'}});
      if (skill) footerActions.push({label: skill.scope === 'project' ? 'p Promote' : 'p Demote', command: {kind: 'promote'}});
    }
    footerActions.push({label: 'Esc Back', command: {kind: 'back'}});
  } else if (tab === 'overview') {
    if (overviewTargets.length) footerActions.push({label: 'Enter Open', command: {kind: 'open', index: -1}});
    footerActions.push({label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}}, {label: 'Esc Close', command: {kind: 'back'}});
  } else if (tab === 'memory') {
    const memory = shownMemories[selected.memory];
    if (memory) {
      footerActions.push(
        {label: 'Enter Open', command: {kind: 'open', index: -1}},
        {label: 'e Edit', command: {kind: 'edit'}},
        {label: 'x Delete', command: {kind: 'delete'}},
        {label: memory.scope === 'project' ? 'p Promote' : 'p Demote', command: {kind: 'promote'}},
      );
    }
    if (memoryFilter !== 'all') footerActions.push({label: 'Esc Clear filter', command: {kind: 'clearFilter'}});
    else footerActions.push({label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}}, {label: 'Esc Close', command: {kind: 'back'}});
  } else if (tab === 'skills') {
    const skill = shownSkills[selected.skills];
    if (skill) {
      footerActions.push(
        {label: 'Enter Open', command: {kind: 'open', index: -1}},
        {label: 'e Edit', command: {kind: 'edit'}},
        {label: 'x Archive', command: {kind: 'delete'}},
        {label: skill.scope === 'project' ? 'p Promote' : 'p Demote', command: {kind: 'promote'}},
      );
    }
    if (skillFilter !== 'all') footerActions.push({label: 'Esc Clear filter', command: {kind: 'clearFilter'}});
    else footerActions.push({label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}}, {label: 'Esc Close', command: {kind: 'back'}});
  } else {
    footerActions.push(
      {label: 'Enter Run', command: {kind: 'open', index: -1}},
      {label: 'Tab Switch', command: {kind: 'tabStep', delta: 1}},
      {label: 'Esc Close', command: {kind: 'back'}},
    );
  }
  const footerHint = open && !confirm
    ? footerActions.slice(0, -1).map(a => a.label).join(' · ') + ' · ↑↓ Scroll · Esc Back'
    : footerActions.map(a => a.label).join(' · ');
  const status = input.state.status;
  const footerText = error || notice || status || footerHint;

  return {
    tabs: tabsSegs,
    tabRule: tabRuleSegs,
    ...(tabLights ? {tabLights} : {}),
    rows,
    hits,
    footer: {text: footerText, actions: error || notice || status ? [] : footerActions},
    state: {tab, tabsFocused, selected, scroll: nextScroll, memoryFilter, skillFilter, ...(open ? {open} : {}), ...(confirm ? {confirm} : {}), ...(status ? {status} : {})},
    bodyRows,
    detailMaxScroll,
    overviewTargets,
    overviewMaxScroll,
    ...(step ? {step} : {}),
  };
}

/** Pure state transition for keyboard, mouse and footer button commands. */
export function stepAnamnesis(
  state: AnamnesisViewState,
  command: AnamnesisCommand,
  plan: AnamnesisLayout,
  data: AnamnesisData,
): {readonly state: AnamnesisViewState; readonly effect?: AnamnesisEffect} {
  const {status: _status, ...base} = plan.state;
  const current = {...base, tabsFocused: false};
  const shownMemories = visibleMemories(data, current.memoryFilter);
  const shownSkills = visibleSkills(data, current.skillFilter);

  const activeItem = (): {readonly kind: 'memory' | 'skill'; readonly id: string; readonly label: string} | undefined => {
    if (current.open) return {...current.open, label: current.open.id};
    if (current.tab === 'memory') {
      const item = shownMemories[current.selected.memory];
      return item ? {kind: 'memory', id: item.id, label: item.id} : undefined;
    }
    if (current.tab === 'skills') {
      const item = shownSkills[current.selected.skills];
      return item ? {kind: 'skill', id: item.id, label: item.name} : undefined;
    }
    return undefined;
  };

  const applyJump = (target: OverviewTarget): {readonly state: AnamnesisViewState; readonly effect?: AnamnesisEffect} => {
    const {open: _o, confirm: _c, ...rest} = current;
    if (target.kind === 'memory') {
      return {state: {...rest, tab: 'memory', memoryFilter: target.filter, selected: {...current.selected, memory: 0}, scroll: {...current.scroll, memory: 0}}};
    }
    if (target.kind === 'skills') {
      return {state: {...rest, tab: 'skills', skillFilter: target.filter, selected: {...current.selected, skills: 0}, scroll: {...current.scroll, skills: 0}}};
    }
    if (target.kind === 'memory-item') {
      const all = visibleMemories(data, 'all'), at = all.findIndex(item => item.id === target.id), memory = all[at];
      if (!memory) return {state: {...rest, tab: 'memory', memoryFilter: 'all'}};
      return {
        state: {...rest, tab: 'memory', memoryFilter: 'all', selected: {...current.selected, memory: at}, open: {kind: 'memory', id: memory.id, scroll: 0}},
        effect: {kind: 'markRead', itemKind: 'memory', id: memory.id},
      };
    }
    const all = visibleSkills(data, 'all'), idx = Math.max(0, all.findIndex(item => item.id === target.id));
    const found = all[idx];
    if (!found) return {state: {...rest, tab: 'skills', skillFilter: 'all'}};
    return {
      state: {...rest, tab: 'skills', skillFilter: 'all', selected: {...current.selected, skills: idx}, open: {kind: 'skill', id: found.id, scroll: 0}},
      effect: {kind: 'markRead', itemKind: 'skill', id: found.id},
    };
  };

  if (current.confirm) {
    if (command.kind === 'confirm' && command.yes) {
      const {kind, id} = current.confirm;
      const {confirm: _c, open: _o, ...rest} = current;
      return {state: rest, effect: {kind: 'remove', itemKind: kind, id}};
    }
    const {confirm: _c, ...rest} = current;
    return {state: rest};
  }

  switch (command.kind) {
    case 'focus': return {state: {...current, tabsFocused: command.tabs && !current.open}};
    case 'adjacent': {
      const next = ANAMNESIS_TABS[ANAMNESIS_TABS.indexOf(current.tab) + command.delta];
      return {state: base.tabsFocused && next ? {...base, tab: next} : base};
    }
    case 'clearFilter': {
      if (current.tab === 'memory' && current.memoryFilter !== 'all') {
        return {state: {...current, memoryFilter: 'all', selected: {...current.selected, memory: 0}, scroll: {...current.scroll, memory: 0}}};
      }
      if (current.tab === 'skills' && current.skillFilter !== 'all') {
        return {state: {...current, skillFilter: 'all', selected: {...current.selected, skills: 0}, scroll: {...current.scroll, skills: 0}}};
      }
      return {state: current};
    }
    case 'back': {
      if (current.open) {
        const {open: _o, ...rest} = current;
        return {state: rest};
      }
      if (current.tab === 'memory' && current.memoryFilter !== 'all') {
        return {state: {...current, memoryFilter: 'all', selected: {...current.selected, memory: 0}, scroll: {...current.scroll, memory: 0}}};
      }
      if (current.tab === 'skills' && current.skillFilter !== 'all') {
        return {state: {...current, skillFilter: 'all', selected: {...current.selected, skills: 0}, scroll: {...current.scroll, skills: 0}}};
      }
      return {state: current, effect: {kind: 'close'}};
    }
    case 'tab': {
      const {open: _o, confirm: _c, ...rest} = current;
      return {
        state: {
          ...rest,
          tab: command.tab,
          ...(command.tab === 'memory' ? {memoryFilter: 'all' as const} : {}),
          ...(command.tab === 'skills' ? {skillFilter: 'all' as const} : {}),
        },
      };
    }
    case 'tabStep': {
      if (current.open) return {state: current};
      const idx = ANAMNESIS_TABS.indexOf(current.tab);
      const next = ANAMNESIS_TABS[(idx + ANAMNESIS_TABS.length + command.delta) % ANAMNESIS_TABS.length]!;
      return {state: {...base, tab: next}};
    }
    case 'move': {
      if (current.open) {
        const scroll = Math.max(0, Math.min(plan.detailMaxScroll, current.open.scroll + command.delta));
        return {state: {...current, open: {...current.open, scroll}}};
      }
      const total = current.tab === 'overview' ? plan.overviewTargets.length
        : current.tab === 'memory' ? shownMemories.length
          : current.tab === 'skills' ? shownSkills.length
            : data.controls.length;
      if (!total) {
        if (current.tab === 'overview') {
          const scroll = Math.max(0, Math.min(plan.overviewMaxScroll, current.scroll.overview + command.delta));
          return {state: {...current, scroll: {...current.scroll, overview: scroll}}};
        }
        return {state: current};
      }
      const next = Math.max(0, Math.min(total - 1, current.selected[current.tab] + command.delta));
      return {state: {...current, selected: {...current.selected, [current.tab]: next}}};
    }
    case 'select': return {state: {...current, selected: {...current.selected, [current.tab]: command.index}}};
    case 'scroll': {
      if (!current.open && plan.step) return {state: {...current, selected: {...current.selected, [current.tab]: plan.step(command.delta > 0 ? 'down' : 'up')}}};
      if (current.open) {
        const scroll = Math.max(0, Math.min(plan.detailMaxScroll, current.open.scroll + command.delta));
        return {state: {...current, open: {...current.open, scroll}}};
      }
      if (current.tab === 'overview') {
        const scroll = Math.max(0, Math.min(plan.overviewMaxScroll, current.scroll.overview + command.delta));
        return {state: {...current, scroll: {...current.scroll, overview: scroll}}};
      }
      const total = current.tab === 'memory' ? shownMemories.length : current.tab === 'skills' ? shownSkills.length : data.controls.length;
      if (!total) return {state: current};
      const step = command.delta > 0 ? 1 : -1;
      const next = Math.max(0, Math.min(total - 1, current.selected[current.tab] + step));
      return {state: {...current, selected: {...current.selected, [current.tab]: next}}};
    }
    case 'edge': {
      if (current.open) {
        return {state: {...current, open: {...current.open, scroll: command.end ? plan.detailMaxScroll : 0}}};
      }
      const total = current.tab === 'overview' ? plan.overviewTargets.length
        : current.tab === 'memory' ? shownMemories.length
          : current.tab === 'skills' ? shownSkills.length
            : data.controls.length;
      if (!total) return {state: current};
      return {state: {...current, selected: {...current.selected, [current.tab]: command.end ? total - 1 : 0}}};
    }
    case 'jump':
      return applyJump(command.target);
    case 'open': {
      if (current.open) return {state: current};
      const idx = command.index >= 0 ? command.index : current.selected[current.tab];
      if (current.tab === 'overview') {
        const target = plan.overviewTargets[idx];
        return target ? applyJump(target) : {state: current};
      }
      if (current.tab === 'controls') {
        const rowItem = data.controls[idx];
        if (!rowItem) return {state: current};
        return {state: {...current, selected: {...current.selected, controls: idx}}, effect: {kind: 'control', id: rowItem.id}};
      }
      if (current.tab === 'memory') {
        const item = shownMemories[idx];
        if (!item) return {state: current};
        return {
          state: {...current, selected: {...current.selected, memory: idx}, open: {kind: 'memory', id: item.id, scroll: 0}},
          effect: {kind: 'markRead', itemKind: 'memory', id: item.id},
        };
      }
      const item = shownSkills[idx];
      if (!item) return {state: current};
      return {
        state: {...current, selected: {...current.selected, skills: idx}, open: {kind: 'skill', id: item.id, scroll: 0}},
        effect: {kind: 'markRead', itemKind: 'skill', id: item.id},
      };
    }
    case 'revision': {
      const target = current.open && projectTarget(data, current.open);
      return target ? {state: current, effect: {kind: 'revision', target}} : {state: current};
    }
    case 'edit': {
      const target = activeItem();
      if (!target) return {state: current};
      return {state: current, effect: {kind: 'edit', itemKind: target.kind, id: target.id}};
    }
    case 'delete': {
      const target = activeItem();
      if (!target) return {state: current};
      const prompt = target.kind === 'memory'
        ? 'Delete ' + target.label + '? This removes the file.'
        : 'Archive skill ' + target.label + '? You can restore it later from /skills.';
      return {state: {...current, confirm: {kind: target.kind, id: target.id, prompt}}};
    }
    case 'confirm':
      return {state: current};
    case 'promote': {
      const target = activeItem();
      if (!target) return {state: current};
      return {state: current, effect: {kind: 'promote', itemKind: target.kind, id: target.id}};
    }
  }
}
