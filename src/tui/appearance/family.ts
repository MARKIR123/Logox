import {activeThemeFamily, type ThemeFamily} from '../../config/theme-palette.js';

/** Keep leaf renderers independent. Importing the entire UI from a timeline row creates cycles. */
export function familyPart<T>(classic: T, retro: T): () => T {
  const parts: Record<ThemeFamily, T> = {classic, 'retro-modern': retro};
  return () => parts[activeThemeFamily()];
}
