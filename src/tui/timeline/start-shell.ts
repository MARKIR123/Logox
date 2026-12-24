import type {Message} from '../../runtime/contracts.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {safeText} from '../terminal/text.js';

/** Arrival evidence already available to the host, newest first. No history access here. */
export interface StartRecent {
  readonly sessionId: string;
  readonly title: string;
  readonly status: string;
  readonly when: string;
}
export interface StartModel {
  readonly title?: string | undefined;
  readonly info: readonly string[];
  readonly details?: readonly string[] | undefined;
  readonly version?: string | undefined;
  readonly recent: readonly StartRecent[];
  /** Said to the person by name on a page without sessions. */
  readonly greeting?: string | undefined;
}
export interface StartPaint {
  readonly width: number;
  readonly height: number;
  readonly pointer: {readonly x: number; readonly y: number} | null;
  /** Plane clock, in milliseconds since epoch. */
  readonly now: number;
  readonly motion: boolean;
  /** The session the person chose, by hand or key. One that is not on the page gives way to the first that is; `null` once something is typed, when Enter sends it. */
  readonly pick?: string | null | undefined;
  /** Another sheet lies over the page: only the picture and the name are drawn. */
  readonly bare?: boolean | undefined;
}
/** Zero-based cells relative to the start area, x1 exclusive. */
export interface StartHit {readonly x0: number; readonly x1: number; readonly y: number; /** `null` opens the list of all sessions. */ readonly sessionId: string | null}
/** Optional lossless shortcut for undecorated rows. A snapshot, never the painter's scratch buffer.
 * Plain segment arrays (even ones mutated in place) are always read by value. */
export interface StartRaster {
  readonly pixels: Int32Array; // two rows of packed RGB per terminal row
  readonly width: number;
  readonly plain: Uint8Array; // 1 only for rows of bare pixels, without text or glass
}
export interface StartFrame {
  readonly lines: readonly (readonly SideSegment[])[] & {readonly raster?: StartRaster};
  readonly hits?: readonly StartHit[];
  /** Request another plane tick. No shell timers or React state. */
  readonly busy?: boolean;
}
/** The session that is lit and that Enter opens: the chosen one while it is on the page, else the first that is. */
export const startChoice = (shown: readonly string[], pick: string | undefined): string | undefined => pick !== undefined && shown.includes(pick) ? pick : shown[0];
export type StartShell = (model: StartModel, paint: StartPaint) => StartFrame | undefined;

/** The hour of the person's own clock; the name only when they gave one. */
export function greetingAt(now: Date, name?: string): string {
  const hour = now.getHours(), part = hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 18 ? 'afternoon' : 'evening';
  return 'Good ' + part + (name ? ', ' + safeText(name) : '') + '.';
}
const label = (value: string) => safeText(value).replace(/[\t\r\n]+/g, ' ');
export function startModel(welcome: Pick<Message, 'systemTitle' | 'text'>, version?: string, recent: readonly StartRecent[] = [], greeting?: string): StartModel {
  const raw = safeText(welcome.text).replace(/\t/g, '  ');
  const splitAt = raw.indexOf('\n\n');
  return {title: welcome.systemTitle, version, greeting,
    info: (splitAt >= 0 ? raw.slice(0, splitAt) : raw).split('\n'),
    details: splitAt >= 0 ? raw.slice(splitAt + 2).split('\n') : undefined,
    recent: recent.slice(0, 3).map(({sessionId, title, status, when}) => ({sessionId, title: label(title), status: label(status), when: label(when)}))};
}

export interface StartSurface {
  readonly lines: StartFrame['lines'];
  readonly animate: (now: number, motion: boolean) => {readonly lines: StartFrame['lines']; readonly busy: boolean};
  /** Its picture is moving, not only allowed to: there is none on a page of plain words or without motion. */
  readonly moves?: boolean;
  /** The page itself offers the list of all sessions. */
  readonly browses?: boolean;
  /** The sessions on the page, from top to bottom. Arrows and Enter go by these, so they never reach a row that is not shown. */
  readonly sessions: readonly string[];
  readonly hitAt: (x: number, y: number) => string | null | undefined;
}

/** A surface lasts for one set of bounds and facts. Its hit map follows the last painted frame.
 * The terminal owns wakeups, focus and changed-line encoding. An idle surface costs no ticks.
 * `active`: its rows take clicks. `moves`: its picture goes on, which it also does while a draft has taken the keys. */
export function startSurface(shell: StartShell, model: StartModel, paint: StartPaint, active: boolean, moves = active): StartSurface | undefined {
  if (paint.width < 1 || paint.height < 1) return undefined;
  const enabled = moves && paint.motion;
  const initial = shell(model, {...paint, motion: enabled});
  if (!initial) return undefined;
  let frame = initial, moving = enabled, last = paint.now;
  return {
    lines: initial.lines,
    sessions: (initial.hits ?? []).flatMap(hit => hit.sessionId !== null && model.recent.some(item => item.sessionId === hit.sessionId) ? [hit.sessionId] : []),
    moves: enabled && !!initial.busy,
    browses: !!initial.hits?.some(hit => hit.sessionId === null),
    animate(now, motion) {
      const run = enabled && motion;
      if (run !== moving || (run && frame.busy && now !== last)) {
        frame = shell(model, {...paint, now, motion: run}) ?? {lines: initial.lines};
        moving = run;
        last = now;
      }
      return {lines: frame.lines, busy: run && !!frame.busy};
    },
    hitAt(x, y) {
      if (!active || x < 0 || y < 0 || x >= paint.width || y >= paint.height || y >= frame.lines.length) return undefined;
      const hit = frame.hits?.find(item => item.y === y && item.x0 <= x && x < item.x1);
      return hit?.sessionId === null ? null : hit && model.recent.some(item => item.sessionId === hit.sessionId) ? hit.sessionId : undefined;
    },
  };
}
