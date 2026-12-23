import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {applyTheme, defaultPalette, isThemeColorKey, resolveThemeColors, setActiveTheme, themeColorValueSchema, type ThemeFamily, type ThemeOverrides, type ThemePalette} from './theme-palette.js';

/**
 * Theme palettes are data, not code: shipped JSON lives in `src/config/themes/`
 * and users overlay their own files from `~/.logox/themes/`.
 */
export const DEFAULT_THEME = 'logox-dark';
export function defaultTheme(family: ThemeFamily): string {return family === 'classic' ? DEFAULT_THEME : 'moonlight';}
export function themeFamilyLabel(family: ThemeFamily): string {return family === 'classic' ? 'Classic' : 'Retro Modern';}

const themeFileSchema = z.strictObject({
  base: z.string().min(1).optional(),
  colors: z.record(z.string(), themeColorValueSchema).default({}),
});

export interface ThemeFile {
  readonly name: string;
  readonly base?: string;
  readonly colors: Readonly<Record<string, string>>;
  /** Where the file came from; a user file of a shipped name replaces it and counts as the user's. */
  readonly source: 'shipped' | 'user';
}

export interface ThemeIssue {readonly file: string; readonly message: string;}

export type CursorStyleName = 'Block █' | 'Underline _' | 'Bar |';

const issues: ThemeIssue[] = [];

/** Bad user theme files never abort startup; this reports what was skipped. */
export function themeIssues(): readonly ThemeIssue[] {
  return issues;
}

const builtinDir = () => {
  const local = fileURLToPath(new URL('./themes/', import.meta.url));
  if (existsSync(local)) return local;
  const bundled = fileURLToPath(new URL('../src/config/themes/', import.meta.url));
  return existsSync(bundled) ? bundled : local;
};

let registry: Record<ThemeFamily, Map<string, ThemeFile>> | undefined;
function familyThemes(family: ThemeFamily): Map<string, ThemeFile> {
  if (!registry) loadThemePresets();
  return registry![family];
}

function lookupTheme(themes: ReadonlyMap<string, ThemeFile>, name: string): ThemeFile | undefined {
  const normalized = name.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return themes.get(name) ?? themes.get(normalized);
}

function readDirectory(dir: string, strict: boolean): Map<string, ThemeFile> {
  const themes = new Map<string, ThemeFile>();
  if (!existsSync(dir)) return themes;
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const path = join(dir, entry.name), name = entry.name.slice(0, -'.json'.length);
    try {
      const parsed = themeFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
      const colors: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed.colors)) {
        if (!isThemeColorKey(key)) {
          issues.push({file: path, message: 'unknown color key: ' + key});
          continue;
        }
        colors[key] = value;
      }
      themes.set(name, {name, ...(parsed.base ? {base: parsed.base} : {}), colors, source: strict ? 'shipped' : 'user'});
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (strict) throw new Error('Invalid built-in theme ' + path + ': ' + message);
      issues.push({file: path, message});
    }
  }
  return themes;
}

/**
 * Ship order: the shipped themes first (alphabetical), then the default theme a
 * user file may override. Re-reading is cheap and keeps the registry honest.
 */
export function loadThemePresets(home: string = homedir()): readonly ThemeFile[] {
  issues.length = 0;
  const builtins = readDirectory(builtinDir(), true);
  for (const theme of builtins.values()) resolveThemeColors(flatten(theme, builtins));
  const users = readDirectory(join(home, '.logox', 'themes'), false);
  const themes = new Map([...builtins, ...users]);
  // Validate parents first, including user overrides reached through shipped bases.
  // A child must see a parent's shipped fallback, not be discarded for its bad override.
  const ordered: string[] = [], visited = new Set<string>();
  const orderParentsFirst = (name: string): void => {
    if (visited.has(name)) return;
    visited.add(name);
    const fallback = lookupTheme(builtins, name);
    for (const base of [themes.get(name)?.base, fallback?.base, fallback && fallback.name !== name ? fallback.name : undefined]) {
      const parent = base ? lookupTheme(themes, base) : undefined;
      if (parent) orderParentsFirst(parent.name);
    }
    if (users.has(name)) ordered.push(name);
  };
  for (const name of users.keys()) orderParentsFirst(name);
  for (let pass = 0; pass <= users.size; pass++) {
    let changed = false;
    for (const name of ordered) {
      const theme = themes.get(name);
      if (!theme || theme === builtins.get(name)) continue;
      try {resolveThemeColors(flatten(theme, themes));}
      catch (error) {
        issues.push({file: join(home, '.logox', 'themes', name + '.json'), message: error instanceof Error ? error.message : 'Invalid theme references'});
        const builtin = builtins.get(name);
        if (builtin) themes.set(name, builtin); else themes.delete(name);
        changed = true;
      }
    }
    if (!changed) break;
  }
  // Separate namespace: even a user file named moonlight belongs to Classic.
  const retro = readDirectory(join(builtinDir(), 'retro-modern'), true);
  for (const theme of retro.values()) resolveThemeColors(flatten(theme, retro));
  registry = {classic: themes, 'retro-modern': retro};
  return listThemes();
}

export function listThemes(family: ThemeFamily = 'classic'): readonly ThemeFile[] {
  const first = defaultTheme(family);
  return [...familyThemes(family).values()].sort((a, b) => a.name === first ? -1 : b.name === first ? 1 : a.name.localeCompare(b.name));
}

/** One row of the `/theme` page: a usable theme, or a file that failed to load with the reason. */
export interface ThemeListing {
  readonly name: string;
  readonly source: 'shipped' | 'user';
  /** Why the file is not usable; absent for a usable theme. */
  readonly unavailable?: string;
}

/**
 * The themes of the `/theme` page: shipped ones first in their usual order, then the user's, then user files that failed to load
 * (with their reason; they cannot be chosen). Unknown colour keys only drop that key, so they are not failures.
 */
export function themeListing(family: ThemeFamily = 'classic'): readonly ThemeListing[] {
  const themes = listThemes(family);
  const usable = [...themes.filter(theme => theme.source === 'shipped'), ...themes.filter(theme => theme.source === 'user')]
    .map((theme): ThemeListing => ({name: theme.name, source: theme.source}));
  if (family !== 'classic') return usable;
  const failed = themeIssues().filter(issue => !issue.message.startsWith('unknown color key'))
    .map((issue): ThemeListing => ({name: basename(issue.file, '.json'), source: 'user', unavailable: (issue.message.split('\n')[0] ?? issue.message).slice(0, 120)}));
  return [...usable, ...failed];
}

export function resolveTheme(name: string, family: ThemeFamily = 'classic'): ThemeFile | undefined {
  return lookupTheme(familyThemes(family), name);
}

/** `base` chains are flattened root-first so a file only lists its own deltas. */
function flatten(theme: ThemeFile, themes: ReadonlyMap<string, ThemeFile>): ThemeOverrides {
  const chain: ThemeFile[] = [], seen = new Set<string>();
  let current: ThemeFile | undefined = theme;
  while (current) {
    if (seen.has(current.name)) throw new Error('Circular theme inheritance: ' + current.name);
    if (chain.length >= 16) throw new Error('Theme inheritance exceeds 16 levels: ' + theme.name);
    seen.add(current.name); chain.unshift(current);
    if (!current.base) break;
    const base: string = current.base;
    current = lookupTheme(themes, base);
    if (!current) throw new Error('Unknown base theme: ' + base);
  }
  const merged: Record<string, string> = {};
  for (const item of chain) Object.assign(merged, item.colors);
  return merged as ThemeOverrides;
}

export function themeBackgroundFor(name: string, family: ThemeFamily = 'classic'): string {
  const theme = resolveTheme(name, family);
  if (!theme) return defaultPalette.bg;
  try {return resolveThemeColors(flatten(theme, familyThemes(family))).bg;}
  catch {return defaultPalette.bg;}
}

export function applyThemePreset(name: string, family: ThemeFamily = 'classic'): ThemePalette {
  const theme = resolveTheme(name, family) ?? resolveTheme(defaultTheme(family), family);
  const colors = theme && flatten(theme, familyThemes(family));
  setActiveTheme(theme?.name ?? defaultTheme(family), family);
  return applyTheme(colors);
}

export const cursorEscapes: Record<CursorStyleName, string> = {
  'Block █': '\x1b[2 q',
  'Underline _': '\x1b[4 q',
  'Bar |': '\x1b[6 q',
};

export function applyCursorStyle(name: CursorStyleName, stream: {write(data: string): void} = process.stdout): void {
  const esc = cursorEscapes[name];
  if (esc && stream && typeof stream.write === 'function') {
    stream.write(esc);
  }
}
