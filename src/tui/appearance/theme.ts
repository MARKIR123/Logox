// Compatibility facade. Theme resolution is renderer-independent and color values are data.
// Actor identities/card surfaces remain owned by their profiles, not the system theme.
import {palette} from '../../config/theme-palette.js';
export {
  palette, applyTheme, isThemeColorKey,
  type ThemePalette, type ThemeOverrides,
} from '../../config/theme-palette.js';

function parseHex(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}
export function mixHex(fgHex: string, bgHex = palette.cardBase, ratio = 0.22): string {
  const [fr, fg, fb] = parseHex(fgHex), [br, bg, bb] = parseHex(bgHex);
  const channel = (f: number, b: number) => Math.max(0, Math.min(255, Math.round(b + (f - b) * ratio))).toString(16).padStart(2, '0');
  return `#${channel(fr, br)}${channel(fg, bg)}${channel(fb, bb)}`;
}
