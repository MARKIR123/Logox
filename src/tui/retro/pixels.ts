/** Arithmetic on packed RGB numbers, shared by the sea and the weather over it. */
export const mix = (a: number, b: number, k: number): number => {
  if (k <= 0 || a === b) return a;
  if (k >= 1) return b;
  const r = a >> 16 & 255, g = a >> 8 & 255, l = a & 255;
  return Math.round(r + ((b >> 16 & 255) - r) * k) << 16 | Math.round(g + ((b >> 8 & 255) - g) * k) << 8 | Math.round(l + ((b & 255) - l) * k);
};
/** Colours add like light, so a ring over blue never turns muddy. */
export const add = (under: number, c: number, k: number): number => {
  const one = (shift: number) => {const u = under >> shift & 255; return Math.round(255 - (255 - u) * (255 - (c >> shift & 255) * k) / 255);};
  return one(16) << 16 | one(8) << 8 | one(0);
};
export const ease = (x: number) => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
/** A number in 0..1 that only depends on what goes in. */
export const chance = (a: number, b = 0): number => {
  let h = Math.imul(a ^ 0x9E3779B9, 0x85EBCA6B) ^ Math.imul(b + 0x7F4A7C15, 0xC2B2AE35);
  h = Math.imul(h ^ h >>> 15, 0x2C1B3C6D); h = Math.imul(h ^ h >>> 12, 0x297A2D39);
  return ((h ^ h >>> 15) >>> 0) / 4294967296;
};
