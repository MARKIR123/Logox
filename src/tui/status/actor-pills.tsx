import {isWorking} from '../../runtime/activity-status.js';
import {isDirector} from '../../runtime/director-id.js';
import React, {type ReactElement} from 'react';
import {Box, Text} from 'ink';
import stringWidth from 'string-width';
import {palette} from '../appearance/theme.js';
import {mixHex} from '../appearance/colors.js';
import {type ActorStyles} from '../appearance/actor-style.js';

/**
 * The right-docked attention marks of status row 1, drawn as plain status text (no capsule, no background at rest): a mark appears only for something the
 * person can act on (an actor waiting for an answer or an approval, a recently failed actor, running background Shell jobs). Running and queued actors have
 * none; the theater, the sidebar and the timeline cards show them.
 */
/** Every state a mark can show. */
export type PillState = 'question' | 'approval' | 'failed' | 'jobs';
/** The owner id of the pill that stands for the session's running background Shell jobs; no actor id can look like it. */
export const JOBS_PILL_ID = '⧗jobs';
/** One static glyph per state. */
export const PILL_GLYPHS: Readonly<Record<PillState, string>> = {question: '?', approval: '!', failed: '✗', jobs: '⧗'};
const PILL_LABELS: Readonly<Record<PillState, string>> = {question: 'answer', approval: 'approval', failed: 'failed', jobs: ''};
/** Cells between two marks. */
const GAP = 2;
/** How long a failed actor keeps its pill after it was first seen failing. */
export const FAILED_PILL_MS = 8000;

export interface ActivePillItem {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;
  readonly icon: string;
  readonly state: PillState;
  readonly count?: number | undefined;
  /** The text colour: the semantic tone of the state (warning, error) or muted for jobs. */
  readonly fg: string;
  /** The faint tint behind the mark while hovered (the badge hover of status widgets). */
  readonly hoverBg: string;
  readonly width: number;
  readonly startX: number;
  readonly endX: number;
  /** The label is dropped (glyph only) when the pills would not fit beside the status line. */
  readonly compact: boolean;
}
export interface PillOptions {
  /** Owners with a pending interaction: a waiting actor shows `?` (question) or `!` (approval). */
  readonly asking?: ReadonlyMap<string, 'question' | 'permission'>;
  /** Number of pending approvals per owner, shown when an owner has several waiting. */
  readonly askingCount?: ReadonlyMap<string, number>;
  /** Activity id -> time it was first seen failed; failed pills disappear `FAILED_PILL_MS` later. */
  readonly failedSince?: ReadonlyMap<string, number>;
  /** Cells the pills may use; defaults to the container width. Overflow compacts, then drops the oldest. */
  readonly maxWidth?: number;
  /** Running background Shell jobs of the session: a `⧗ N jobs 12m` pill (the run time of the oldest) docks left of the actor pills. */
  readonly jobs?: {readonly count: number; readonly oldestMs: number};
}
/** `45s`, `12m`, `2h 5m`: the run time shown in the jobs pill. */
export function shortDuration(ms: number): string {
  if (Math.max(0, ms) < 1000) return '<1s';
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? seconds + 's' : seconds < 3600 ? Math.floor(seconds / 60) + 'm' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm';
}
const rank: Readonly<Record<PillState, number>> = {question: 0, approval: 0, failed: 1, jobs: 2};

function pillState(activity: any, options: PillOptions, now: number): PillState | undefined {
  if (isWorking(activity.status) && options.asking?.get(activity.ownerId) === 'permission') return 'approval';
  if (activity.status === 'waiting_input') return 'question';
  if (activity.status === 'failed') {
    const seen = options.failedSince?.get(activity.activityId);
    return seen !== undefined && now - seen < FAILED_PILL_MS ? 'failed' : undefined;
  }
}

export function computeActivePills(
  activities: readonly any[],
  sessionId: string,
  roles: ActorStyles = {},
  now: number = Date.now(),
  containerWidth: number = 80,
  activationOrder: readonly string[] = [],
  options: PillOptions = {},
): ActivePillItem[] {
  // The failed hold is measured on the wall clock; callers animate with a synthetic `now`, so they pass failedSince in the same clock.
  const clock = options.failedSince ? Date.now() : now;
  // One mark per actor: its most urgent state wins (asking, then recently failed).
  const owners = new Map<string, {activity: any; state: PillState}>();
  for (const activity of activities) {
    if (activity.sessionId !== sessionId || !activity.ownerId || isDirector(activity.ownerId) || activity.kind === 'anamnesis') continue;
    const state = pillState(activity, options, clock);
    if (!state) continue;
    const known = owners.get(activity.ownerId);
    if (!known || rank[state] < rank[known.state]) owners.set(activity.ownerId, {activity, state});
  }
  if (owners.size === 0 && !options.jobs?.count) return [];

  // Activation order: earlier actors first, newer actors docked to the right.
  const sorted = [...owners.entries()].sort(([ownerA], [ownerB]) => {
    const idxA = activationOrder.indexOf(ownerA);
    const idxB = activationOrder.indexOf(ownerB);
    if (idxA >= 0 && idxB >= 0) return idxA - idxB;
    if (idxA >= 0) return -1;
    if (idxB >= 0) return 1;
    return 0;
  });

  const tint = (fg: string) => mixHex(fg, palette.bg, 0.2);
  const buildJobs = (compact: boolean): Omit<ActivePillItem, 'startX' | 'endX'>[] => {
    const jobs = options.jobs;
    if (!jobs?.count) return [];
    const name = jobs.count + (jobs.count === 1 ? ' job ' : ' jobs ') + shortDuration(jobs.oldestMs);
    const text = ' ' + PILL_GLYPHS.jobs + (compact ? ' ' : ' ' + name + ' ');
    return [{id: 'jobs', ownerId: JOBS_PILL_ID, name, icon: PILL_GLYPHS.jobs, state: 'jobs', fg: palette.muted, hoverBg: tint(palette.muted), width: stringWidth(text), compact}];
  };
  const buildActors = (compact: boolean): Omit<ActivePillItem, 'startX' | 'endX'>[] => sorted.map(([ownerId, {activity, state}]) => {
    const name = (roles[ownerId]?.name ?? ownerId).toLowerCase();
    const count = state === 'approval' ? options.askingCount?.get(ownerId) : undefined;
    const label = PILL_LABELS[state] + (count && count > 1 ? ` (${count})` : '');
    const text = ' ' + PILL_GLYPHS[state] + (compact ? ' ' : ' ' + name + (label ? ' ' + label : '') + ' ');
    const fg = state === 'failed' ? palette.error : palette.warning;
    return {id: activity.activityId as string, ownerId, name, icon: PILL_GLYPHS[state], state, ...(count && count > 1 ? {count} : {}), fg, hoverBg: tint(fg), width: stringWidth(text), compact};
  });
  const build = (compact: boolean) => [...buildJobs(compact), ...buildActors(compact)];
  const limit = Math.max(0, Math.min(options.maxWidth ?? containerWidth, containerWidth));
  let raw = build(false);
  if (widthOf(raw) > limit) raw = build(true);
  // Still too wide: the newest actors matter most, so the oldest marks (and the jobs mark, which docks first) give way first.
  while (raw.length > 0 && widthOf(raw) > limit) raw = raw.slice(1);
  if (raw.length === 0) return [];

  let currentX = Math.max(0, containerWidth - widthOf(raw));
  return raw.map(pill => {
    const startX = currentX, endX = currentX + pill.width;
    currentX = endX + GAP;
    return {...pill, startX, endX};
  });
}

/** Cells the marks take: their widths and the gaps between them. */
const widthOf = (items: readonly {width: number}[]): number => items.length ? items.reduce((sum, item) => sum + item.width, 0) + GAP * (items.length - 1) : 0;
export const calculatePillsWidth = (pills: readonly ActivePillItem[]): number => widthOf(pills);

export function ActorPills({pills, hoveredOwnerId}: {readonly pills: readonly ActivePillItem[]; readonly hoveredOwnerId?: string | null}): ReactElement | null {
  if (pills.length === 0) return null;
  return <Box flexShrink={0} flexDirection="row">
    {pills.map((pill, index) => {
      const hovered = hoveredOwnerId === pill.ownerId;
      const label = PILL_LABELS[pill.state] + (pill.count && pill.count > 1 ? ` (${pill.count})` : '');
      return <React.Fragment key={pill.ownerId}>
        {index > 0 && <Text>{' '.repeat(GAP)}</Text>}
        <Text color={pill.fg} bold={hovered} {...(hovered ? {backgroundColor: pill.hoverBg} : {})}>
          {' ' + pill.icon + (pill.compact ? ' ' : ' ' + pill.name + (label ? ' ' + label : '') + ' ')}
        </Text>
      </React.Fragment>;
    })}
  </Box>;
}
