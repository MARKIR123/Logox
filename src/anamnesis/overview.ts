/**
 * Derives project-level Anamnesis overview figures from data the runtime already stores (memory records, learned skills, skill archive,
 * `skill-usage.json`, `anamnesis-read.json`, `<stateDir>/usage/*.json`, `<stateDir>/sessions/<id>/notices.json`, and current-session
 * store activities). No new bookkeeping files are introduced.
 */
import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Config} from '../config/config.js';
import {usageRecordSchema, type UsageRecord} from '../context/budget.js';
import {costOf} from '../context/cost.js';
import type {Activity} from '../runtime/contracts.js';
import {readNoticeSchema, type ReadNotice} from '../runtime/notices.js';
import type {AnamnesisOverview, AnamnesisOverviewCostBucket} from '../runtime/anamnesis-view.js';
import type {MemoryRecord} from './memory.js';
import {memoryReadKey, skillReadKey} from './read-state.js';
import type {LearnedSkillRecord} from './skills.js';

export interface OverviewUsageData {
  readonly project: Readonly<Record<string, {readonly count: number}>>;
  readonly user: Readonly<Record<string, {readonly count: number}>>;
  readonly sessions: {
    readonly project: Readonly<Record<string, readonly string[]>>;
    readonly user: Readonly<Record<string, readonly string[]>>;
  };
}

export interface ComputeOverviewInput {
  readonly memories: readonly MemoryRecord[];
  readonly skills: readonly LearnedSkillRecord[];
  readonly archivedLearned: {readonly project: number; readonly user: number};
  readonly readKeys: ReadonlySet<string>;
  readonly skillUsage: OverviewUsageData;
  readonly sessionUsage: readonly UsageRecord[];
  /** All project usage records across sessions (may overlap with `sessionUsage`; deduplicated by `record.id`). */
  readonly projectUsage: readonly UsageRecord[];
  /** Harvest and other read notices across sessions of this project (current session live notices included once). */
  readonly notices: readonly ReadNotice[];
  /** Current session `anamnesis` activities from the runtime store. */
  readonly activities: readonly Activity[];
  readonly config: Pick<Config, 'models'> & Partial<Pick<Config, 'catalogs'>>;
}

function summarizeCost(records: readonly UsageRecord[], config: ComputeOverviewInput['config']): AnamnesisOverviewCostBucket {
  let tokens = 0;
  for (const record of records) tokens += record.input + record.output;
  const cost = costOf(records, config);
  return {
    requests: records.length,
    tokens,
    ...(cost ? {usd: cost.amount, partial: cost.partial} : {}),
  };
}

/** Counts harvest outcomes encoded in existing `harvest:` notices and current-session Anamnesis activity cards. */
function computeActivity(
  sessionUsage: readonly UsageRecord[],
  projectUsage: readonly UsageRecord[],
  notices: readonly ReadNotice[],
  activities: readonly Activity[],
) {
  const sessionHarvests = sessionUsage.filter(r => r.category === 'harvest').length;
  const projectHarvests = projectUsage.filter(r => r.category === 'harvest').length;
  const sessionManual = sessionUsage.filter(r => r.category === 'anamnesis').length;
  const projectManual = projectUsage.filter(r => r.category === 'anamnesis').length;

  let lastRunAt: number | undefined;
  const bumpTime = (at: number | undefined) => {if (at !== undefined && Number.isFinite(at) && (lastRunAt === undefined || at > lastRunAt)) lastRunAt = at;};

  let memoriesWritten = 0, skillsCreated = 0, skillsPatched = 0, skillsPromoted = 0, skillsRefused = 0;
  let recaps = 0, dreams = 0;
  let compactionsApplied = 0, compactionsKept = 0, compactionsRestored = 0, compactionsStaged = 0;

  // 1. Parse persisted `harvest:` notices across all sessions of this project.
  const seenNotices = new Set<string>();
  const harvestNoticeSessions = new Set<string>();
  for (const notice of notices) {
    if (!notice.id.startsWith('harvest:') || seenNotices.has(notice.id)) continue;
    seenNotices.add(notice.id);
    harvestNoticeSessions.add(notice.sessionId);
    bumpTime(notice.at);
    let hadDreamPart = false;
    for (const part of notice.parts) {
      if (part.text === 'recap') recaps++;
      if (part.action?.kind === 'open-anamnesis') {
        hadDreamPart = true;
        if (part.action.tab === 'memory') {
          memoriesWritten += part.action.counts
            ? (part.action.counts.created ?? 0) + (part.action.counts.updated ?? 0)
            : part.action.items.length;
        } else {
          if (part.action.counts) {
            skillsCreated += part.action.counts.created ?? 0;
            skillsPatched += part.action.counts.patched ?? 0;
            skillsPromoted += part.action.counts.promoted ?? 0;
          } else {
            skillsCreated += part.action.items.length;
          }
        }
      } else if (part.action?.kind === 'open-page') {
        const text = part.action.text;
        if (part.action.title === 'Harvested memory') {
          hadDreamPart = true;
          memoriesWritten += (text.match(/^## (?:Created|Updated) · /gm) ?? []).length;
        } else if (part.action.title === 'Learned skills') {
          hadDreamPart = true;
          skillsCreated += (text.match(/^## Created · /gm) ?? []).length;
          skillsPatched += (text.match(/^## Patched · /gm) ?? []).length;
          skillsPromoted += (text.match(/^## Promoted · /gm) ?? []).length;
        }
      }
      if (/Restore full context/.test(part.text)) compactionsApplied++;
      else if (/Keep full context/.test(part.text)) compactionsStaged++;
      else if (/full context kept/.test(part.text)) compactionsKept++;
      else if (/full context restored/.test(part.text)) compactionsRestored++;
    }
    if (hadDreamPart) dreams++;
  }

  // 2. Supplement from current-session Anamnesis activities: exact last-run timestamp, skill refusals (only on cards, never on notices),
  //    and manual transcript recaps/dreams (which do not post `harvest:` notices).
  for (const activity of activities) {
    if (activity.kind !== 'anamnesis') continue;
    bumpTime(activity.finishedAt ?? activity.createdAt);
    if (activity.status !== 'completed') continue;
    const detail = activity.detail;
    // Skill refusals live on the card body under `Skill changes refused`.
    const refusedBlock = /(?:^|\n)Skill changes refused\n([\s\S]*?)(?:\n\n|$)/.exec(detail);
    if (refusedBlock) {
      skillsRefused += refusedBlock[1]!.split(/\r?\n/).filter(line => line.trim().startsWith('•')).length;
    }
    // Manual transcript runs (or harvests whose notice was dismissed after reading) have no active harvest notice; count from the card detail.
    const isHarvestNoticeCard = seenNotices.size > 0 && notices.some(n => n.id.startsWith('harvest:') && n.parts.some(p => p.action?.kind === 'jump-activity' && p.action.activityId === activity.activityId));
    if (!isHarvestNoticeCard && !harvestNoticeSessions.has(activity.sessionId)) {
      if (/\bDone:/.test(detail) && /\bNext:/.test(detail)) recaps++;
      let cardDream = false;
      const memSections = detail.matchAll(/(?:^|\n)Remembered in [^\n]+\n([\s\S]*?)(?:\n\n|$)/g);
      for (const match of memSections) {
        const count = match[1]!.split(/\r?\n/).filter(line => line.trim().startsWith('•')).length;
        if (count > 0) {memoriesWritten += count; cardDream = true;}
      }
      const skillBlock = /(?:^|\n)Learned skills\n([\s\S]*?)(?:\n\n|$)/.exec(detail);
      if (skillBlock) {
        for (const line of skillBlock[1]!.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('•')) continue;
          cardDream = true;
          if (/\(created,/.test(trimmed)) skillsCreated++;
          else if (/\(patched,/.test(trimmed)) skillsPatched++;
          else if (/\(promoted,/.test(trimmed)) skillsPromoted++;
        }
      }
      if (cardDream) dreams++;
    }
  }
  // Transcript runs from earlier sessions (recorded as `category: 'anamnesis'` in usage files) count toward dream/recap activity if not already counted.
  const transcriptRuns = projectManual;

  return {
    harvestsSession: sessionHarvests,
    harvestsProject: projectHarvests,
    transcriptSession: sessionManual,
    transcriptProject: transcriptRuns,
    ...(lastRunAt !== undefined ? {lastRunAt} : {}),
    memoriesWritten,
    skillsCreated,
    skillsPatched,
    skillsPromoted,
    skillsRefused,
    recaps,
    dreams,
    compactionsApplied,
    compactionsStaged,
    compactionsKept,
    compactionsRestored,
  };
}

/** Pure derivation of all `/anamnesis` Overview figures from already-recorded runtime artifacts. */
export function computeAnamnesisOverview(input: ComputeOverviewInput): AnamnesisOverview {
  const {memories, skills, archivedLearned, readKeys, skillUsage, sessionUsage, projectUsage, notices, activities, config} = input;

  // 1. Library
  const memProject = memories.filter(m => m.scope === 'project').length;
  const memUser = memories.length - memProject;
  const memUnread = memories.filter(m => !readKeys.has(memoryReadKey(m.scope, m.name))).length;

  const skillProject = skills.filter(s => s.scope === 'project').length;
  const skillUser = skills.length - skillProject;
  const skillUnread = skills.filter(s => !readKeys.has(skillReadKey(s.name))).length;

  // 2. Deduplicate project usage against live session usage by record id.
  const byId = new Map<string, UsageRecord>();
  for (const record of projectUsage) byId.set(record.id, record);
  for (const record of sessionUsage) byId.set(record.id, record);
  const allProjectUsage = [...byId.values()];

  // 3. Activity
  const activity = computeActivity(sessionUsage, allProjectUsage, notices, activities);

  // 4. Use (learned skills ranked by usage count, then distinct sessions, then name; plus never-used count)
  const withUse = skills.map(skill => {
    const scope = skill.scope;
    const uses = skillUsage[scope][skill.name]?.count ?? 0;
    const sessions = skillUsage.sessions[scope][skill.name]?.length ?? 0;
    return {name: skill.name, scope, actor: skill.actor, uses, sessions};
  });
  const topUsed = withUse
    .filter(item => item.uses > 0)
    .sort((a, b) => b.uses - a.uses || b.sessions - a.sessions || a.name.localeCompare(b.name))
    .slice(0, 5);
  const neverUsed = withUse.filter(item => item.uses === 0).length;

  // 5. Cost (session harvest, session transcript anamnesis, session total share, project total)
  const sessionHarvestRecords = sessionUsage.filter(r => r.category === 'harvest');
  const sessionAnamnesisRecords = sessionUsage.filter(r => r.category === 'anamnesis');
  const sessionAllAnamnesis = [...sessionHarvestRecords, ...sessionAnamnesisRecords];
  const projectAllAnamnesis = allProjectUsage.filter(r => r.category === 'harvest' || r.category === 'anamnesis');

  const sessionHarvestCost = summarizeCost(sessionHarvestRecords, config);
  const sessionAnamnesisCost = summarizeCost(sessionAnamnesisRecords, config);
  const sessionTotalAnamnesis = summarizeCost(sessionAllAnamnesis, config);
  const sessionOverall = summarizeCost(sessionUsage, config);
  const projectTotalAnamnesis = summarizeCost(projectAllAnamnesis, config);

  let sessionSharePct: number | undefined;
  if (sessionOverall.usd !== undefined && sessionOverall.usd > 0 && sessionTotalAnamnesis.usd !== undefined) {
    sessionSharePct = (sessionTotalAnamnesis.usd / sessionOverall.usd) * 100;
  } else if (sessionOverall.tokens > 0 && sessionTotalAnamnesis.tokens > 0) {
    sessionSharePct = (sessionTotalAnamnesis.tokens / sessionOverall.tokens) * 100;
  } else if (sessionOverall.tokens > 0) {
    sessionSharePct = 0;
  }

  return {
    library: {
      memoriesTotal: memories.length,
      memoriesProject: memProject,
      memoriesUser: memUser,
      memoriesUnread: memUnread,
      skillsTotal: skills.length,
      skillsProject: skillProject,
      skillsUser: skillUser,
      skillsUnread: skillUnread,
      archivedTotal: archivedLearned.project + archivedLearned.user,
      archivedProject: archivedLearned.project,
      archivedUser: archivedLearned.user,
    },
    activity,
    use: {
      topUsed,
      neverUsed,
    },
    cost: {
      sessionHarvest: sessionHarvestCost,
      sessionAnamnesis: sessionAnamnesisCost,
      sessionTotal: sessionTotalAnamnesis,
      projectTotal: projectTotalAnamnesis,
      ...(sessionSharePct !== undefined ? {sessionSharePct} : {}),
    },
  };
}

/** Reads every persisted usage ledger file under `<stateDir>/usage/`. Never throws. */
export async function readProjectUsageRecords(stateDir: string): Promise<UsageRecord[]> {
  const dir = join(stateDir, 'usage');
  let files: string[];
  try {files = await readdir(dir);} catch {return [];}
  const out: UsageRecord[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await readFile(join(dir, file), 'utf8'));
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        const valid = usageRecordSchema.safeParse(item);
        if (valid.success) out.push(valid.data);
      }
    } catch {}
  }
  return out;
}

/** Reads `notices.json` from every session folder under `<stateDir>/sessions/`, replacing `currentSessionId` with `liveNotices`. */
export async function readProjectNotices(stateDir: string, currentSessionId: string, liveNotices: readonly ReadNotice[]): Promise<ReadNotice[]> {
  const out: ReadNotice[] = [...liveNotices];
  const dir = join(stateDir, 'sessions');
  let entries;
  try {entries = await readdir(dir, {withFileTypes: true});} catch {return out;}
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentSessionId) continue;
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry.name, 'notices.json'), 'utf8'));
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        const valid = readNoticeSchema.safeParse(item);
        if (valid.success) out.push(valid.data);
      }
    } catch {}
  }
  return out;
}
