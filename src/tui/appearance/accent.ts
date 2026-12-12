// The one accent (docs/DESIGN-PRINCIPLES.md principle 3): a screen has a single accent colour, the colour of the window being shown.
import {palette} from './theme.js';

/**
 * The accent of the surface showing a component: `windowColor` (the viewed actor's colour, `colors.ts:windowAccent`; in the Director's window the theme accent), or the
 * theme accent when no window exists (welcome splash, login wizard, `--doctor`-style output). `palette.accent` is that fallback and nothing else: windowed code asks
 * this function (or `useAccent()` inside a component) so a system page opened in an actor's window never turns blue next to a purple selection.
 */
export function accentFor(windowColor: string | undefined): string {
  return windowColor ?? palette.accent;
}
