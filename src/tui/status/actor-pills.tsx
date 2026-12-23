import {attentionFacts, JOBS_PILL_ID, type PillOptions as AttentionOptions, type PillFact, type PillState, type RunningJobs} from './pill-facts.js';
export {JOBS_PILL_ID, FAILED_PILL_MS, type PillState} from './pill-facts.js';
import React, {type ReactElement} from 'react';
import {Box, Text} from 'ink';
import stringWidth from 'string-width';
import {palette} from '../appearance/theme.js';
import {hoverStyle} from '../appearance/hover.js';
import {useAccent} from '../terminal/mouse.js';
import {type ActorStyles} from '../appearance/actor-style.js';

/**
 * The right-docked attention marks of status row 1, drawn as plain status text (no capsule, no background at rest): a mark appears only for something the
 * person can act on (an actor waiting for an answer or an approval, a recently failed actor, running background Shell jobs). Running and queued actors have
 * none; the theater, the sidebar and the timeline cards show them.
 */
/** One static glyph per state. */
export const PILL_GLYPHS: Readonly<Record<PillState, string>> = {question: '?', approval: '!', failed: '✗', jobs: '⧗'};
export const PILL_LABELS: Readonly<Record<PillState, string>> = {question: 'answer', approval: 'approval', failed: 'failed', jobs: ''};
/** Cells between two marks. */
const GAP = 2;
export interface ActivePillItem {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;
  readonly icon: string;
  readonly state: PillState;
  readonly count?: number | undefined;
  /** The text colour: the semantic tone of the state (warning, error) or muted for jobs. */
  readonly fg: string;
  readonly width: number;
  readonly startX: number;
  readonly endX: number;
  /** The label is dropped (glyph only) when the pills would not fit beside the status line. */
  readonly compact: boolean;
}
export interface PillOptions extends AttentionOptions {
  /** Cells the pills may use; defaults to the container width. Overflow compacts, then drops the oldest. */
  readonly maxWidth?: number;
  /** Running background Shell jobs of the session: a `⧗ N jobs 12m` pill (the run time of the oldest) docks left of the actor pills. */
  readonly jobs?: RunningJobs;
}
/** `45s`, `12m`, `2h 5m`: the run time shown in the jobs pill. */
export function shortDuration(ms: number): string {
  if (Math.max(0, ms) < 1000) return '<1s';
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? seconds + 's' : seconds < 3600 ? Math.floor(seconds / 60) + 'm' : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm';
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
  return layoutPills(attentionFacts(activities, sessionId, activationOrder, options, clock), roles, containerWidth, options.jobs, options.maxWidth);
}

export function layoutPills(actors: readonly PillFact[], roles: ActorStyles, containerWidth: number, jobs?: RunningJobs, maxWidth?: number): ActivePillItem[] {
  const buildJobs = (compact: boolean): Omit<ActivePillItem, 'startX' | 'endX'>[] => {
    if (!jobs?.count) return [];
    const name = jobs.count + (jobs.count === 1 ? ' job ' : ' jobs ') + shortDuration(jobs.oldestMs);
    const text = ' ' + PILL_GLYPHS.jobs + (compact ? ' ' : ' ' + name + ' ');
    return [{id: 'jobs', ownerId: JOBS_PILL_ID, name, icon: PILL_GLYPHS.jobs, state: 'jobs', fg: palette.muted, width: stringWidth(text), compact}];
  };
  const buildActors = (compact: boolean): Omit<ActivePillItem, 'startX' | 'endX'>[] => actors.map(({ownerId, id, state, count}) => {
    const name = (roles[ownerId]?.name ?? ownerId).toLowerCase();
    const label = PILL_LABELS[state] + (count && count > 1 ? ` (${count})` : '');
    const text = ' ' + PILL_GLYPHS[state] + (compact ? ' ' : ' ' + name + (label ? ' ' + label : '') + ' ');
    const fg = state === 'failed' ? palette.error : palette.warning;
    return {id, ownerId, name, icon: PILL_GLYPHS[state], state, ...(count && count > 1 ? {count} : {}), fg, width: stringWidth(text), compact};
  });
  const build = (compact: boolean) => [...buildJobs(compact), ...buildActors(compact)];
  const limit = Math.max(0, Math.min(maxWidth ?? containerWidth, containerWidth));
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
  const accent = useAccent();
  if (pills.length === 0) return null;
  return <Box flexShrink={0} flexDirection="row">
    {pills.map((pill, index) => {
      const hovered = hoveredOwnerId === pill.ownerId;
      const label = PILL_LABELS[pill.state] + (pill.count && pill.count > 1 ? ` (${pill.count})` : '');
      return <React.Fragment key={pill.ownerId}>
        {index > 0 && <Text>{' '.repeat(GAP)}</Text>}
        <Text {...hoverStyle(hovered, accent, {color: pill.fg})}>
          {' ' + pill.icon + (pill.compact ? ' ' : ' ' + pill.name + (label ? ' ' + label : '') + ' ')}
        </Text>
      </React.Fragment>;
    })}
  </Box>;
}
