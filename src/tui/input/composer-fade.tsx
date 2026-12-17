// The composer's chrome (the two rules and the prompt marker) fades to a quiet grey when the composer loses the keyboard (a card, a prompt,
// the sidebar, a page) or the terminal window loses focus, and wakes up to its full colour when it regains it. The typed text never fades.
// Each piece owns its own fade state and ticks only itself while the fade runs, so a transition re-renders just these rows, not `App`.
import {useEffect, useInsertionEffect, useRef, useState, useSyncExternalStore, type RefObject} from 'react';
import {Box, Text} from 'ink';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {subscribeTerminalFocus, terminalFocus} from '../terminal/focus.js';
import {glowStep, type GlowState, type OverlayInfo, type RulePill} from '../timeline/timeline-overlay.js';

/** Fade length: a little slower than a hover so it reads as waking up. */
export const COMPOSER_FADE_MS = 220;
const JUMP_FADE_MS = 180;
const HALO = [1, 0.72, 0.45, 0.2];

/** The chrome at fade `level`: `rest` (the theme's hairline grey by default) at 0, the full active `color` at 1. */
export const fadedColor = (color: string, level: number, rest: string = palette.line): string => mixHex(color, rest, level);

/** Eased level 0 (dim) to 1 (active) following `active` and the terminal's own focus (no report counts as focused); immediate without motion. */
export function useComposerFade(active: boolean, motion: boolean): number {
  const windowFocused = useSyncExternalStore(subscribeTerminalFocus, () => terminalFocus() !== false);
  return useFade(active && windowFocused, motion, COMPOSER_FADE_MS, 40);
}

function useFade(wanted: boolean, motion: boolean, duration: number, tickMs: number): number {
  const state = useRef<GlowState | undefined>(undefined);
  if (!state.current) state.current = {from: wanted ? 1 : 0, to: wanted ? 1 : 0, since: -Infinity};
  const [, tick] = useState(0);
  const step = glowStep(state.current, wanted, Date.now(), motion, duration);
  state.current = step.state;
  useEffect(() => {
    if (!step.busy) return;
    const timer = setInterval(() => tick(count => count + 1), tickMs);
    return () => clearInterval(timer);
  }, [step.busy, tickMs]);
  return step.level;
}

type InsetLayout = (count: number) => RulePill | undefined;
/** Between App renders the plane scrolls independently. Only the top rule subscribes to label changes. */
export function ruleInset() {
  let layout: InsetLayout | undefined;
  let rendered: OverlayInfo | undefined;
  let unseen: number | undefined;
  let pill: RulePill | undefined;
  const listeners = new Set<() => void>();
  const set = (count: number | undefined) => {
    unseen = count;
    pill = count === undefined ? undefined : layout?.(count);
  };
  return {
    // Replaying the same memoized overlay must not roll back a live scroll or stream.
    // App is already rendering the rule, so no listener notification is needed here.
    sync(next: InsetLayout | undefined, overlay: OverlayInfo) {
      if (next === layout && overlay === rendered) return;
      layout = next;
      set(overlay === rendered ? unseen : overlay.unseen);
      rendered = overlay;
    },
    read: () => pill,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {listeners.delete(listener);};
    },
    update(count: number | undefined) {
      if (count === unseen) return;
      const previous = pill;
      set(count);
      if (previous === pill) return;
      for (const listener of listeners) listener();
    },
  };
}
const emptyInset = ruleInset();

function jumpLabel(inset: RulePill, color: string, glow: number) {
  const pillBg = mixHex(color, palette.bg, 0.1 + 0.16 * glow);
  return inset.segments.map((segment, i) => {
    const rest = mixHex(segment.color, pillBg, segment.restWeight);
    return <Text key={i} backgroundColor={pillBg} color={mixHex(segment.hoverColor, rest, glow)}
      bold={!!segment.hoverBold && glow > 0.5}>{segment.text}</Text>;
  });
}

/** One hairline above or below the composer. */
export function ComposerRule({color, width, active, motion, paintedColor, inset: source = emptyInset, hovered}: {
  inset?: ReturnType<typeof ruleInset> | undefined; hovered?: boolean; color: string; width: number; active: boolean; motion: boolean; paintedColor?: RefObject<string>}) {
  const level = useComposerFade(active, motion);
  const inset = useSyncExternalStore(source.subscribe, source.read, source.read);
  const glow = useFade(Boolean(inset && hovered), motion, JUMP_FADE_MS, 30);
  const ruleColor = fadedColor(color, level);
  useInsertionEffect(() => {if (paintedColor) paintedColor.current = ruleColor;}, [paintedColor, ruleColor]);
  const halo = glow && inset ? mixHex(palette.strong, color, 0.65) : undefined;
  const flank = (length: number, left: boolean) => {
    if (!halo) return '─'.repeat(length);
    const cells = HALO.slice(0, length).map((weight, i) =>
      <Text key={i} color={mixHex(halo, ruleColor, weight * glow)}>─</Text>);
    const plain = '─'.repeat(length - cells.length);
    return left ? <>{plain}{cells.reverse()}</> : <>{cells}{plain}</>;
  };
  return <Box height={1} flexShrink={0}><Text color={ruleColor} wrap="truncate">{flank(inset?.x ?? width, true)}{inset && <>
    {jumpLabel(inset, color, glow)}
    {flank(Math.max(0, width - inset.x - inset.width), false)}
  </>}</Text></Box>;
}
