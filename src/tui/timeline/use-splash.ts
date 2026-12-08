// The start page: the splash drawn into the timeline while the session holds only its welcome message. Memoized exactly as
// before (welcome, size, roles, theme revision); the `Start page` setting off keeps the plain welcome text.
import {useMemo} from 'react';
import {createRequire} from 'node:module';
import type {Message} from '../../runtime/contracts.js';
import {uiSettings} from '../../config/ui-settings.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import {splashLines, taglineFor} from '../appearance/emblem.js';
import {palette} from '../appearance/theme.js';
import {safeText} from '../terminal/text.js';

/** The package version for the splash; resolves both from dist/src/tui/timeline/ (4 levels) and dist/bundle/ (2 levels). */
const APP_VERSION = (() => {
  const req = createRequire(import.meta.url);
  for (const rel of ['../../../../package.json', '../../package.json']) {
    try {
      const version = (req(rel) as {version?: string}).version;
      if (typeof version === 'string') return version;
    } catch {}
  }
  return undefined;
})();

export function useSplash({welcome, width, timelineHeight, roles, themeVersion}: {welcome: Message | undefined; width: number; timelineHeight: number; roles: ActorStyles; themeVersion: number}) {
  return useMemo(() => {
    // `Start page` off keeps the plain welcome text.
    if (!welcome || !uiSettings().startPage) return undefined;
    const lines = safeText(welcome.text).replace(/\t/g, '  ').split('\n');
    return splashLines({width, height: timelineHeight, title: welcome.systemTitle, info: lines, version: APP_VERSION,
      emblem: uiSettings().emblem, tagline: taglineFor(uiSettings().tagline),
      colors: {blue: roles.logox?.color ?? palette.accent, bone: palette.fg, title: palette.accent, muted: palette.muted}});
  }, [welcome, width, timelineHeight, roles, themeVersion]);
}
