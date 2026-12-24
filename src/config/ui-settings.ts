import {join} from 'node:path';
import {z} from 'zod';
import {StateFile} from './model-preferences.js';
import {relativeLuminance} from './theme-legibility.js';
import {loadUserName, saveUserName, setUserLabel} from './user-profile.js';
import {defaultTheme} from './theme-presets.js';
import {activeThemeFamily, invalidateTheme, themeFamilies, type ThemeFamily} from './theme-palette.js';

/** Presentation preferences that renderers read live; `/settings` edits them and `~/.logox/ui-preferences.json` keeps them. */
export const toolTintChoices = ['none', 'subtle', 'standard'] as const;
export const emblemChoices = ['auto', 'small', 'large'] as const;
export const taglineChoices = ['fixed', 'rotate'] as const;
export const weatherChoices = ['auto', 'clear', 'rain', 'snow', 'aurora'] as const;
export const thinkingDisplayChoices = ['folded', 'preview', 'full'] as const;
export const diffLayoutChoices = ['auto', 'unified', 'compact'] as const;
export const toolOutputChoices = ['concise', 'verbose'] as const;
export const notifyChoices = ['off', 'unfocused', 'always'] as const;
export const enterKeyChoices = ['send', 'newline'] as const;
export const theaterChoices = ['auto', 'always', 'off'] as const;
export const theaterGraphicsChoices = ['auto', 'sixel', 'halfblock'] as const;
export const theaterSizeChoices = ['small', 'medium', 'large'] as const;
export const theaterShadowChoices = ['off', 'light', 'medium'] as const;
const defaultTheater = 'always';
const defaultTheaterSize = 'small';
const defaultTheaterShadow = 'light';

export const defaultThemeFamily: ThemeFamily = 'retro-modern';

export const uiPreferencesSchema = z.preprocess(value => {
  // A saved palette without a Style field belongs to Classic, including personal files.
  if (value && typeof value === 'object' && !('themeFamily' in value) && 'theme' in value) return {...value, themeFamily: 'classic'};
  return value;
}, z.object({
  version: z.number().default(1),
  themeFamily: z.enum(themeFamilies).default(defaultThemeFamily),
  theme: z.string().default(defaultTheme('classic')),
  retroTheme: z.string().default(defaultTheme('retro-modern')),
  cursor: z.string().default('Block █'),
  toolTint: z.enum(toolTintChoices).default('standard'),
  themeBackgrounds: z.record(z.string(), z.boolean()).default({}),
  startPage: z.boolean().default(true),
  emblem: z.enum(emblemChoices).default('auto'),
  tagline: z.enum(taglineChoices).default('fixed'),
  weather: z.enum(weatherChoices).default('auto'),
  thinkingDisplay: z.enum(thinkingDisplayChoices).default('folded'),
  diffLayout: z.enum(diffLayoutChoices).default('auto'),
  toolOutput: z.enum(toolOutputChoices).default('concise'),
  notify: z.enum(notifyChoices).default('off'),
  enterKey: z.enum(enterKeyChoices).default('send'),
  theater: z.enum(theaterChoices).default(defaultTheater),
  theaterBeforeOff: z.enum(['auto', 'always']).optional(),
  theaterGraphics: z.enum(theaterGraphicsChoices).default('auto'),
  theaterSize: z.enum(theaterSizeChoices).default(defaultTheaterSize),
  theaterShadow: z.enum(theaterShadowChoices).default(defaultTheaterShadow),
  /** The task sidebar's dragged width in columns; absent means the default (34% of the width). Re-clamped into the current range at use. */
  sidebarWidth: z.number().int().min(1).max(500).optional(),
  /** The sidebar's open tabs (strip order) and the shown one (`src/tui/panels/sidebar-tabs.ts`); unknown ids are dropped when read. */
  sidebarTabs: z.array(z.string()).max(16).optional(),
  sidebarActive: z.string().optional(),
}));
export type UiPreferencesData = z.infer<typeof uiPreferencesSchema>;
/** The render-relevant part; the hardware cursor and theme are applied by the application. */
export type UiSettings = Pick<UiPreferencesData, 'cursor' | 'toolTint' | 'themeBackgrounds' | 'startPage' | 'emblem' | 'tagline' | 'weather' | 'thinkingDisplay' | 'diffLayout' | 'toolOutput' | 'notify' | 'enterKey' | 'theater' | 'theaterGraphics' | 'theaterSize' | 'theaterShadow'>;
export const defaultUiSettings: Readonly<UiSettings> = Object.freeze({
  cursor: 'Block █', toolTint: 'standard', themeBackgrounds: Object.freeze({}), startPage: true, emblem: 'auto', tagline: 'fixed', weather: 'auto', thinkingDisplay: 'folded', diffLayout: 'auto', toolOutput: 'concise', notify: 'off', enterKey: 'send',
  theater: defaultTheater, theaterGraphics: 'auto', theaterSize: defaultTheaterSize, theaterShadow: defaultTheaterShadow,
});

let live: Readonly<UiSettings> = defaultUiSettings;
let revision = 0;
function sameRecord(a: Readonly<Record<string, boolean>>, b: Readonly<Record<string, boolean>>): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a), keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(key => Object.hasOwn(b, key) && a[key] === b[key]);
}
/** Live settings; renderers and key handlers read this, the application owns it. */
export function uiSettings(): Readonly<UiSettings> {return live;}
export function uiSettingsRevision(): number {return revision;}
/** Replaces the live settings; every cached layout is invalidated through the theme revision. */
export function applyUiSettings(next: Partial<UiSettings>): void {
  const merged: UiSettings = {
    ...live,
    ...next,
    ...(next.themeBackgrounds !== undefined ? {themeBackgrounds: Object.freeze({...next.themeBackgrounds})} : {}),
  };
  if ((Object.keys(merged) as (keyof UiSettings)[]).every(key =>
    key === 'themeBackgrounds' ? sameRecord(merged.themeBackgrounds, live.themeBackgrounds) : merged[key] === live[key]
  )) return;
  live = Object.freeze(merged); revision++; invalidateTheme();
}
/** Default background fill for a theme with `bgHex`: light themes fill by default, dark themes stay transparent. */
export function themeBackgroundDefault(bgHex: string): boolean {
  return relativeLuminance(bgHex) > 0.5;
}
/** User filenames cannot contain a slash. Preserve existing Classic keys verbatim. */
export function themeBackgroundKey(name: string, family: ThemeFamily): string {
  return family === 'classic' ? name : family + '/' + name;
}
/** Whether background fill is enabled for `name`, checking per-theme overrides before falling back to luminance. */
export function themeBackgroundEnabled(name: string | undefined, bgHex: string, overrides: Readonly<Record<string, boolean>> = uiSettings().themeBackgrounds, family = activeThemeFamily()): boolean {
  const key = name === undefined ? undefined : themeBackgroundKey(name, family);
  if (key !== undefined && Object.hasOwn(overrides, key)) return overrides[key]!;
  return family !== 'classic' || themeBackgroundDefault(bgHex);
}
/** Fraction of the stock expanded-card tint each choice keeps. */
export const toolTintScale: Readonly<Record<UiSettings['toolTint'], number>> = {none: 0, subtle: 0.5, standard: 1};

/** `~/.logox/ui-preferences.json`, written atomically; saving applies the render-relevant values to the live settings. */
export class UiPreferences {
  private readonly file: StateFile<UiPreferencesData>;
  private data: UiPreferencesData;
  private existed = false;
  private name: string | undefined;
  private readonly nameListeners = new Set<(name: string | undefined) => void>();
  get userName(): string | undefined {return this.name;}
  onUserName(listener: (name: string | undefined) => void): () => void {
    this.nameListeners.add(listener);
    return () => {this.nameListeners.delete(listener);};
  }
  private publishName(name: string | undefined): void {
    this.name = name;
    setUserLabel(name);
    for (const listener of this.nameListeners) listener(name);
  }
  async saveName(name: string | undefined): Promise<void> {
    this.publishName(await saveUserName(this.homeDir, name));
  }
  constructor(private readonly homeDir: string, initialFamily = defaultThemeFamily) {
    this.data = uiPreferencesSchema.parse({themeFamily: initialFamily});
    this.file = new StateFile(join(homeDir, '.logox', 'ui-preferences.json'), uiPreferencesSchema);
  }
  get(): Readonly<UiPreferencesData> {return this.data;}
  /** True when a preference file was read (or written); false means everything is still the default. */
  get saved(): boolean {return this.existed;}
  /** How the critters show when they show, whether or not they do now. */
  get shownTheater(): 'auto' | 'always' {return this.data.theater === 'off' ? this.data.theaterBeforeOff ?? defaultTheater : this.data.theater;}
  /** Toggle the latest saved choice, even after a restart or another terminal's change. */
  toggleTheater(): Promise<void> {
    return this.update(current => ({theater: current.theater === 'off' ? current.theaterBeforeOff ?? defaultTheater : 'off'}));
  }
  /** Reads the saved file; a missing file keeps the defaults and applies them. */
  async load(): Promise<Readonly<UiPreferencesData>> {
    this.publishName(await loadUserName(this.homeDir));
    const saved = await this.file.read();
    if (saved) {this.data = saved; this.existed = true;}
    this.apply();
    return this.data;
  }
  save(patch: Partial<UiPreferencesData>): Promise<void> {
    return this.update(() => patch);
  }
  private async update(change: (current: UiPreferencesData) => Partial<UiPreferencesData>): Promise<void> {
    let next!: UiPreferencesData;
    await this.file.update(saved => {
      const current = saved ?? this.data, patch = change(current);
      next = uiPreferencesSchema.parse({...current, ...patch});
      if (next.theater !== 'off') delete next.theaterBeforeOff;
      else if (current.theater !== 'off') next.theaterBeforeOff = current.theater;
      return next;
    });
    this.data = next; this.existed = true;
    this.apply();
  }
  private apply(): void {
    const {cursor, toolTint, themeBackgrounds, startPage, emblem, tagline, weather, thinkingDisplay, diffLayout, toolOutput, notify, enterKey, theater, theaterGraphics, theaterSize, theaterShadow} = this.data;
    applyUiSettings({cursor, toolTint, themeBackgrounds, startPage, emblem, tagline, weather, thinkingDisplay, diffLayout, toolOutput, notify, enterKey, theater, theaterGraphics, theaterSize, theaterShadow});
  }
}
