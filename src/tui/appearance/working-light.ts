/**
 * The light on whatever is working now. Classic sends a quick bright beam over the word and lets the mark blink from grey.
 * Retro Modern is moonlight: a wide soft gleam crosses at walking pace, then the row rests before the next one; the mark swells but never goes out.
 */
import {familyPart} from './family.js';

export interface WorkingLight {
  /** 0..1 at cell `offset` of a word of `cells`. */
  gleam(offset: number, cells: number, now: number): number;
  /** The gleam also makes the letter bold. */
  readonly bold: boolean;
  /** 0..1 between the quiet colour and the actor's, for the running mark. */
  breath(now: number): number;
  /** With motion off. */
  readonly still: number;
  /** A live line in an actor card: its first word, or the whole line in the quiet colour with the actor's colour passing through. */
  readonly wholeLine: boolean;
}

const classic: WorkingLight = {
  bold: true, still: 0.5, wholeLine: false,
  gleam(offset, cells, now) {
    const windowSize = 8, cycle = Math.max(cells + 14, 20), start = Math.floor(now / 60) % cycle - 7;
    if (offset < start || offset >= start + windowSize) return 0;
    const dist = Math.abs(offset - start - windowSize / 2) / (windowSize / 2);
    return Math.max(0, 1 - dist * dist);
  },
  breath: now => (1 - Math.sin(Math.floor(now / 200) * Math.PI / 5)) / 2,
};

/** Cells from the crest of the gleam to its edge, milliseconds it needs for one cell, the dark pause after it, and one breath. */
export const GLEAM_REACH = 6, GLEAM_CELL_MS = 90, GLEAM_REST_MS = 1200, BREATH_CYCLE_MS = 3200;
const moonlight: WorkingLight = {
  bold: false, still: 1, wholeLine: true,
  gleam(offset, cells, now) {
    const crossing = (cells + GLEAM_REACH * 2) * GLEAM_CELL_MS, crest = now % (crossing + GLEAM_REST_MS) / GLEAM_CELL_MS - GLEAM_REACH;
    const dist = Math.abs(offset - crest) / GLEAM_REACH;
    return dist >= 1 ? 0 : (1 + Math.cos(Math.PI * dist)) / 2;
  },
  breath: now => 0.55 + 0.45 * (1 - Math.cos(now / BREATH_CYCLE_MS * Math.PI * 2)) / 2,
};
export const workingLight = familyPart(classic, moonlight);
