import {WAKE_BROAD_EVENT, WAKE_NOT_BACKGROUND, WAKE_REFUSED_BROAD, WAKE_REFUSED_COMPILE, WAKE_REFUSED_EMPTY, WAKE_REFUSED_LONG, wakeEventText} from './prompt.js';

/** Longest `wake` pattern accepted. */
export const WAKE_PATTERN_MAX = 200;
/** Matches within this window of the first one become one event. */
export const WAKE_COALESCE_MS = 2_000;
/** Events one job may push; the last one says so. */
export const WAKE_MAX_EVENTS = 3;
/** More than `WAKE_RATE_LINES` matching lines within `WAKE_RATE_WINDOW_MS` turns pushing off. */
export const WAKE_RATE_LINES = 20;
export const WAKE_RATE_WINDOW_MS = 60_000;
/** One event shows at most this many distinct lines and characters. */
export const WAKE_EVENT_LINES = 10;
export const WAKE_EVENT_CHARS = 1_500;
const LINE_MATCH_LIMIT = 2_000;
const PARTIAL_LIMIT = 4_000;

/** Ordinary lines a useful pattern must not match; a pattern that matches `WAKE_BROAD_AT` of them is too broad. */
const ORDINARY_LINES = ['Epoch 3/10 loss=0.42', 'Compiling src/main.ts', 'GET /index.html 200 12ms', 'Step 120/5000', 'Downloading model.bin 45%'] as const;
const WAKE_BROAD_AT = 3;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** The static refusal for a `wake` value that cannot be used on this call, or undefined when it can. */
export function wakeProblem(pattern: string, background: boolean | undefined): string | undefined {
  if (!background) return WAKE_NOT_BACKGROUND;
  if (pattern.length > WAKE_PATTERN_MAX) return WAKE_REFUSED_LONG;
  let regex: RegExp;
  try {regex = new RegExp(pattern);} catch {return WAKE_REFUSED_COMPILE;}
  if (regex.test('')) return WAKE_REFUSED_EMPTY;
  if (ORDINARY_LINES.filter(line => regex.test(line)).length >= WAKE_BROAD_AT) return WAKE_REFUSED_BROAD;
  return undefined;
}

export type WakeState = 'watching' | 'exhausted' | 'broad' | 'stopped';
export interface WakeSummary {readonly pattern: string; readonly matches: number; readonly events: number; readonly state: WakeState}

/**
 * The wake watch of one background job: collects the output lines that match the actor's pattern and hands out few, bounded events.
 * Nothing else is ever pushed; the budget (events, rate) is code, not prose. Timers are the global ones, so tests may mock them.
 */
export class WakeWatch {
  private readonly regex: RegExp;
  private readonly partial = {stdout: '', stderr: ''};
  private window: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private times: number[] = [];
  private count = 0;
  private sent = 0;
  private current: WakeState = 'watching';
  constructor(readonly pattern: string, private readonly job: {readonly id: string; readonly logPath: string | undefined}, private readonly push: (text: string) => void) {
    this.regex = new RegExp(pattern);
  }
  summary(): WakeSummary {return {pattern: this.pattern, matches: this.count, events: this.sent, state: this.current};}
  /** Output of the job; partial lines wait for their newline. */
  feed(data: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    if (this.current !== 'watching') return;
    const parts = (this.partial[stream] + data.replace(ANSI, '')).split(/\r\n|\n|\r/);
    let rest = parts.pop() ?? '';
    if (rest.length > PARTIAL_LIMIT) {parts.push(rest); rest = '';}
    this.partial[stream] = rest;
    for (const line of parts) {if (this.current !== 'watching') break; this.line(line);}
  }
  /** The job ended: the last partial lines count and the open window goes out now. */
  end(): void {
    if (this.current === 'watching') {
      for (const stream of ['stdout', 'stderr'] as const) {const rest = this.partial[stream]; this.partial[stream] = ''; if (rest && this.current === 'watching') this.line(rest);}
      this.flush();
    }
    this.clear();
  }
  /** The job or its owner's task was stopped: nothing more is pushed. */
  stop(): void {
    this.window = [];
    this.clear();
    if (this.current === 'watching') this.current = 'stopped';
  }
  private clear(): void {if (this.timer) clearTimeout(this.timer); this.timer = undefined;}
  private line(raw: string): void {
    const line = raw.trim();
    if (!line || !this.regex.test(line.length > LINE_MATCH_LIMIT ? line.slice(0, LINE_MATCH_LIMIT) : line)) return;
    const now = Date.now();
    this.count++;
    this.times = this.times.filter(time => now - time < WAKE_RATE_WINDOW_MS);
    this.times.push(now);
    if (this.times.length > WAKE_RATE_LINES) {
      this.window = []; this.clear();
      this.current = 'broad'; this.sent++;
      this.push(WAKE_BROAD_EVENT(this.job.id));
      return;
    }
    this.window.push(line);
    this.timer ??= (() => {const timer = setTimeout(() => {this.timer = undefined; this.flush();}, WAKE_COALESCE_MS); timer.unref?.(); return timer;})();
  }
  private flush(): void {
    this.clear();
    if (!this.window.length || this.current !== 'watching') {this.window = []; return;}
    const lines = this.window; this.window = [];
    const groups = new Map<string, number>();
    for (const line of lines) groups.set(line, (groups.get(line) ?? 0) + 1);
    const shown: string[] = []; let shownLines = 0, chars = 0;
    for (const [text, n] of groups) {
      const row = (text.length > 300 ? text.slice(0, 299) + '…' : text) + (n > 1 ? ` ×${n}` : '');
      if (shown.length >= WAKE_EVENT_LINES || shown.length && chars + row.length > WAKE_EVENT_CHARS) break;
      shown.push(row); shownLines += n; chars += row.length + 1;
    }
    this.sent++;
    const last = this.sent >= WAKE_MAX_EVENTS;
    if (last) this.current = 'exhausted';
    this.push(wakeEventText({id: this.job.id, pattern: this.pattern, rows: shown, more: lines.length - shownLines, logPath: this.job.logPath, exhausted: last}));
  }
}
