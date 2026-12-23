// The composer's chrome (the two rules and the prompt marker) fades to a quiet grey when the composer loses the keyboard (a card, a prompt,
// the sidebar, a page) or the terminal window loses focus, and wakes up to its full colour when it regains it. The typed text never fades.
// Each piece owns its own fade state and ticks only itself while the fade runs, so a transition re-renders just these rows, not `App`.
import {createContext, useContext, useEffect, useInsertionEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject} from 'react';
import {Box, Text} from 'ink';
import type {HistoryPosition} from './editor.js';
import {faintColor, mixHex} from '../appearance/colors.js';
import {HALO_WEIGHTS, haloColor, specularFalloff} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {subscribeTerminalFocus, terminalFocus} from '../terminal/focus.js';
import {glowStep, NAV_FADE_MS, type GlowState, type OverlayInfo, type RulePill} from '../timeline/timeline-overlay.js';

/** Fade length: a little slower than a hover so it reads as waking up. */
export const COMPOSER_FADE_MS = 220;
const JUMP_FADE_MS = NAV_FADE_MS;
export {HALO_WEIGHTS as JUMP_HALO_WEIGHTS, haloColor as jumpHaloColor};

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

function jumpLabel(inset: RulePill, glow: number, labelColor?: string) {
  return inset.segments.map((segment, i) =>
    <Text key={i} color={mixHex(segment.hoverColor, i === 0 && labelColor ? labelColor : segment.color, glow)}
      bold={!!segment.hoverBold && glow > 0.5}>{segment.text}</Text>);
}

// One clock per visible composer. Neither the message number nor incoming tokens restart it.
const Breath = createContext(0.65);
export const BREATH_MS = 6000;
export function RecallLight({enabled, children}: {enabled: boolean; children: ReactNode}) {
  const focused = useSyncExternalStore(subscribeTerminalFocus, () => terminalFocus() !== false);
  const running = enabled && focused;
  const [light, setLight] = useState(1);
  useEffect(() => {
    if (!running) return;
    const start = Date.now();
    setLight(1);
    const timer = setInterval(() => {
      // Start lit, release slowly, then inhale a little faster. No jump at the wrap.
      const phase = ((Date.now() - start) % BREATH_MS) / BREATH_MS;
      const t = phase < 0.6 ? phase / 0.6 : (1 - phase) / 0.4;
      setLight((1 + Math.cos(Math.PI * t)) / 2);
    }, 50);
    return () => clearInterval(timer);
  }, [running]);
  return <Breath.Provider value={light}>{children}</Breath.Provider>;
}

/** The peak leans toward strong ink, not white: contrast rises on light themes too. */
function useRecallColor(color: string, recalling: boolean, motion: boolean) {
  const breath = useContext(Breath);
  const pulse = motion ? breath : 0.65;
  const amount = useFade(recalling, motion, NAV_FADE_MS, 25);
  if (!amount) return {rail: color, prompt: color, label: color, pulse};
  const tint = mixHex(mixHex(palette.question, palette.anamnesis, 0.55), color, 0.55);
  // Let the hairlines recede further than the prompt while keeping both peaks in sync.
  const low = mixHex(tint, palette.line, 0.18);
  const high = mixHex(palette.strong, tint, 0.62);
  return {
    rail: mixHex(mixHex(high, low, pulse), color, amount),
    prompt: mixHex(mixHex(high, mixHex(tint, palette.line, 0.48), pulse), color, amount),
    label: mixHex(mixHex(tint, palette.line, 0.8), color, amount),
    pulse,
  };
}

export function ComposerPrompt({color, active, motion, recalling, glyph}: {
  color: string; active: boolean; motion: boolean; recalling: boolean; glyph: string;
}) {
  const {prompt} = useRecallColor(color, recalling, motion);
  const level = useComposerFade(active, motion);
  return <Text color={fadedColor(prompt, level, faintColor())} bold>{glyph}</Text>;
}

/** One hairline above or below the composer. */
export function ComposerRule({color, width, active, motion, paintedColor, inset: source = emptyInset, fixed, hovered, history, perchX, recalling}: {
  history?: HistoryPosition | undefined; perchX?: number | undefined; recalling?: boolean;
  fixed?: RulePill | undefined;
  inset?: ReturnType<typeof ruleInset> | undefined; hovered?: boolean; color: string; width: number; active: boolean; motion: boolean; paintedColor?: RefObject<string>}) {
  const level = useComposerFade(active, motion);
  const dynamic = useSyncExternalStore(source.subscribe, source.read, source.read);
  const inset = fixed ?? dynamic;
  const glow = useFade(Boolean(inset && hovered), motion, JUMP_FADE_MS, 25);
  const {rail, label, pulse} = useRecallColor(color, !!history || !!recalling, motion);
  const ruleColor = fadedColor(rail, level);
  useInsertionEffect(() => {if (paintedColor) paintedColor.current = ruleColor;}, [paintedColor, ruleColor]);
  // The jump action owns its current hit box, even when it changes between App renders.
  const firstEnd = inset?.x ?? width;
  const counter = historyCounter(history, Math.min(firstEnd, perchX ?? width));
  const flank = (length: number, from: number, to: number, afterCounter = false) => {
    if (!from && !to) return '─'.repeat(length);
    const left = from ? Math.min(length, HALO_WEIGHTS.length) : 0;
    const right = to ? Math.min(length - left, HALO_WEIGHTS.length) : 0;
    const cell = (x: number) => {
      const falloff = afterCounter ? specularFalloff(x + 1, 4 + 6 * pulse) : HALO_WEIGHTS[x] ?? 0;
      const weight = Math.max(from * falloff, to * (HALO_WEIGHTS[length - 1 - x] ?? 0));
      return <Text key={x} color={haloColor(color, ruleColor, weight, 1)}>─</Text>;
    };
    return <>{Array.from({length: left}, (_, i) => cell(i))}{'─'.repeat(length - left - right)}
      {Array.from({length: right}, (_, i) => cell(length - right + i))}</>;
  };
  const light = counter ? level * (0.16 + 0.84 * pulse) : 0;
  return <Box height={1} flexShrink={0}><Text color={ruleColor} wrap="truncate">{counter && <>
    {flank(counter.lead, 0, light)}<Text bold color={fadedColor(mixHex(palette.strong, color, 0.04 + 0.96 * pulse), level, palette.muted)}>{counter.number}</Text>
    <Text color={palette.muted}>{counter.rest}</Text>
  </>}{flank(firstEnd - (counter?.width ?? 0), light, inset ? glow : 0, !!counter)}{inset && <>
    {jumpLabel(inset, glow, fixed ? label : undefined)}
    {flank(Math.max(0, width - inset.x - inset.width), glow, 0)}
  </>}</Text></Box>;
}

/** Fixed slash position through 9 → 10. Always leave some rule before the next control. */
export function historyCounter(position: HistoryPosition | undefined, space = Infinity) {
  if (!position) return;
  const {current, total} = position;
  const digits = String(total).length;
  for (const compact of [false, true]) {
    const lead = compact ? 1 : 2;
    const number = ' ' + String(current).padStart(digits);
    const rest = (compact ? '/' : ' / ') + total + ' ';
    const width = lead + number.length + rest.length;
    const reserve = width + 2;
    if (reserve <= space) return {lead, number, rest, width, reserve};
  }
}
