// The composer's chrome (the two rules and the prompt marker) fades to a quiet grey when the composer loses the keyboard (a card, a prompt,
// the sidebar, a page) or the terminal window loses focus, and wakes up to its full colour when it regains it. The typed text never fades.
// Each piece owns its own fade state and ticks only itself while the fade runs, so a transition re-renders just these rows, not `App`.
import {useEffect, useInsertionEffect, useRef, useState, useSyncExternalStore, type RefObject} from 'react';
import {Box, Text} from 'ink';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {subscribeTerminalFocus, terminalFocus} from '../terminal/focus.js';
import {glowStep, type GlowState} from '../timeline/timeline-overlay.js';

/** Fade length: a little slower than a hover so it reads as waking up. */
export const COMPOSER_FADE_MS = 220;
const TICK_MS = 40;

/** The chrome at fade `level`: `rest` (the theme's hairline grey by default) at 0, the full active `color` at 1. */
export const fadedColor = (color: string, level: number, rest: string = palette.line): string => mixHex(color, rest, level);

/** Eased level 0 (dim) to 1 (active) following `active` and the terminal's own focus (no report counts as focused); immediate without motion. */
export function useComposerFade(active: boolean, motion: boolean): number {
  const windowFocused = useSyncExternalStore(subscribeTerminalFocus, () => terminalFocus() !== false);
  const wanted = active && windowFocused;
  const state = useRef<GlowState | undefined>(undefined);
  if (!state.current) state.current = {from: wanted ? 1 : 0, to: wanted ? 1 : 0, since: -Infinity};
  const [, tick] = useState(0);
  const step = glowStep(state.current, wanted, Date.now(), motion, COMPOSER_FADE_MS);
  state.current = step.state;
  useEffect(() => {
    if (!step.busy) return;
    const timer = setTimeout(() => tick(count => count + 1), TICK_MS);
    return () => clearTimeout(timer);
  });
  return step.level;
}

/** One hairline above or below the composer. */
export function ComposerRule({color, width, active, motion, paintedColor}: {color: string; width: number; active: boolean; motion: boolean; paintedColor?: RefObject<string>}) {
  const level = useComposerFade(active, motion);
  const ruleColor = fadedColor(color, level);
  useInsertionEffect(() => {if (paintedColor) paintedColor.current = ruleColor;}, [paintedColor, ruleColor]);
  return <Box height={1} flexShrink={0}><Text color={ruleColor} wrap="truncate">{'─'.repeat(width)}</Text></Box>;
}
