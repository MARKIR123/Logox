/**
 * Weather over the start page's sea. The sea and its light stay what they are (`sea.ts`); weather only comes by. Most days are clear, one day has one weather
 * however often the page is opened, and it follows the season, never the person's place or how their work went.
 */
import type {MarkArt} from './mark.js';
import {chance} from './pixels.js';

export type Weather = 'clear' | 'rain' | 'snow' | 'aurora';
/** The weather of the local day `now` falls on. It always snows at Christmas; the northern lights are the rarest and keep to the dark half of the year. */
export function weatherAt(now: number): Weather {
  const date = new Date(now), month = date.getMonth() + 1, day = date.getDate();
  if (month === 12 && day >= 24 && day <= 26) return 'snow';
  const winter = month === 12 && day >= 10 || month <= 2, dark = month >= 10 || month <= 3, draw = chance(date.getFullYear() * 400 + month * 32 + day);
  if (winter && draw < 0.25) return 'snow';
  if (dark && draw >= 0.95) return 'aurora';
  return !winter && draw < 0.25 ? 'rain' : 'clear';
}

export interface WeatherPlan {
  readonly width: number; readonly height: number; readonly horizon: number; readonly day: boolean;
  readonly art: MarkArt; readonly markX: number; readonly markY: number;
  /** Edges of glass that catch what falls: half row `y`, from `x` on. */
  readonly ledges: readonly {readonly x: number; readonly y: number; readonly width: number}[];
}
/** One weather over one picture. Without motion the page asks for the same `time` again and again and passes no hand. */
export interface Falling {
  /** Paints over `pixels`, which hold the sea at the same `time` (ms). `since` is how long the page has been open, in ms; `hand` is where the pointer is, in half cells. */
  paint(pixels: Int32Array, time: number, since: number, hand?: {readonly x: number; readonly y: number}): void;
}

/** Which pixels belong to the name. The drawing still has the second O; the page shows the light in its place. */
export function nameMask({width, height, art, markX, markY}: WeatherPlan): Uint8Array {
  const mask = new Uint8Array(width * height);
  art.rows.forEach((line, y) => {
    for (let x = 0; x < line.length; x++) {
      const at = (markY + y) * width + markX + x;
      if (line[x] !== '.' && Math.abs(x - art.lightX) >= 9.5 * art.scale && markX + x >= 0 && markX + x < width && at >= 0 && at < mask.length) mask[at] = 1;
    }
  });
  return mask;
}
/** How much of the moon or the sun reaches a pixel, 0..1. */
export function lightOver({width, art, markX, markY}: WeatherPlan): (x: number, y: number) => number {
  const lightX = markX + art.lightX, lightY = markY + art.lightY, near = Math.min(30 * art.scale, width * 0.2);
  return (x, y) => 1 / (1 + ((x - lightX) ** 2 + ((y - lightY) ** 2) * 0.7) / (near * near));
}
/** The pointer as weather feels it: it comes and goes softly, and `clock` counts the seconds it has been watched. */
export class Hand {
  x = 0; y = 0;
  /** How much it is there, 0..1. */
  k = 0;
  clock = 0;
  private last: number | undefined;
  /** Seconds since the last frame. `there` says whether the hand counts where it is now. */
  follow(time: number, hand: {readonly x: number; readonly y: number} | undefined, there: boolean): number {
    const step = this.last === undefined || time < this.last ? 0 : (time - this.last) / 1000;
    this.last = time; this.clock += step;
    if (hand && this.k < 0.02) {this.x = hand.x; this.y = hand.y;}
    const near = 1 - Math.exp(-step / 0.07);
    if (hand) {this.x += (hand.x - this.x) * near; this.y += (hand.y - this.y) * near;}
    this.k += ((hand && there ? 1 : 0) - this.k) * (1 - Math.exp(-step / 0.25));
    return step;
  }
}
