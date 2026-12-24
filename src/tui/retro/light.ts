/**
 * The light in Retro Modern's conversation. Two lights, and neither draws a thing:
 *
 *   under the page   comes up from behind the composer. Every member has a place along it, as on a stage; where one works it rises a little and takes on
 *                    their colour. When the person sends a message it lifts into a soft arc once, for about three seconds. While the composer is glass,
 *                    the same light shows through it; as a solid slab it stands before the light.
 *   on the stage     lies around the first line of whoever speaks and goes with the words when they scroll. It is brighter while they are at it.
 *
 * With nobody at work both stand still, and the plane is not asked again.
 */
import {isLightTheme} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import type {SceneRow} from '../timeline/scene.js';
import type {LightRow, LightView, PlaneLight} from '../terminal/plane-light.js';
import type {ActorFact, StageFacts} from '../theater/director.js';
import {ease} from './pixels.js';

type Tone = readonly [at: number, width: number, ink: number, share: number];
interface Air {
  /** Colours by height, 0 at the lower edge and 1 at the edge of the arc; every one runs into the next. */
  readonly tones: readonly Tone[];
  readonly rest: number; readonly live: number; readonly peak: number;
  /** The line of light itself: its colour, strength, and height. */
  readonly rim: readonly [number, number, number];
  readonly person: number;
  /** How strongly a lamp shines at rest (the owner of the window, a member), and what work adds. */
  readonly own: number; readonly member: number; readonly work: number;
}
const NIGHT: Air = {tones: [[0, .40, 0xa9c4fa, .62], [.40, .32, 0x7d7be6, .34], [.76, .30, 0xc085d6, .30], [1.04, .26, 0xcfe2f2, .26], [1.38, .38, 0x4a82f2, .40]],
  rest: .10, live: .12, peak: .27, rim: [0xdbe6fb, 1.25, .055], person: 0xe8804e, own: .07, member: .12, work: .20};
const DAY: Air = {tones: [[0, .46, 0xffffff, .85], [.42, .34, 0xddd2fa, .50], [.78, .30, 0xfccfda, .50], [1.04, .26, 0xfff8e2, .52], [1.38, .36, 0xbdd7fc, .50]],
  rest: .38, live: .26, peak: .74, rim: [0xffffff, 1, .05], person: 0xf0986c, own: .12, member: .20, work: .34};
const TINT = .30, REACH = 2.6, FINE = 128;
/** Colour steps out of 255 that nobody can see. */
const SMALL = 1.5;
/** Places on the arc. Who joins later stands between them. */
const SEATS: Readonly<Record<string, number>> = {techne: .20, logox: .47, kalon: .72, aletheia: .885}, BETWEEN = [.335, .60, .08, .80];
/** How long a sent message moves the light. */
const SENT_MS = 3100, FRESH_MS = 3000;
const WORK_TICK = 100, SENT_TICK = 33;

const bell = (d: number, a: number) => Math.exp(-((d / a) ** 2));
const channels = (color: number) => [color >> 16, color >> 8 & 255, color & 255] as const;
const near = (color: number, r: number, g: number, b: number) =>
  Math.abs(r - (color >> 16)) < SMALL && Math.abs(g - (color >> 8 & 255)) < SMALL && Math.abs(b - (color & 255)) < SMALL;
/** The colour as a number. A cell keeps what it showed before, or goes on with its neighbour, while the difference cannot be seen: every change has to be sent. */
const settle = (r: number, g: number, b: number, before: number | undefined, beside: number | undefined): number =>
  before !== undefined && near(before, r, g, b) ? before : beside !== undefined && near(beside, r, g, b) ? beside : Math.round(r) << 16 | Math.round(g) << 8 | Math.round(b);
const pack = (color: string) => Number.parseInt(color.slice(1), 16);
/** How hard somebody works, for the light: writing more than thinking, waiting not at all. */
export function forceOf(fact: ActorFact | undefined): number {
  if (fact?.status !== 'running' || fact.asking) return 0;
  const label = fact.label ?? '';
  return /^(?:Writing|Replying|Editing)/.test(label) || fact.tool === 'write' ? .62 : /^Thinking/.test(label) ? .30 : label ? .5 : .22;
}

interface Voice {readonly seat: number; readonly ink: readonly [number, number, number]; force: number; news: string; kick: number; swell: number; level: number}
interface Lamp {readonly from: number; to: number; readonly mark: NonNullable<SceneRow['lamp']>; readonly id: string; readonly time: number | undefined}
interface Scene {readonly facts: StageFacts; /** Whose window it is. */ readonly owner: string; readonly width: number;
  /** Rows from the top of the screen to the foot of the composer, where the light comes from; the columns the composer has; the row of its edge. */
  readonly foot?: number; readonly span?: number; readonly edge?: number | undefined}

export class TimelineLight {
  private readonly voices = new Map<string, Voice>();
  private owner = '';
  /** The clock of the picture on screen; new words between two ticks do not move the light. */
  private at = -Infinity;
  private lift: {readonly id: string; readonly since: number} | undefined;
  private theme = '';
  private air: Air = NIGHT;
  private low: {readonly key: string; readonly size: string; readonly rows: readonly (Uint32Array | undefined)[]; readonly below: readonly Uint32Array[]} | undefined;
  /** Rows under lamps, by what lights them: a row that scrolls keeps its light. */
  private lit = new Map<string, {readonly from: Uint32Array | undefined; readonly row: LightRow}>();

  /** What the session is doing now. The answer is a new light for the plane, so it draws one frame. */
  over({facts, owner, width, foot, span = width, edge}: Scene): PlaneLight {
    this.owner = owner;
    let extra = 0;
    const present = new Set<string>();
    for (const {id, color} of facts.roster) {
      const seat = SEATS[id] ?? BETWEEN[extra++ % BETWEEN.length]!, force = forceOf(facts.actors[id]), news = facts.actors[id]?.label ?? '', known = this.voices.get(id);
      present.add(id);
      const ink = lampInk(color);
      if (!known) {this.voices.set(id, {seat, ink, force, news, kick: 0, swell: 0, level: 0}); continue;}
      if (force > .4 && news !== known.news) known.kick = Math.max(known.kick, .38);
      this.voices.set(id, {...known, seat, ink, force, news});
    }
    for (const id of this.voices.keys()) if (!present.has(id)) this.voices.delete(id);
    return {width, span: Math.max(span, width), edge, paint: view => this.paint(view, view.still ? Math.max(span, width) : width, Math.max(foot ?? 0, view.height), Math.max(span, width))};
  }

  private paint(view: LightView, width: number, foot: number, span: number) {
    const {now, rows, height} = view, light = isLightTheme(), theme = palette.bg + light;
    if (theme !== this.theme) {this.theme = theme; this.air = light ? DAY : NIGHT; this.low = undefined; this.lit.clear();}
    const lamps: Lamp[] = [];
    for (let y = 0; y < height; y++) {
      const row = rows[y] as SceneRow | undefined, mark = row?.lamp, last = lamps.at(-1);
      if (!mark) continue;
      // A person's message is lit as a whole, everybody else at their first line, which may have left the screen.
      if (last && last.id === row.messageId && last.mark.who === mark.who) {if (mark.who === 'user') last.to = y;}
      else lamps.push({from: mark.who === 'user' ? y : y - mark.at, to: mark.who === 'user' ? y : y - mark.at, mark, id: row.messageId, time: row.marginTarget?.kind === 'user' ? row.marginTarget.time : undefined});
    }
    const said = lamps.findLast(lamp => lamp.mark.who === 'user');
    const {still} = view;
    if (!view.motion) this.lift = undefined;
    else if (!still && said && view.atEnd && said.id !== this.lift?.id && said.time !== undefined && now - said.time < FRESH_MS) this.lift = {id: said.id, since: now};
    if (view.words) {const voice = this.voices.get(this.owner); if (voice) voice.kick = .75;}
    const sending = !still && this.lift && now - this.lift.since < SENT_MS, tick = sending ? SENT_TICK : WORK_TICK;
    if (!still && (!view.motion || now - this.at >= tick - 4 || now < this.at)) {this.step(view.motion, now - this.at); this.at = now;}
    const working = !still && [...this.voices.values()].some(voice => voice.force || voice.level);
    const sent = sending ? (this.at - this.lift!.since) / 1000 : -1;
    const low = this.under(width, height, foot, span, sent, working, view.motion ? this.at / 1000 : 0);

    // The newest words of the window's owner are the ones being written, unless the person has spoken since.
    const latest = view.atEnd && !still ? lamps.findLast(lamp => lamp.mark.who === 'user' || lamp.mark.who === this.owner && !lamp.mark.member) : undefined;
    // Glass gives a member's words more colour than any lamp would, and would make a second one of the lamp.
    const shine = (still ? lamps.filter(lamp => lamp.mark.who === 'user') : lamps).map(lamp => {
      const {mark} = lamp, {air} = this;
      if (mark.who === 'user') {
        const fresh = lamp.id === this.lift?.id && sent >= 0 ? 1 + .7 * (1 - ease(sent / 2.2)) : 1;
        return {lamp, ink: channels(air.person), share: .27 * fresh, reach: .55, edge: 1.3, fall: 2.1};
      }
      const live = !still && (mark.member ? mark.live : lamp === latest) ? this.voices.get(mark.who)?.level ?? 0 : 0;
      return {lamp, ink: this.voices.get(mark.who)?.ink ?? lampInk(mark.color), share: (mark.member ? air.member : air.own) + air.work * live, reach: .30 + .16 * live, edge: 1.6, fall: mark.member ? 4 : 2.6};
    });
    const lit = this.lit, next: typeof lit = new Map();
    const result = Array.from({length: height}, (_, y): LightRow | undefined => {
      const from = still ? undefined : low.rows[y], ground = (rows[y] as SceneRow | undefined)?.lamp?.ground;
      const lamps = shine.filter(({lamp, fall}) => y >= lamp.from - 2 && y <= lamp.to + Math.ceil(fall * 1.1) + 1);
      if (!from && !lamps.length) return undefined;
      const key = (from ? y : '') + ':' + width + lamps.map(({lamp, share, ink}) => `${y - lamp.from},${y - lamp.to},${share.toFixed(4)},${ink}`).join('|') + (ground ?? '');
      const known = next.get(key) ?? lit.get(key);
      const row = known && known.from === from ? known : {from, row: {ink: lamps.length ? this.lamps(from, lamps, y, width) : from!, ground}};
      next.set(key, row);
      return row.row;
    });
    this.lit = next;
    return {rows: result, below: low.below, ...(still ? {under: low.rows} : {}), busy: !view.motion ? undefined : sending ? SENT_TICK : working ? WORK_TICK : undefined};
  }

  /** Quick to swell, slow to sink, and smoothed once more so that no step can be seen. */
  private step(motion: boolean, passed: number): void {
    const steps = Math.min(200, Math.max(0, passed / 50)), toward = (rate: number) => 1 - (1 - rate) ** steps;
    for (const voice of this.voices.values()) {
      if (!motion) {voice.kick = 0; voice.level = voice.swell = voice.force; continue;}
      voice.kick *= .9 ** steps;
      const aim = Math.min(1, voice.force + voice.kick);
      voice.swell += (aim - voice.swell) * toward(aim > voice.swell ? .16 : .055);
      voice.level += (voice.swell - voice.level) * toward(.28);
      if (!voice.force && voice.level < .006) voice.kick = voice.swell = voice.level = 0;
    }
  }

  /** The light from under the page. `sent`: seconds since the person sent something, below 0 when that is over. */
  private under(width: number, height: number, foot: number, span: number, sent: number, working: boolean, time: number) {
    const key = sent < 0 && !working ? 'rest' : `${sent}:${this.at}`, size = `${width}:${height}:${foot}:${span}`, known = this.low;
    if (known && known.key === key && known.size === size) return known;
    const {air} = this, H = foot * 2, page = channels(pack(palette.bg)), base = pack(palette.bg);
    const back = ease((sent - .75) / 2.3), lift = sent < 0 ? 0 : ease(sent / 1.05) * (1 - back), glow = sent < 0 ? 0 : ease(sent / .7) * (1 - back);
    const voices = [...this.voices.values()].filter(voice => voice.level > 0);
    const columns = Array.from({length: span}, (_, x) => {
      // Beside the conversation, where only the composer goes on, the light runs out.
      const at = (x + .5) / width, p = Math.min(1, at), u = Math.abs(p - .5) * 2, breath = .84 + .16 * Math.sin(p * 9 - time * .9);
      let top = Math.sqrt(Math.max(0, 1 - (u / 1.22) ** 2)) * (.19 + .30 * lift), live = 0;
      const who: [ink: Voice['ink'], share: number][] = [];
      for (const voice of voices) {
        const g = bell(p - voice.seat, .17) * voice.level;
        live += g; top += .075 * g * breath * (1 - .8 * lift);
        if (g > .02) who.push([voice.ink, g]);
      }
      return {top: top * H, who, k: (air.rest + air.live * Math.min(1.1, live) * (1 - .7 * glow) + (air.peak - air.rest) * glow) * (1 - .55 * ease((u - .3) / .7)) * (1 - ease((at - 1) / .45))};
    });
    const {weights, tint} = tables(air), rim = channels(air.rim[0]), inks = air.tones.map(([, , ink]) => channels(ink)), tones = inks.length;
    /** One line of `count` half cells into `out` from `start` on; false when nothing of it is lit. */
    const line = (y: number, out: Uint32Array, start: number, count: number, before?: Uint32Array): boolean => {
      const close = Math.exp(-(H - y) / (H * air.rim[2] * (1 + .8 * lift)));
      let any = false;
      for (let x = 0; x < count; x++) {
        const {top, k, who} = columns[x]!, v = (H - y) / top;
        if (!(v < REACH)) {out[start + x] = base; continue;}
        let r = page[0], g = page[1], b = page[2], share = 0;
        const at = v * FINE | 0;
        for (let i = 0; i < tones; i++) {
          share = k * weights[i]![at]!;
          if (!share) continue;
          const ink = inks[i]!; r += (ink[0] - r) * share; g += (ink[1] - g) * share; b += (ink[2] - b) * share;
        }
        share = Math.min(.6, k * air.rim[1]) * close;
        r += (rim[0] - r) * share; g += (rim[1] - g) * share; b += (rim[2] - b) * share;
        for (let i = 0; i < who.length; i++) {
          const ink = who[i]![0]; share = TINT * k * who[i]![1] * tint[at]!;
          r += (ink[0] - r) * share; g += (ink[1] - g) * share; b += (ink[2] - b) * share;
        }
        const color = settle(r, g, b, before?.[start + x], x ? out[start + x - 1] : undefined);
        out[start + x] = color;
        if (color !== base) any = true;
      }
      return any;
    };
    const rows: (Uint32Array | undefined)[] = new Array(height).fill(undefined), last = key !== 'rest' && known?.size === size ? known : undefined;
    const below = Array.from({length: foot - height}, (_, i) => {
      const row = new Uint32Array(span * 2), y = height + i;
      line(y * 2, row, 0, span, last?.below[i]); line(y * 2 + 1, row, span, span, last?.below[i]);
      return row;
    });
    for (let y = height - 1; y >= 0; y--) {
      const row = new Uint32Array(width * 2), upper = line(y * 2, row, 0, width, last?.rows[y]), lower = line(y * 2 + 1, row, width, width, last?.rows[y]);
      if (!upper && !lower) break;
      rows[y] = row;
    }
    return this.low = {key, size, rows, below};
  }

  /** Stage light on one row, over what comes from below. */
  private lamps(from: Uint32Array | undefined, near: readonly {readonly lamp: Lamp; readonly ink: Voice['ink']; readonly share: number; readonly reach: number; readonly edge: number; readonly fall: number}[], y: number, width: number): Uint32Array {
    const row = new Uint32Array(width * 2), base = pack(palette.bg);
    const beams = near.map(({reach, edge}) => beam(width, reach, edge));
    for (let half = 0; half < 2; half++) {
      const at = y * 2 + half + .5;
      const down = near.map(({lamp, share, fall}) => {
        const above = at - (lamp.from * 2 + 1), below = at - (lamp.to * 2 + 1);
        return share * (above < 0 ? bell(above, 1.5) : below > 0 ? bell(below, fall) : 1);
      });
      for (let x = 0; x < width; x++) {
        const under = from?.[half * width + x] ?? base;
        let r = under >> 16, g = under >> 8 & 255, b = under & 255;
        for (let i = 0; i < near.length; i++) {
          const share = down[i]! * beams[i]![x]!;
          if (share < .002) continue;
          const {ink} = near[i]!;
          r += (ink[0] - r) * share; g += (ink[1] - g) * share; b += (ink[2] - b) * share;
        }
        row[half * width + x] = settle(r, g, b, undefined, x ? row[half * width + x - 1] : undefined);
      }
    }
    return row;
  }
}

/** A member's colour as light: by day it is laid on white. */
function lampInk(color: string): Voice['ink'] {
  const [r, g, b] = channels(pack(color));
  if (!isLightTheme()) return [r, g, b];
  const pale = (value: number) => Math.round(value + (255 - value) * .35);
  return [pale(r), pale(g), pale(b)];
}

const beams = new Map<string, Float32Array>();
/** How a lamp's light thins out to the right. */
function beam(width: number, reach: number, edge: number): Float32Array {
  const step = Math.round(reach * 200) / 200, key = width + ':' + step + ':' + edge;
  let known = beams.get(key);
  if (!known) {
    if (beams.size > 256) beams.clear();
    beams.set(key, known = Float32Array.from({length: width}, (_, x) => Math.exp(-((x / (width * step)) ** 2) * edge)));
  }
  return known;
}

const tabled = new Map<Air, {readonly weights: readonly Float32Array[]; readonly tint: Float32Array}>();
/** The bells of the tones by height, once per theme. */
function tables(air: Air) {
  let known = tabled.get(air);
  if (!known) {
    const heights = Array.from({length: Math.ceil(REACH * FINE) + 1}, (_, i) => (i + .5) / FINE);
    known = {
      weights: air.tones.map(([at, wide, , share]) => Float32Array.from(heights, v => {const g = v < at && !at ? 1 : bell(v - at, wide * (v > at ? 1.25 : 1)); return g > .008 ? share * g : 0;})),
      tint: Float32Array.from(heights, v => bell(v - .35, .62)),
    };
    tabled.set(air, known);
  }
  return known;
}
