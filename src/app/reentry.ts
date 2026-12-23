/**
 * Grounded re-entry and handoff evidence for opening or resuming a Logox project.
 * Reads only local session indexes, checkpoints, held inputs, open plans, Anamnesis unread counts,
 * and `.logox/bulletin.md` open handoff items — zero LLM calls, never fabricates facts, never blocks input.
 */
import {lstat, open, readdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {planRestart, restartStopped} from '../actors/restart.js';
import {DIRECTOR_ID} from '../runtime/director-id.js';
import type {Plan} from '../runtime/plan.js';
import {parsePlan} from '../runtime/plan-file.js';
import type {Journal, TaskCheckpoint} from '../store/journal.js';
import {SessionManager, type SessionInfo} from '../store/sessions.js';

export type ReentryRoundStatus = 'completed' | 'failed' | 'cancelled';

export interface OpenPlanEvidence {
  readonly title: string;
  readonly total: number;
  readonly remaining: number;
  readonly nextStep?: string | undefined;
}

export interface BulletinOpenNote {
  readonly id: string;
  readonly title: string;
  readonly open: string;
}

export interface SessionStopEvidence {
  readonly id: string;
  readonly title: string;
  readonly updated: number;
  readonly lastRoundTitle?: string | undefined;
  readonly lastRoundStatus?: ReentryRoundStatus | undefined;
  readonly interruptedTasks: number;
  readonly pausedTasks: number;
  readonly stoppedTaskTitle?: string | undefined;
  readonly heldMessages: number;
  readonly openPlan?: OpenPlanEvidence | undefined;
}

export interface ProjectReentryBrief {
  readonly latestSession?: SessionStopEvidence | undefined;
  readonly recent?: readonly {readonly sessionId: string; readonly title: string; readonly status: string; readonly when: string}[];
  readonly otherSessions: number;
  readonly unreadMemories: number;
  readonly unreadSkills: number;
  readonly openBulletin: readonly BulletinOpenNote[];
}

export interface RestoreEvidence {
  readonly interruptedTasks: number;
  readonly pausedTasks: number;
  readonly heldMessages: number;
  readonly openPlan?: OpenPlanEvidence | undefined;
}

const MAX_BULLETIN_BYTES = 128 * 1024;
const MAX_BULLETIN_NOTES = 3;
const MAX_PLAN_DIR_SCAN = 256;
const MAX_OPEN_PLANS_READ = 16;
const PLAN_HEADER_BYTES = 512;

function firstLine(text: string): string {
  for (const raw of text.split(/\r?\n/u)) {
    const clean = raw.replace(/\s+/gu, ' ').trim();
    if (clean) return clean;
  }
  return '';
}

function compact(text: string, limit = 68): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= limit) return clean;
  return clean.slice(0, Math.max(1, limit - 1)).trimEnd() + '…';
}

function sameHeadline(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a.replace(/\s+/gu, ' ').trim().toLowerCase() === b.replace(/\s+/gu, ' ').trim().toLowerCase();
}

const pad2 = (value: number) => String(value).padStart(2, '0');
const startOfDay = (time: number) => {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

/** Honest local timestamp for re-entry evidence: `Today 14:20`, `Yesterday 21:05`, or `Dec 18`. */
export function formatReentryTime(time: number, now = Date.now()): string {
  const date = new Date(time);
  const days = Math.round((startOfDay(now) - startOfDay(time)) / 86_400_000);
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (days === 0) return `Today ${hhmm}`;
  if (days === 1) return `Yesterday ${hhmm}`;
  const current = new Date(now);
  const day = date.toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
  return date.getFullYear() === current.getFullYear() ? day : `${day} ${date.getFullYear()}`;
}

/** Summarizes an active/done plan into remaining-step counts without mutating disk state. */
export function summarizeOpenPlan(plan: Plan | undefined): OpenPlanEvidence | undefined {
  if (!plan || (plan.status !== 'active' && plan.status !== 'done')) return undefined;
  const activeNodes = plan.nodes.filter(node => !node.abandoned);
  const topLevel = activeNodes.filter(node => !node.id.includes('.'));
  const scope = topLevel.length ? topLevel : activeNodes;
  const remainingNodes = scope.filter(node => !node.accepted);
  const nextStep = remainingNodes[0]?.title.trim();
  return {
    title: plan.title.trim() || plan.id,
    total: scope.length,
    remaining: remainingNodes.length,
    ...(nextStep ? {nextStep} : {}),
  };
}

function planNameOrder(a: string, b: string): number {
  const ma = /^p(\d+)\.md$/i.exec(a);
  const mb = /^p(\d+)\.md$/i.exec(b);
  if (ma && mb) return Number(mb[1]) - Number(ma[1]);
  if (ma) return -1;
  if (mb) return 1;
  return b.localeCompare(a);
}

async function readPlanHeaderLine(path: string): Promise<string | undefined> {
  try {
    const file = await open(path, 'r');
    try {
      const buffer = Buffer.allocUnsafe(PLAN_HEADER_BYTES);
      const {bytesRead} = await file.read(buffer, 0, PLAN_HEADER_BYTES, 0);
      if (bytesRead <= 0) return undefined;
      const chunk = buffer.toString('utf8', 0, bytesRead);
      const nl = chunk.indexOf('\n');
      return nl >= 0 ? chunk.slice(0, nl) : chunk;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

function headerMatchesOpenPlan(header: string, sessionId?: string): boolean {
  if (!/\bstatus:(?:active|done)\b/.test(header)) return false;
  if (!sessionId) return true;
  const encoded = encodeURIComponent(sessionId);
  return header.includes(`session:${encoded} `) || header.includes(`session:${encoded} -->`);
}

/**
 * Reads open plan files across `<cwd>/.logox/plans/*.md` in one bounded pass (newest numeric `p<N>.md` first,
 * peeking only the 512-byte header line before parsing active/done plans). Prevents O(sessions * plans) scans.
 */
export async function readOpenPlansBySession(
  cwd: string,
  options: {sessionId?: string | undefined; now?: number} = {},
): Promise<Map<string, OpenPlanEvidence>> {
  const {sessionId, now = Date.now()} = options;
  const dir = join(cwd, '.logox', 'plans');
  let names: string[];
  try {
    names = (await readdir(dir)).filter(name => name.endsWith('.md')).sort(planNameOrder);
  } catch {
    return new Map();
  }
  const bestBySession = new Map<string, Plan>();
  let fullReads = 0;
  for (const name of names.slice(0, MAX_PLAN_DIR_SCAN)) {
    if (fullReads >= MAX_OPEN_PLANS_READ) break;
    const path = join(dir, name);
    const header = await readPlanHeaderLine(path);
    if (!header || !headerMatchesOpenPlan(header, sessionId)) continue;
    fullReads++;
    try {
      const text = await readFile(path, 'utf8');
      const {plan} = parsePlan(text, name, now);
      if (!plan || (plan.status !== 'active' && plan.status !== 'done')) continue;
      if (sessionId && plan.sessionId !== sessionId) continue;
      const previous = bestBySession.get(plan.sessionId);
      if (!previous || plan.updatedAt >= previous.updatedAt) bestBySession.set(plan.sessionId, plan);
      if (sessionId) break;
    } catch {}
  }
  const result = new Map<string, OpenPlanEvidence>();
  for (const [id, plan] of bestBySession) {
    const summary = summarizeOpenPlan(plan);
    if (summary) result.set(id, summary);
  }
  return result;
}

/** Reads the newest open plan file for a specific session from `<cwd>/.logox/plans/*.md`. */
export async function readSessionOpenPlan(cwd: string, sessionId: string, now = Date.now()): Promise<OpenPlanEvidence | undefined> {
  return (await readOpenPlansBySession(cwd, {sessionId, now})).get(sessionId);
}

/** Reads only a local regular `.logox/bulletin.md` file (no symlinks, bounded size). */
async function readLocalBulletin(cwd: string): Promise<string | undefined> {
  try {
    const dir = resolve(cwd, '.logox');
    if (!(await lstat(dir)).isDirectory()) return undefined;
    const path = resolve(dir, 'bulletin.md');
    const before = await lstat(path, {bigint: true});
    if (!before.isFile() || before.nlink !== 1n || before.size > MAX_BULLETIN_BYTES) return undefined;
    const file = await open(path, 'r');
    try {
      const current = await file.stat({bigint: true});
      if (current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size) return undefined;
      const bytes = Buffer.alloc(Number(current.size));
      if ((await file.read(bytes)).bytesRead !== bytes.length) return undefined;
      return new TextDecoder('utf8', {fatal: true}).decode(bytes);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

/** Extracts `## [handoff:<id>] <title>` sections that currently carry `- Open:` questions. */
export async function readOpenBulletinNotes(cwd: string): Promise<BulletinOpenNote[]> {
  const raw = await readLocalBulletin(cwd);
  if (!raw) return [];
  const results: BulletinOpenNote[] = [];
  let active: {id: string; title: string; open?: string} | undefined;
  let fence = '';
  let comment = false;
  const flush = () => {
    if (active?.open) results.push({id: active.id, title: active.title, open: active.open});
    active = undefined;
  };
  for (const line of raw.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).replaceAll(fence[0]!, '')) fence = '';
      continue;
    }
    if (comment || line.includes('<!--')) {
      comment = !line.includes('-->');
      continue;
    }
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? '';
    if (fence) continue;
    if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
      flush();
      const match = /^## \[handoff:([a-z0-9][a-z0-9_-]{0,63})\] (.{1,96})$/.exec(line.trimEnd());
      if (match) active = {id: match[1]!, title: match[2]!.trim()};
      continue;
    }
    if (active && !active.open) {
      const openMatch = /^- Open:\s*(.+)$/.exec(line);
      if (openMatch?.[1]?.trim()) active.open = openMatch[1].trim();
    }
  }
  flush();
  return results.slice(0, MAX_BULLETIN_NOTES);
}

function summarizeCheckpoints(checkpoints: readonly TaskCheckpoint[]): {
  interruptedTasks: number;
  pausedTasks: number;
  heldFromCheckpoints: number;
  stoppedTaskTitle?: string | undefined;
} {
  const plan = planRestart(checkpoints, () => true);
  const heldIds = new Set(plan.held.map(task => task.activityId));
  const cancelIds = new Set(plan.cancel.filter(task => !heldIds.has(task.activityId)).map(task => task.activityId));
  const interrupted = checkpoints.filter(task =>
    restartStopped(task) || task.status === 'failed' || cancelIds.has(task.activityId),
  );
  const paused = plan.restore;
  const latestStopped = [...interrupted, ...paused].sort((a, b) => (b.time ?? 0) - (a.time ?? 0))[0];
  const stoppedTaskTitle = latestStopped ? (latestStopped.taskTitle?.trim() || firstLine(latestStopped.prompt)) : undefined;
  return {
    interruptedTasks: interrupted.length,
    pausedTasks: paused.length,
    heldFromCheckpoints: plan.held.length,
    ...(stoppedTaskTitle ? {stoppedTaskTitle} : {}),
  };
}

/** Reads lightweight stopping-point evidence for a single saved session without loading its raw JSONL ledger. */
export async function readSessionStopEvidence(options: {
  cwd: string;
  info: SessionInfo;
  journal: Pick<Journal, 'activeTasks' | 'loadHeld' | 'latestRoundMeta'>;
  openPlans?: ReadonlyMap<string, OpenPlanEvidence> | undefined;
  now?: number;
}): Promise<SessionStopEvidence> {
  const {cwd, info, journal, openPlans, now = Date.now()} = options;
  const [checkpoints, heldSaved, latestRound, openPlan] = await Promise.all([
    journal.activeTasks(info.id).catch(() => []),
    journal.loadHeld(info.id).catch(() => []),
    journal.latestRoundMeta(info.id, DIRECTOR_ID).catch(() => undefined),
    openPlans ? Promise.resolve(openPlans.get(info.id)) : readSessionOpenPlan(cwd, info.id, now).catch(() => undefined),
  ]);
  const cp = summarizeCheckpoints(checkpoints);
  return {
    id: info.id,
    title: info.title,
    updated: info.updated,
    ...(latestRound?.title ? {lastRoundTitle: latestRound.title} : {}),
    ...(latestRound?.status ? {lastRoundStatus: latestRound.status} : {}),
    interruptedTasks: cp.interruptedTasks,
    pausedTasks: cp.pausedTasks,
    ...(cp.stoppedTaskTitle ? {stoppedTaskTitle: cp.stoppedTaskTitle} : {}),
    heldMessages: heldSaved.length + cp.heldFromCheckpoints,
    ...(openPlan ? {openPlan} : {}),
  };
}

/** Collects project-wide re-entry facts at startup without reading full ledgers or calling any model. */
export async function collectProjectReentry(options: {
  cwd: string;
  dataDir: string;
  currentSessionId: string;
  journal: Pick<Journal, 'activeTasks' | 'loadHeld' | 'latestRoundMeta'>;
  unreadAnamnesis?: () => Promise<{memories: number; skills: number}>;
  now?: number;
}): Promise<ProjectReentryBrief> {
  const {cwd, dataDir, currentSessionId, journal, unreadAnamnesis, now = Date.now()} = options;
  const manager = SessionManager.forData(dataDir, cwd);
  const [catalog, openBulletin, unread] = await Promise.all([
    manager.browse().catch(() => ({sessions: [] as SessionInfo[], issues: [] as string[]})),
    readOpenBulletinNotes(cwd).catch(() => [] as BulletinOpenNote[]),
    unreadAnamnesis ? unreadAnamnesis().catch(() => ({memories: 0, skills: 0})) : Promise.resolve({memories: 0, skills: 0}),
  ]);
  const prior = catalog.sessions.filter(item => item.id !== currentSessionId);
  const newest = prior[0];
  const latestSession = newest
    ? await readSessionStopEvidence({cwd, info: newest, journal, now}).catch(() => ({
        id: newest.id,
        title: newest.title,
        updated: newest.updated,
        interruptedTasks: 0,
        pausedTasks: 0,
        heldMessages: 0,
      }))
    : undefined;
  return {
    ...(latestSession ? {latestSession} : {}),
    // Only the newest session already has stop evidence. Never inspect extra journals for the start page.
    recent: prior.slice(0, 3).map(({id, title, updated}) => ({sessionId: id, title, when: formatReentryTime(updated, now),
      status: latestSession?.id === id ? formatSessionStopHint(latestSession) : ''})),
    otherSessions: prior.length,
    unreadMemories: unread.memories,
    unreadSkills: unread.skills,
    openBulletin,
  };
}

/** Concise suffix for `/resume` session rows when unfinished/held evidence exists. */
export function formatSessionStopHint(evidence: Pick<SessionStopEvidence, 'interruptedTasks' | 'pausedTasks' | 'heldMessages' | 'openPlan' | 'lastRoundStatus'>): string {
  const parts: string[] = [];
  if (evidence.interruptedTasks > 0 || evidence.lastRoundStatus === 'cancelled') {
    parts.push(evidence.interruptedTasks > 1 ? `${evidence.interruptedTasks} interrupted` : 'interrupted');
  } else if (evidence.lastRoundStatus === 'failed') {
    parts.push('failed');
  }
  if (evidence.pausedTasks > 0) parts.push(`${evidence.pausedTasks} paused`);
  if (evidence.heldMessages > 0) parts.push(`${evidence.heldMessages} held`);
  if (evidence.openPlan) {
    parts.push(evidence.openPlan.remaining > 0 ? `plan ${evidence.openPlan.remaining}/${evidence.openPlan.total} left` : 'open plan');
  }
  return parts.join(' · ');
}

/**
 * Single-line non-persisted landing note shown right after resuming a session when real unfinished
 * or held work exists. Returns undefined for clean/fresh sessions so normal resumes stay silent.
 */
export function formatRestoreSummary(evidence: RestoreEvidence): string | undefined {
  const parts: string[] = [];
  if (evidence.interruptedTasks > 0) {
    parts.push(evidence.interruptedTasks === 1 ? '1 interrupted task' : `${evidence.interruptedTasks} interrupted tasks`);
  }
  if (evidence.pausedTasks > 0) {
    parts.push(evidence.pausedTasks === 1 ? '1 paused dispatch' : `${evidence.pausedTasks} paused dispatches`);
  }
  if (evidence.heldMessages > 0) {
    parts.push(evidence.heldMessages === 1 ? '1 held message in Inbox' : `${evidence.heldMessages} held messages in Inbox`);
  }
  if (evidence.openPlan) {
    const title = compact(evidence.openPlan.title, 42);
    parts.push(evidence.openPlan.remaining > 0
      ? `open plan "${title}" (${evidence.openPlan.remaining}/${evidence.openPlan.total} left)`
      : `open plan "${title}"`);
  }
  if (!parts.length) return undefined;
  return 'Resumed · ' + parts.join(' · ');
}

export const WELCOME_DETAIL_MARKER = '\n\n';

/**
 * Formats the welcome message body for both returning and first-time projects.
 * Line 1 preserves the existing model/setup headline; the optional section after `\n\n`
 * renders below the emblem on graphical splash and inline when Start page is off.
 */
export function formatWelcomeBody(options: {
  modelLabel?: string | undefined;
  brief?: ProjectReentryBrief | undefined;
  now?: number;
}): {body: string; hasReentry: boolean} {
  const {modelLabel, brief, now = Date.now()} = options;
  const header = modelLabel
    ? `${modelLabel} · Type /help for assistance`
    : 'Welcome to Logox Ensemble! No model configured yet.\n\nQuick setup:\n  • Run /login to connect providers (DeepSeek, OpenAI, Anthropic, or local)\n  • Or add your API key to .env in your project\n  • Type /doctor to diagnose environment readiness';

  if (!modelLabel) {
    const firstGuide = [
      'Workspace',
      '  /studio   View team & work in your browser, quote passages back to draft',
      '  /skills   Browse, share and manage team and project skills',
      '  Echoes    Press Alt+F to search past rounds and quote into your draft',
    ].join('\n');
    return {body: `${header}\n\n${firstGuide}`, hasReentry: Boolean(brief?.latestSession)};
  }

  const unreadTotal = (brief?.unreadMemories ?? 0) + (brief?.unreadSkills ?? 0);
  const hasReentry = Boolean(brief?.latestSession);

  if (!hasReentry || !brief) {
    const lines = [
      'Workspace',
      '  /studio   Open team & work in your browser, quote passages back to draft',
      '  /skills   Browse, share and manage team and project skills',
      '  Echoes    Press Alt+F to search past rounds and quote into your draft',
      ...(brief?.openBulletin.length ? [`  Board     ${compact(brief.openBulletin[0]!.open, 52)}`] : []),
      '  Start typing below — or press Ctrl+R for workspaces and sessions',
    ];
    return {body: `${header}${WELCOME_DETAIL_MARKER}${lines.join('\n')}`, hasReentry: false};
  }

  const lines: string[] = ['Pick up where you left off'];
  if (brief.latestSession) {
    const latest = brief.latestSession;
    const when = formatReentryTime(latest.updated, now);
    const more = brief.otherSessions > 1 ? ` · +${brief.otherSessions - 1} earlier` : '';
    lines.push(`  Last session  ${compact(latest.title, 48)} · ${when}${more}`);

    const statusHint = formatSessionStopHint(latest);
    const stopAnchor = latest.stoppedTaskTitle || latest.lastRoundTitle;
    const showAnchor = stopAnchor && !sameHeadline(stopAnchor, latest.title);
    if (statusHint || showAnchor) {
      const label = latest.interruptedTasks > 0 || latest.pausedTasks > 0 || latest.lastRoundStatus === 'cancelled' || latest.lastRoundStatus === 'failed'
        ? 'Stopped at  '
        : 'Last turn   ';
      const detail = [showAnchor ? compact(stopAnchor, 48) : '', statusHint].filter(Boolean).join(' · ');
      if (detail) lines.push(`  ${label}  ${detail}`);
    } else if (latest.openPlan) {
      const plan = latest.openPlan;
      const next = plan.nextStep ? ` · next: ${compact(plan.nextStep, 32)}` : '';
      lines.push(`  Open plan     ${compact(plan.title, 36)} · ${plan.remaining}/${plan.total} left${next}`);
    }
  }

  const waitingParts: string[] = [];
  if (unreadTotal > 0) {
    waitingParts.push(`${unreadTotal} new in /anamnesis`);
  }
  if (brief.openBulletin.length > 0) {
    const first = brief.openBulletin[0]!;
    waitingParts.push(`Board: ${compact(first.open, 42)}`);
  }
  if (waitingParts.length) {
    lines.push(`  Waiting       ${waitingParts.join(' · ')}`);
  }

  lines.push('  Continue      Enter Last session · Ctrl+R All sessions · or type to start fresh');
  return {body: `${header}${WELCOME_DETAIL_MARKER}${lines.join('\n')}`, hasReentry: true};
}
