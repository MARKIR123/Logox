// Shared tactile specular lighting math for hairlines and sculpted brand art.
// Depends only on neutral theme tokens (`palette`, `mixHex`); zero hardcoded colour literals.
import {mixHex, palette} from './theme.js';

const HEX = /^#[0-9a-f]{6}$/i;
const isHex = (value: string): boolean => HEX.test(value);

/** Ten-cell smooth nonlinear radial falloff weights from nearest to farthest. */
export const HALO_WEIGHTS = [1.00, 0.88, 0.75, 0.61, 0.48, 0.36, 0.25, 0.16, 0.09, 0.04] as const;

/** Default side falloff span (in cells) for tactile specular tab dividers. */
export const TAB_SPECULAR_SPREAD = 7;

/** Secondary specular intensity cast beneath a hovered inactive tab. */
export const TAB_HOVER_INTENSITY = 0.5;

/** Tab rail glide and hover fade duration (matches `NAV_FADE_MS` for unified L3 cadence). */
export const TAB_GLIDE_MS = 180;

/** Frame tick interval for smooth gliding tab rail transitions. */
export const TAB_GLIDE_TICK_MS = 16;

/** Smooth cubic ease-out in `[0, 1]` (starts responsive, settles softly into place). */
export const easeOutCubic = (t: number): number => {
  const c = Math.max(0, Math.min(1, t));
  return 1 - (1 - c) ** 3;
};

/** Relative luminance in [0, 1] of a 6-digit hex colour. */
export function hexLuminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const channel = (byte: number) => {
    const s = byte / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((value >> 16) & 255) + 0.7152 * channel((value >> 8) & 255) + 0.0722 * channel(value & 255);
}

/** True when the active theme sits on a light canvas (e.g. `antigravity-light`). */
export function isLightTheme(): boolean {
  return isHex(palette.bg) && hexLuminance(palette.bg) > 0.5;
}

/**
 * Continuous nonlinear specular falloff weight at cell distance `distance` (supports fractional distances
 * during sub-cell tab gliding while matching exact `HALO_WEIGHTS` at integer steps).
 */
export function specularFalloff(distance: number, spread: number = HALO_WEIGHTS.length): number {
  if (distance <= 0) return 1;
  if (spread <= 0 || distance >= spread + 1) return 0;
  if (distance <= 1) return HALO_WEIGHTS[0];
  const maxIndex = HALO_WEIGHTS.length - 1;
  if (distance > spread) {
    // Feather fractional distances between `spread` and `spread + 1` smoothly to zero.
    return HALO_WEIGHTS[maxIndex]! * (1 - (distance - spread));
  }
  const pos = ((distance - 1) / Math.max(1, spread - 1)) * maxIndex;
  const low = Math.floor(pos), high = Math.min(maxIndex, low + 1);
  return HALO_WEIGHTS[low]! + (HALO_WEIGHTS[high]! - HALO_WEIGHTS[low]!) * (pos - low);
}

/**
 * Actor-colored radial specular bleed on one hairline cell: luminous specular crest near the light source,
 * tapering through the pure accent hue into `ruleColor` without bleaching into pure white.
 */
export function haloColor(color: string, ruleColor: string, weight: number, glow: number): string {
  const t = Math.max(0, Math.min(1, weight * glow));
  if (!isHex(color) || !isHex(ruleColor)) return t > 0.5 ? color : ruleColor;
  const peak = mixHex(palette.strong, color, 0.38);
  const body = mixHex(color, ruleColor, Math.min(1, t * 1.6));
  return mixHex(peak, body, t);
}

export interface RuleLight {
  /** Half-open local column span `[x0, x1)` of the lit control on or above the rule (may be fractional mid-glide). */
  readonly x0: number;
  readonly x1: number;
  /** Peak intensity in `(0, 1]` (1 for an active tab, `TAB_HOVER_INTENSITY` for a hovered inactive tab). */
  readonly intensity?: number;
}
export interface LitRuleSegment {text: string; readonly color: string}

export interface SlidingLightState {
  readonly fromX0: number;
  readonly fromX1: number;
  readonly toX0: number;
  readonly toX1: number;
  readonly fromIntensity: number;
  readonly toIntensity: number;
  readonly since: number;
}
export interface SlidingTabLightsState {
  readonly active?: SlidingLightState | undefined;
  readonly hover?: SlidingLightState | undefined;
}
export interface SlidingTabLightsStep {
  readonly state: SlidingTabLightsState;
  readonly lights: readonly RuleLight[];
  readonly busy: boolean;
}

/** Pure cubic ease-out interpolation between two rule light spans at normalized progress `t` in `[0, 1]`. */
export function interpolateRuleLight(from: RuleLight, to: RuleLight, t: number): RuleLight {
  const eased = easeOutCubic(t);
  return {
    x0: from.x0 + (to.x0 - from.x0) * eased,
    x1: from.x1 + (to.x1 - from.x1) * eased,
    intensity: (from.intensity ?? 1) + ((to.intensity ?? 1) - (from.intensity ?? 1)) * eased,
  };
}

function stepSingleLight(
  prev: SlidingLightState | undefined,
  target: RuleLight | undefined,
  now: number,
  motion: boolean,
  durationMs: number,
): {readonly state?: SlidingLightState; readonly light?: RuleLight; readonly busy: boolean} {
  const targetI = target ? Math.max(0, Math.min(1, target.intensity ?? 1)) : 0;
  // First mount or reduced motion: snap immediately with zero timers.
  if (!motion || durationMs <= 0) {
    if (!target || targetI <= 0.005) return {busy: false};
    const snapped: SlidingLightState = {
      fromX0: target.x0, fromX1: target.x1, toX0: target.x0, toX1: target.x1,
      fromIntensity: targetI, toIntensity: targetI, since: -Infinity,
    };
    return {state: snapped, light: {x0: target.x0, x1: target.x1, intensity: targetI}, busy: false};
  }
  if (!prev) {
    if (!target || targetI <= 0.005) return {busy: false};
    // Initial active light snaps on mount; a newly entered hover light (intensity < 1) fades in smoothly.
    if (targetI >= 0.995) {
      const snapped: SlidingLightState = {
        fromX0: target.x0, fromX1: target.x1, toX0: target.x0, toX1: target.x1,
        fromIntensity: targetI, toIntensity: targetI, since: -Infinity,
      };
      return {state: snapped, light: {x0: target.x0, x1: target.x1, intensity: targetI}, busy: false};
    }
    const entering: SlidingLightState = {
      fromX0: target.x0, fromX1: target.x1, toX0: target.x0, toX1: target.x1,
      fromIntensity: 0, toIntensity: targetI, since: now,
    };
    return {state: entering, busy: true};
  }

  const raw = prev.since === -Infinity ? 1 : (now - prev.since) / durationMs;
  const eased = easeOutCubic(raw);
  const curX0 = prev.fromX0 + (prev.toX0 - prev.fromX0) * eased;
  const curX1 = prev.fromX1 + (prev.toX1 - prev.fromX1) * eased;
  const curI = prev.fromIntensity + (prev.toIntensity - prev.fromIntensity) * eased;

  if (target && targetI > 0.005) {
    if (prev.toX0 !== target.x0 || prev.toX1 !== target.x1 || Math.abs(prev.toIntensity - targetI) > 0.001) {
      // If previously invisible, fade in directly at the new target instead of ghost-sliding from an old tab.
      const startX0 = curI <= 0.005 ? target.x0 : curX0;
      const startX1 = curI <= 0.005 ? target.x1 : curX1;
      const next: SlidingLightState = {
        fromX0: startX0, fromX1: startX1, toX0: target.x0, toX1: target.x1,
        fromIntensity: curI, toIntensity: targetI, since: now,
      };
      return {
        state: next,
        ...(curI > 0.005 ? {light: {x0: startX0, x1: startX1, intensity: curI}} : {}),
        busy: true,
      };
    }
  } else if (prev.toIntensity > 0.005) {
    const fading: SlidingLightState = {
      fromX0: curX0, fromX1: curX1, toX0: curX0, toX1: curX1,
      fromIntensity: curI, toIntensity: 0, since: now,
    };
    return {
      state: fading,
      ...(curI > 0.005 ? {light: {x0: curX0, x1: curX1, intensity: curI}} : {}),
      busy: curI > 0.005,
    };
  }

  if (raw >= 1) {
    if (prev.toIntensity <= 0.005) return {busy: false};
    const settled: SlidingLightState = {
      fromX0: prev.toX0, fromX1: prev.toX1, toX0: prev.toX0, toX1: prev.toX1,
      fromIntensity: prev.toIntensity, toIntensity: prev.toIntensity, since: -Infinity,
    };
    return {state: settled, light: {x0: prev.toX0, x1: prev.toX1, intensity: prev.toIntensity}, busy: false};
  }
  return {
    state: prev,
    ...(curI > 0.005 ? {light: {x0: curX0, x1: curX1, intensity: curI}} : {}),
    busy: true,
  };
}

/**
 * Pure transition step for gliding tab lights: smoothly glides the active tab's `[x0, x1)` span
 * and fades/glides any secondary hovered tab light over `durationMs` (180 ms cubic ease-out).
 */
export function stepSlidingTabLights(
  previous: SlidingTabLightsState | undefined,
  targets: readonly RuleLight[] | undefined,
  now: number,
  motion: boolean,
  durationMs: number = TAB_GLIDE_MS,
): SlidingTabLightsStep {
  const list = targets ?? [];
  const activeTarget = list[0];
  const hoverTarget = list[1];
  const active = stepSingleLight(previous?.active, activeTarget, now, motion, durationMs);
  const hover = stepSingleLight(previous?.hover, hoverTarget, now, motion, durationMs);
  const lights: RuleLight[] = [];
  if (active.light) lights.push(active.light);
  if (hover.light) lights.push(hover.light);
  return {
    state: {
      ...(active.state ? {active: active.state} : {}),
      ...(hover.state ? {hover: hover.state} : {}),
    },
    lights,
    busy: active.busy || hover.busy,
  };
}

/**
 * Renders a horizontal hairline (`─`) of `width` cells illuminated by one or more specular light spans.
 * Directly beneath each span `[x0, x1)`, a gentle bevel dome crests at center (`1.00` tapering to `0.82` at edges),
 * then falls off smoothly over `spread` cells on both sides through `haloColor` into `baseColor`.
 */
export function litRuleSegments(input: {
  readonly width: number;
  readonly color: string;
  readonly baseColor?: string;
  readonly lights: readonly RuleLight[];
  readonly spread?: number;
  readonly glyph?: string;
}): LitRuleSegment[] {
  const width = Math.max(0, input.width);
  if (width === 0) return [];
  const baseColor = input.baseColor ?? palette.line;
  const glyph = input.glyph ?? '─';
  const spread = input.spread ?? TAB_SPECULAR_SPREAD;
  const activeLights = input.lights.filter(light => light.x1 > light.x0 && (light.intensity ?? 1) > 0);
  if (!activeLights.length || !isHex(input.color) || !isHex(baseColor)) {
    return [{text: glyph.repeat(width), color: baseColor}];
  }
  const out: LitRuleSegment[] = [];
  for (let col = 0; col < width; col++) {
    let best = 0;
    for (const light of activeLights) {
      const intensity = Math.max(0, Math.min(1, light.intensity ?? 1));
      const leftEdge = light.x0;
      const rightEdge = Math.max(leftEdge, light.x1 - 1);
      let local = 0;
      if (col >= leftEdge && col <= rightEdge) {
        const span = Math.max(1, light.x1 - light.x0);
        const center = (leftEdge + rightEdge) / 2;
        const norm = span <= 1 ? 0 : Math.abs(col - center) / (span / 2);
        local = 0.82 + 0.18 * Math.cos(Math.min(1, norm) * (Math.PI / 2));
      } else {
        const distance = col < leftEdge ? leftEdge - col : col - rightEdge;
        local = 0.82 * specularFalloff(distance, spread);
      }
      const contribution = local * intensity;
      if (contribution > best) best = contribution;
    }
    const cellColor = best > 0 ? haloColor(input.color, baseColor, best, 1) : baseColor;
    const prev = out.at(-1);
    if (prev && prev.color === cellColor) prev.text += glyph;
    else out.push({text: glyph, color: cellColor});
  }
  return out;
}

/**
 * Theme-aware 3D pixel-bevel + axial key-light shading on a hex base colour.
 * - `bevel` in `[-1.4, +1.4]`: positive on top/left exposed rims catching the key light, negative on bottom/right shadow rims, `0` on interior body.
 * - `axial` in `[-1, +1]`: global top-left (`+1`) to bottom-right (`-1`) illumination gradient across the artwork.
 * Keeps unmistakable sculpted relief on dark themes (recessing shadow edges toward `palette.bg`) and crisp contrast on light themes.
 */
export function bevelLightColor(baseColor: string, bevel: number, axial = 0): string {
  if (!isHex(baseColor)) return baseColor;
  const b = Math.max(-1.42, Math.min(1.42, bevel));
  const a = Math.max(-1, Math.min(1, axial));
  const lightCanvas = isLightTheme();
  if (!lightCanvas) {
    const crest = palette.strong;
    const shadow = palette.bg;
    if (b > 0.2) {
      const strength = Math.min(0.62, 0.42 + b * 0.14 + Math.max(0, a) * 0.12);
      return mixHex(crest, baseColor, strength);
    }
    if (b < -0.2) {
      const strength = Math.min(0.56, 0.36 + (-b) * 0.12 + Math.max(0, -a) * 0.12);
      return mixHex(shadow, baseColor, strength);
    }
    return a >= 0 ? mixHex(crest, baseColor, a * 0.26) : mixHex(shadow, baseColor, (-a) * 0.30);
  }
  const darkInk = hexLuminance(baseColor) < 0.08;
  if (b > 0.2) {
    const target = darkInk ? palette.muted : palette.bg;
    const strength = Math.min(darkInk ? 0.64 : 0.38, (darkInk ? 0.48 : 0.26) + b * 0.10 + Math.max(0, a) * 0.08);
    return mixHex(target, baseColor, strength);
  }
  if (b < -0.2) {
    const strength = Math.min(0.56, 0.38 + (-b) * 0.12 + Math.max(0, -a) * 0.10);
    return mixHex(palette.strong, baseColor, strength);
  }
  if (a >= 0) return mixHex(darkInk ? palette.muted : palette.line, baseColor, a * (darkInk ? 0.32 : 0.20));
  return mixHex(palette.strong, baseColor, (-a) * 0.34);
}

/**
 * Theme-aware axial key-light shading (`light` in `[-1, +1]`), delegating to `bevelLightColor` with neutral bevel.
 */
export function keyLightColor(baseColor: string, light: number): string {
  return bevelLightColor(baseColor, 0, light);
}

/**
 * Horizontal center-bright specular shading across a short title or wordmark (`L   O   G   O   X`, `◈ LOGOX`).
 * Outer characters settle into a visibly calmer tone (`mixHex(baseColor, palette.muted, ~0.42–0.52)`) while the
 * center rises cleanly to a crisp specular crest (with an optional whisper of `crestTint`, e.g. accent blue at center `G`).
 */
export function specularTextSegments(
  text: string,
  baseColor: string,
  style?: {readonly bold?: boolean; readonly italic?: boolean; readonly crestTint?: string | undefined},
): {readonly text: string; readonly color: string; readonly bold?: boolean; readonly italic?: boolean}[] {
  const chars = [...text];
  if (!chars.length) return [];
  const flags = {...(style?.bold ? {bold: true} : {}), ...(style?.italic ? {italic: true} : {})};
  if (!isHex(baseColor) || chars.length <= 2) return [{text, color: baseColor, ...flags}];
  const lightCanvas = isLightTheme();
  const center = (chars.length - 1) / 2;
  const edgeTone = mixHex(baseColor, palette.muted, lightCanvas ? 0.36 : 0.42);
  const tintedBase = style?.crestTint && isHex(style.crestTint) ? mixHex(style.crestTint, baseColor, 0.14) : baseColor;
  const crestTone = mixHex(palette.strong, tintedBase, lightCanvas ? 0.55 : 0.52);
  const out: {text: string; color: string; bold?: boolean; italic?: boolean}[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === ' ') {
      const prev = out.at(-1);
      if (prev) prev.text += ch;
      else out.push({text: ch, color: edgeTone, ...flags});
      continue;
    }
    const dist = Math.abs(i - center) / Math.max(1, center);
    // Smooth cosine prominence from 0 at outer letters (`L`, `X`) to 1 at center (`G`).
    const prominence = Math.cos(dist * (Math.PI / 2)) ** 1.15;
    const color = mixHex(crestTone, edgeTone, prominence);
    const prev = out.at(-1);
    if (prev && prev.color === color) prev.text += ch;
    else out.push({text: ch, color, ...flags});
  }
  return out;
}

/** Cursor-driven dynamic point-light state on the welcome splash (`x`/`y` in 0-based timeline cell coordinates). */
export interface SplashLight {
  readonly x: number;
  readonly y: number;
  /** Eased light strength in `[0, 1]` (0 at rest, 1 at full hover illumination). */
  readonly intensity: number;
}
export interface SplashLightState {
  readonly x: number;
  readonly y: number;
  readonly fromIntensity: number;
  readonly toIntensity: number;
  readonly since: number;
}

/**
 * Pure transition step for interactive splash point-light intensity (`0 <-> 1` over `durationMs` = 180 ms).
 * Position tracks the pointer with zero lag while intensity fades smoothly on enter/leave; snaps when `motion = false`.
 */
export function stepSplashLight(
  previous: SplashLightState | undefined,
  pointer: {readonly x: number; readonly y: number} | null | undefined,
  now: number,
  motion: boolean,
  durationMs: number = TAB_GLIDE_MS,
): {readonly state?: SplashLightState; readonly light?: SplashLight; readonly busy: boolean} {
  if (!motion || durationMs <= 0) {
    if (!pointer) return {busy: false};
    const snapped: SplashLightState = {x: pointer.x, y: pointer.y, fromIntensity: 1, toIntensity: 1, since: -Infinity};
    return {state: snapped, light: {x: pointer.x, y: pointer.y, intensity: 1}, busy: false};
  }
  if (!previous) {
    if (!pointer) return {busy: false};
    const entering: SplashLightState = {x: pointer.x, y: pointer.y, fromIntensity: 0, toIntensity: 1, since: now};
    return {state: entering, busy: true};
  }
  const raw = previous.since === -Infinity ? 1 : (now - previous.since) / durationMs;
  const eased = easeOutCubic(raw);
  const curI = previous.fromIntensity + (previous.toIntensity - previous.fromIntensity) * eased;

  if (pointer) {
    if (previous.toIntensity < 0.995) {
      const next: SplashLightState = {x: pointer.x, y: pointer.y, fromIntensity: curI, toIntensity: 1, since: now};
      return {state: next, ...(curI > 0.005 ? {light: {x: pointer.x, y: pointer.y, intensity: curI}} : {}), busy: true};
    }
    const moved: SplashLightState = {...previous, x: pointer.x, y: pointer.y};
    if (raw >= 1) {
      const settled: SplashLightState = {x: pointer.x, y: pointer.y, fromIntensity: 1, toIntensity: 1, since: -Infinity};
      return {state: settled, light: {x: pointer.x, y: pointer.y, intensity: 1}, busy: false};
    }
    return {state: moved, ...(curI > 0.005 ? {light: {x: pointer.x, y: pointer.y, intensity: curI}} : {}), busy: true};
  }

  if (previous.toIntensity > 0.005) {
    const leaving: SplashLightState = {x: previous.x, y: previous.y, fromIntensity: curI, toIntensity: 0, since: now};
    return {
      state: leaving,
      ...(curI > 0.005 ? {light: {x: previous.x, y: previous.y, intensity: curI}} : {}),
      busy: curI > 0.005,
    };
  }
  if (raw >= 1) return {busy: false};
  return {
    state: previous,
    ...(curI > 0.005 ? {light: {x: previous.x, y: previous.y, intensity: curI}} : {}),
    busy: true,
  };
}

/**
 * Dynamic 3D point-light shading for one pixel of a splash glyph/emblem.
 * - `(nx, ny)`: unit outward surface normal (`edgeStrength = 0` for interior pixels).
 * - `(dx, dy)`: vector from the pixel to the cursor light in square half-block pixels.
 * Facing edges (`ndotl > 0`) catch a bright specular bevel rim; opposing edges (`ndotl < 0`) drop into
 * a real cast shadow rim; interior faces receive a soft volumetric radial halo.
 */
export function pointLightPixelColor(
  baseColor: string,
  nx: number,
  ny: number,
  edgeStrength: number,
  dx: number,
  dy: number,
  radius: number,
  intensity: number,
): string {
  if (!isHex(baseColor) || intensity <= 0.005) return baseColor;
  const dist = Math.hypot(dx, dy);
  const lx = dist > 0.001 ? dx / dist : 0;
  const ly = dist > 0.001 ? dy / dist : 0;
  const falloff = Math.exp(-(dist * dist) / (2 * radius * radius)) * intensity;
  const wide = Math.exp(-(dist * dist) / (2 * (radius * 1.9) ** 2)) * intensity;
  const lightCanvas = isLightTheme();

  if (edgeStrength > 0.01) {
    const ndotl = nx * lx + ny * ly;
    if (ndotl > 0) {
      if (!lightCanvas) {
        const s = Math.min(0.78, falloff * (0.28 + 0.62 * ndotl * edgeStrength) + wide * 0.14 * ndotl);
        return s > 0.01 ? mixHex(palette.strong, baseColor, s) : baseColor;
      }
      const darkInk = hexLuminance(baseColor) < 0.08;
      const target = darkInk ? palette.muted : palette.bg;
      const cap = darkInk ? 0.72 : 0.46;
      const s = Math.min(cap, falloff * (0.22 + 0.52 * ndotl * edgeStrength) + wide * 0.10 * ndotl);
      return s > 0.01 ? mixHex(target, baseColor, s) : baseColor;
    }
    if (ndotl < 0) {
      const shadowPull = (falloff * 0.62 + wide * 0.24) * (-ndotl) * edgeStrength;
      const s = Math.min(0.72, shadowPull);
      if (s <= 0.01) return baseColor;
      return mixHex(lightCanvas ? palette.strong : palette.bg, baseColor, s);
    }
  }

  // Interior face: volumetric diffuse glow under the cursor with gentle grounding away from it.
  if (!lightCanvas) {
    const glow = Math.min(0.36, falloff * 0.36);
    if (glow > 0.01) return mixHex(palette.strong, baseColor, glow);
    const dim = Math.min(0.16, wide * (1 - falloff) * 0.16);
    return dim > 0.01 ? mixHex(palette.bg, baseColor, dim) : baseColor;
  }
  const darkInk = hexLuminance(baseColor) < 0.08;
  const lift = Math.min(darkInk ? 0.34 : 0.24, falloff * (darkInk ? 0.34 : 0.24));
  return lift > 0.01 ? mixHex(darkInk ? palette.muted : palette.line, baseColor, lift) : baseColor;
}

/**
 * Dynamic embossed text shading driven by a cursor point light at `(light.x, light.y)`.
 * At rest (`!light`), returns calm composed tones; under the cursor, letters near the light cone brighten
 * crisply toward specular highlight while farther letters settle into shaded contrast.
 */
export function pointLightTextSegments(
  text: string,
  baseColor: string,
  originCol: number,
  originRow: number,
  light: SplashLight | undefined,
  style?: {readonly bold?: boolean; readonly italic?: boolean; readonly crestTint?: string | undefined; readonly radius?: number},
): {readonly text: string; readonly color: string; readonly bold?: boolean; readonly italic?: boolean}[] {
  const chars = [...text];
  if (!chars.length) return [];
  const flags = {...(style?.bold ? {bold: true} : {}), ...(style?.italic ? {italic: true} : {})};
  if (!isHex(baseColor) || !light || light.intensity <= 0.005) {
    return [{text, color: baseColor, ...flags}];
  }
  const radius = style?.radius ?? 9.5;
  const lightCanvas = isLightTheme();
  const shadedTone = mixHex(baseColor, palette.muted, lightCanvas ? 0.38 : 0.45);
  const tintedBase = style?.crestTint && isHex(style.crestTint) ? mixHex(style.crestTint, baseColor, 0.20) : baseColor;
  const crestTone = lightCanvas
    ? (style?.crestTint && isHex(style.crestTint) ? mixHex(style.crestTint, palette.strong, 0.42) : palette.strong)
    : mixHex(palette.strong, tintedBase, 0.72);
  const out: {text: string; color: string; bold?: boolean; italic?: boolean}[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === ' ') {
      const prev = out.at(-1);
      if (prev) prev.text += ch;
      else out.push({text: ch, color: baseColor, ...flags});
      continue;
    }
    const dx = light.x - (originCol + i);
    const dy = (light.y - originRow) * 2;
    const dist = Math.hypot(dx, dy);
    const falloff = Math.exp(-(dist * dist) / (2 * radius * radius));
    const litColor = mixHex(crestTone, shadedTone, falloff);
    const color = mixHex(litColor, baseColor, light.intensity);
    const prev = out.at(-1);
    if (prev && prev.color === color) prev.text += ch;
    else out.push({text: ch, color, ...flags});
  }
  return out;
}

/**
 * Computes hairline specular lights for a splash rule of `span` cells at `(originCol, originRow)`.
 * Keeps a quiet resting center highlight at rest and smoothly tracks the cursor's `x` position on hover.
 */
export function pointLightRuleLights(
  span: number,
  originCol: number,
  originRow: number,
  light: SplashLight | undefined,
): readonly RuleLight[] {
  const mid = Math.floor(span / 2);
  const restIntensity = light ? 0.45 * (1 - 0.55 * light.intensity) : 0.45;
  const lights: RuleLight[] = [{x0: Math.max(0, mid - 2), x1: Math.min(span, mid + 3), intensity: restIntensity}];
  if (light && light.intensity > 0.005) {
    const localX = light.x - originCol;
    const dy = (light.y - originRow) * 2;
    const vertical = Math.exp(-(dy * dy) / (2 * 9 * 9));
    if (localX > -TAB_SPECULAR_SPREAD && localX < span + TAB_SPECULAR_SPREAD && vertical > 0.05) {
      const x0 = Math.max(0, Math.min(span - 1, localX - 2));
      const x1 = Math.max(x0 + 1, Math.min(span, localX + 3));
      lights.push({x0, x1, intensity: Math.min(1, 0.95 * vertical * light.intensity)});
    }
  }
  return lights;
}
