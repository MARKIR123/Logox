import type {Step} from '../../runtime/contracts.js';
import {stepElapsed} from '../../runtime/steps.js';

const dots = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
// Three adjacent dots travel around the 2×4 perimeter. Each frame moves only the tail to the head.
export const ACTIVITY_FRAME_MS = 100;
const orbit = [...'⠋⠙⠸⢰⣠⣄⡆⠇'];
export function activityDot(now: number, frames?: readonly string[]): string {
  if (frames?.length) return frames[Math.floor(now / (frames.length <= 8 ? 200 : 130)) % frames.length]!;
  return orbit[Math.floor(now / ACTIVITY_FRAME_MS) % orbit.length]!;
}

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
  if (step.state === 'running' && motion) return frames?.length ? activityDot(now, frames) : dots[Math.floor(now / 130) % dots.length]!;
  return step.state === 'running' ? '·' : step.state === 'waiting' ? '○' : step.state === 'queued' ? '◦' : '▮';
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

export interface SpinnerPreset {
  readonly id: string;
  readonly label: string;
  readonly category: 'braille' | 'matrix';
  readonly intervalMs: number;
  readonly frames: readonly string[];
}

const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const;

const BRAILLE_PERIMETER = [
  [0, 0], [0, 1], [1, 1], [2, 1],
  [3, 1], [3, 0], [2, 0], [1, 0],
] as const;

function brailleGrid(cells: number, on: (x: number, y: number) => boolean): string {
  let out = '';
  for (let cell = 0; cell < cells; cell++) {
    let mask = 0;
    for (let r = 0; r < 4; r++) {
      for (let dc = 0; dc < 2; dc++) {
        if (on(cell * 2 + dc, r)) mask |= BRAILLE_BITS[r]![dc]!;
      }
    }
    out += String.fromCodePoint(0x2800 + mask);
  }
  return out;
}

// Inverted 8-dot Braille: one missing dot sweeps clockwise around the 2×4 perimeter (⣾⣷⣯⣟⡿⢿⣻⣽).
const antigravity = BRAILLE_PERIMETER.map(([r, c]) =>
  String.fromCodePoint(0x2800 + (0xff ^ BRAILLE_BITS[r]![c]!)));
const gear = [...'⡏⡗⡧⣇⣸⢼⢺⢹'];

const helix = Array.from({length: 16}, (_, f) => {
  const phase = (f / 16) * Math.PI * 2;
  return brailleGrid(4, (x, y) => {
    const angle = phase + x * (Math.PI / 4);
    const wave = Math.sin(angle) * 1.4;
    return y === Math.round(1.5 + wave) || y === Math.round(1.5 - wave);
  });
});

const brailleWave = Array.from({length: 16}, (_, f) => {
  const phase = (f / 16) * Math.PI * 2;
  return brailleGrid(4, (x, y) => y === Math.round(1.5 + Math.sin(phase - x * (Math.PI / 4)) * 1.4));
});

const cascade = Array.from({length: 12}, (_, f) =>
  brailleGrid(4, (x, y) => (x + y - f + 12) % 12 < 3));

const scanner = [
  '■▪····',
  '▪■▪···',
  '·▪■▪··',
  '··▪■▪·',
  '···▪■▪',
  '····▪■',
  '···▪■▪',
  '··▪■▪·',
  '·▪■▪··',
  '▪■▪···',
] as const;

export const spinnerPresets: readonly SpinnerPreset[] = [
  {id: 'orbit', label: 'Logox orbit', category: 'braille', intervalMs: ACTIVITY_FRAME_MS, frames: orbit},
  {id: 'pi', label: 'Pi braille', category: 'braille', intervalMs: 80, frames: dots},
  {id: 'antigravity', label: 'Antigravity', category: 'braille', intervalMs: 80, frames: antigravity},
  {id: 'gear', label: 'Mechanical', category: 'braille', intervalMs: 80, frames: gear},
  {id: 'helix', label: 'DNA helix', category: 'matrix', intervalMs: 80, frames: helix},
  {id: 'wave', label: 'Braille wave', category: 'matrix', intervalMs: 90, frames: brailleWave},
  {id: 'cascade', label: 'Cascade', category: 'matrix', intervalMs: 60, frames: cascade},
  {id: 'scanner', label: 'KITT rail', category: 'matrix', intervalMs: 70, frames: scanner},
];

/** The tide in front of `Waiting on …`: somebody else is working, this window rests. Slow on purpose, 3.2 s a wave. */
export const TIDE_FRAME_MS = 200, TIDE_COLS = 4;
export const tideFrame = (now: number): string => brailleWave[Math.floor(now / TIDE_FRAME_MS) % brailleWave.length]!;

export function spinnerFrame(preset: SpinnerPreset, now: number): string {
  const count = preset.frames.length;
  if (!count) return '·';
  const index = Math.floor(Math.max(0, now) / preset.intervalMs) % count;
  return preset.frames[index]!;
}

/** Round-end footer text (`✻ Worked for 3m 12s · 14:32`, `✻ Stopped after …`, `✻ Failed after …`). */
export function roundFooterText(status: 'completed' | 'cancelled' | 'failed', durationMs: number, finishedAt: number, now = Date.now()): string {
  const lead = status === 'failed' ? 'Failed after' : status === 'cancelled' ? 'Stopped after' : 'Worked for';
  return `✻ ${lead} ${formatElapsed(durationMs, 'spaced')} · ${formatFinishTime(finishedAt, now)}`;
}
