import type {Step} from '../../runtime/contracts.js';
import {stepElapsed} from '../../runtime/steps.js';

const dots = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** Whole-second elapsed duration (`<1s`, `7s`, `2m05s`/`2m 05s`, `1h05m`/`1h 05m`). Never shows decimal fractions. */
export function formatElapsed(ms: number, style: 'compact' | 'spaced' = 'compact'): string {
  const clamped = Math.max(0, ms);
  if (clamped < 1000) return '<1s';
  const total = Math.floor(clamped / 1000);
  if (total < 60) return total + 's';
  const sep = style === 'spaced' ? ' ' : '';
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return minutes + 'm' + sep + String(total % 60).padStart(2, '0') + 's';
  return Math.floor(minutes / 60) + 'h' + sep + String(minutes % 60).padStart(2, '0') + 'm';
}

export function thinkingDuration(step: Step, now: number): string {
  const ms = stepElapsed(step, now);
  return ['completed', 'failed', 'cancelled'].includes(step.state)
    ? formatElapsed(ms, 'spaced')
    : formatElapsed(ms, 'compact').padEnd(7).slice(0, 7);
}
export function stepIcon(step: Step, now: number, motion: boolean, frames?: readonly string[]): string {
  const activeFrames = frames && frames.length ? frames : dots;
  const interval = activeFrames.length <= 8 ? 200 : 130;
  return step.state === 'running' && motion ? activeFrames[Math.floor(now / interval) % activeFrames.length]! : step.state === 'running' ? '·' : step.state === 'waiting' ? '○' : step.state === 'queued' ? '◦' : '▮';
}
export function stepStatus(step: Step, now: number): string {
  const duration = formatElapsed(stepElapsed(step, now), 'compact').padStart(7).slice(-7);
  const state = step.state === 'waiting' ? step.waiting ?? 'Waiting' : step.state === 'queued' ? 'Queued' : '';
  return duration + (state ? ' ' + state : '');
}

/** Width of the live elapsed slot on swarm job rows; the slot is padded so the row never changes length. */
export const SWARM_TIME_WIDTH = 6;
export function swarmElapsed(ms: number): string {
  return formatElapsed(ms, 'compact').padEnd(SWARM_TIME_WIDTH).slice(0, SWARM_TIME_WIDTH);
}

/** A card subtitle's clock stays blank until the work has run this long, so quick calls do not flash a time. */
export const SUBTITLE_CLOCK_AFTER_MS = 1000;
/** ` · ` plus the padded elapsed slot: the live clock after a card subtitle never changes the row's length. */
export const SUBTITLE_CLOCK_WIDTH = 3 + SWARM_TIME_WIDTH;
export function subtitleClock(ms: number): string {
  return ms < SUBTITLE_CLOCK_AFTER_MS ? ' '.repeat(SUBTITLE_CLOCK_WIDTH) : ' · ' + swarmElapsed(ms);
}

/** Local clock time `HH:MM`, adding `YYYY-MM-DD ` only when `at` falls on a different local calendar day than `now`. */
export function formatFinishTime(at: number, now = Date.now()): string {
  const end = new Date(at), ref = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(end.getHours())}:${pad(end.getMinutes())}`;
  const sameDay = end.getFullYear() === ref.getFullYear() && end.getMonth() === ref.getMonth() && end.getDate() === ref.getDate();
  return sameDay ? hhmm : `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())} ${hhmm}`;
}

/** Round-end footer text (`✻ Worked for 3m 12s · 14:32`, `✻ Stopped after …`, `✻ Failed after …`). */
export function roundFooterText(status: 'completed' | 'cancelled' | 'failed', durationMs: number, finishedAt: number, now = Date.now()): string {
  const lead = status === 'failed' ? 'Failed after' : status === 'cancelled' ? 'Stopped after' : 'Worked for';
  return `✻ ${lead} ${formatElapsed(durationMs, 'spaced')} · ${formatFinishTime(finishedAt, now)}`;
}
