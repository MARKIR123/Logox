// The start page: the splash drawn into the timeline while the session holds only its welcome message.
// Calm at rest (zero timers); when the pointer moves over the splash, eases an interactive point-light (`0 <-> 1` over 180 ms)
// that casts directional 3D bevel rims, opposite-side shadows and embossed highlights.
import {useEffect, useMemo, useRef, useState} from 'react';
import {createRequire} from 'node:module';
import type {Message} from '../../runtime/contracts.js';
import {uiSettings} from '../../config/ui-settings.js';
import {userName} from '../../config/user-profile.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import {splashLines, taglineFor} from '../appearance/emblem.js';
import {stepSplashLight, TAB_GLIDE_MS, TAB_GLIDE_TICK_MS, type SplashLightState} from '../appearance/lighting.js';
import {palette} from '../appearance/theme.js';
import {greetingAt, startModel, startSurface, type StartShell, type StartRecent} from './start-shell.js';

/** The package version for the splash; resolves both from dist/src/tui/timeline/ (4 levels) and dist/bundle/ (2 levels). */
const APP_VERSION = (() => {
  const req = createRequire(import.meta.url);
  for (const rel of ['../../../../package.json', '../../package.json', '../../../package.json']) {
    try {
      const version = (req(rel) as {version?: string}).version;
      if (typeof version === 'string') return version;
    } catch {}
  }
  return undefined;
})();

export function useSplash({welcome, width, timelineHeight, roles, themeVersion, pointer = null, motion = true}: {
  welcome: Message | undefined; width: number; timelineHeight: number; roles: ActorStyles; themeVersion: number;
  pointer?: {readonly x: number; readonly y: number} | null | undefined; motion?: boolean;
}) {
  const lightState = useRef<SplashLightState | undefined>(undefined);
  const [, tick] = useState(0);
  const active = Boolean(welcome && uiSettings().startPage);
  if (!active) lightState.current = undefined;
  const step = active ? stepSplashLight(lightState.current, pointer, Date.now(), motion, TAB_GLIDE_MS) : {busy: false};
  if (active) lightState.current = step.state;
  useEffect(() => {
    if (!active || !step.busy) return;
    const timer = setTimeout(() => tick(count => count + 1), TAB_GLIDE_TICK_MS);
    return () => clearTimeout(timer);
  });
  const lightX = step.light?.x, lightY = step.light?.y, lightIntensity = step.light?.intensity;
  return useMemo(() => {
    // `Start page` off keeps the plain welcome text.
    if (!active || !welcome) return undefined;
    const {title, info, details, version} = startModel(welcome, APP_VERSION);
    const light = lightX !== undefined && lightY !== undefined && lightIntensity !== undefined
      ? {x: lightX, y: lightY, intensity: lightIntensity}
      : undefined;
    return splashLines({width, height: timelineHeight, title, info, ...(details ? {details} : {}), version,
      emblem: uiSettings().emblem, tagline: taglineFor(uiSettings().tagline),
      colors: {blue: roles.logox?.color ?? palette.accent, bone: palette.fg, title: palette.accent, muted: palette.muted, line: palette.line},
      ...(light ? {light} : {})});
  }, [active, welcome, width, timelineHeight, roles, themeVersion, lightX, lightY, lightIntensity]);
}

/** A plane-owned start page. Inactive means a still, not a missing page. */
export function useStartSurface({welcome, width, timelineHeight, themeVersion, pointer = null, motion = true, shell, recent, pick, active, moves, bare = false}:
  Omit<Parameters<typeof useSplash>[0], 'roles'> & {
    roles?: ActorStyles; shell: StartShell | undefined; recent?: readonly StartRecent[] | undefined; pick?: string | null | undefined; active: boolean; moves: boolean; bare?: boolean;
  }) {
  const enabled = !!shell && !!welcome && uiSettings().startPage;
  const greeting = greetingAt(new Date(), userName());
  const model = useMemo(() => enabled && welcome ? startModel(welcome, APP_VERSION, recent, greeting) : undefined, [enabled, welcome, recent, greeting]);
  return useMemo(() => model && shell ? startSurface(shell, model, {
    width, height: timelineHeight, pointer, now: Date.now(), motion, pick, bare,
  }, active, moves) : undefined, [model, shell, width, timelineHeight, themeVersion, pointer, motion, pick, bare, active, moves]);
}
