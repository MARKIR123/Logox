import {basename, dirname, isAbsolute, resolve, sep} from 'node:path';
import type {PermissionTarget} from './engine.js';

/** Project roots a path is judged against; `undefined` means no project is known and the whole `.logox` tree stays protected. */
export type ProjectRoots = string | readonly string[] | undefined;
/** The user home directories (as typed and canonical) whose `.logox/memory` folder holds user-level memory records. */
export type UserHomes = string | readonly string[];
const parts = (path: string) => path.split(/[\\/]/).map(part => part.toLowerCase());
const fileKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
/**
 * Exactly `<project>/.logox/bulletin.md` (the team's shared notebook) is an ordinary project file.
 * The comparison is on the normalized path only: a nested `.logox`, the user-level one or any other file in the tree does not match,
 * and a symlinked target is judged by its canonical path, which is not this file.
 */
export function isProjectBulletin(path: string, roots: ProjectRoots): boolean {
  if (roots === undefined) return false;
  return (typeof roots === 'string' ? [roots] : roots).some(root => fileKey(resolve(root, path)) === fileKey(resolve(root, '.logox', 'bulletin.md')));
}
/**
 * A Markdown record directly inside `<project>/.logox/memory/` or `<home>/.logox/memory/` (the long-term memory Anamnesis keeps and any actor may write on request).
 * Exact like the bulletin: the normalized path must be `<base>/.logox/memory/<file>.md`; a subfolder, another extension, a sibling such as `memory-x`
 * and a `..` route to anything else do not match, and a symlinked target is judged by its canonical path. The home is only compared as an absolute path.
 */
export function isMemoryRecord(path: string, roots: ProjectRoots, home?: UserHomes): boolean {
  const record = (base: string, full: string) => /\.md$/i.test(basename(full)) && basename(full).length > 3 &&
    fileKey(dirname(full)) === fileKey(resolve(base, '.logox', 'memory'));
  const projects = roots === undefined ? [] : typeof roots === 'string' ? [roots] : roots;
  const homes = home === undefined ? [] : typeof home === 'string' ? [home] : home;
  return projects.some(root => record(root, resolve(root, path))) || (isAbsolute(path) && homes.some(base => record(base, resolve(path))));
}
/**
 * Sensitive or executable entries directly under `<project>/.logox/`.
 * Everything else directly under `<project>/.logox/` is judged like an ordinary project file,
 * while `<home>/.logox/**`, nested `<dir>/.logox/**`, `.logox-ts/**`, `.logox` itself, `.git`, and credentials stay protected.
 */
const PROJECT_RUNTIME_DIRS = new Set([
  'hooks',      // executable hook scripts (`src/extensions/hooks.ts`)
  'actors',     // actor personas and configs (`src/actors/catalog.ts`)
  'skills',     // prompt skills (`src/resources/manager.ts`, `src/anamnesis/skills.ts`)
  'commands',   // custom slash command templates (`src/resources/manager.ts`)
  'memory',     // Anamnesis memory folder (direct `*.md` exempted by `isMemoryRecord`)
  'plans',      // PlanBoard plan files (`src/store/plans.ts`)
  'state',      // legacy in-project runtime journals (`src/config/project-data.ts`)
  'snapshots',  // legacy in-project undo snapshots (`src/config/project-data.ts`)
  'demo',       // legacy in-project demo journal (`src/config/project-data.ts`)
  'projects',   // user-home project data tree (in case `cwd === home`)
  'themes',     // user-home theme overlays (in case `cwd === home`)
]);
const PROJECT_RUNTIME_FILES = new Set([
  'config.toml',            // project config (`src/config/config.ts`)
  'tools.json',             // tool metadata/enablement overrides (`src/tools/registry.ts`)
  'logox.md',               // project guidelines (`src/resources/manager.ts`)
  'agents.md',              // project guidelines (`src/resources/manager.ts`)
  'claude.md',              // project guidelines (`src/resources/manager.ts`)
  'permission-mode.json',   // remembered permission mode (`src/permissions/engine.ts`)
  'actor-models.json',      // user-home actor model bindings (in case `cwd === home`)
  'models-store.json',      // user-home model pool (in case `cwd === home`)
  'tool-models.json',       // user-home Automa model bindings (in case `cwd === home`)
  'model-tiers.json',       // user-home model marks (in case `cwd === home`)
  'model-overrides.json',   // user-home per-model parameter overrides (in case `cwd === home`)
  'statusbar.json',         // user-home statusbar layout (in case `cwd === home`)
  'ui-preferences.json',    // user-home UI preferences (in case `cwd === home`)
  'kernel-preferences.json', // user-home kernel preferences (in case `cwd === home`)
  'anamnesis.json',         // user-home Anamnesis preferences (in case `cwd === home`)
  'user-profile.json',      // user-home profile (in case `cwd === home`)
  'onboarding.json',        // user-home onboarding state (in case `cwd === home`)
]);
const isPermissionsFile = (name: string) => /^(?:user-)?permissions(?:\.|$)/i.test(name);

// '.logox-ts' is retained below for stale legacy directories that may still hold credentials.
export function runtimePath(path: string, roots?: ProjectRoots, home?: UserHomes): boolean {
  const segments = parts(path);
  if (!segments.some(part => part === '.logox' || part === '.logox-ts')) return false;
  if (isProjectBulletin(path, roots) || isMemoryRecord(path, roots, home)) return false;
  if (segments.includes('.logox-ts') || roots === undefined) return true;
  const projectRoots = typeof roots === 'string' ? [roots] : roots;
  for (const root of projectRoots) {
    const full = resolve(root, path), logoxDir = resolve(root, '.logox');
    const fullKey = fileKey(full), dirKey = fileKey(logoxDir);
    if (fullKey === dirKey) return true;
    const prefix = dirKey.endsWith(sep) ? dirKey : dirKey + sep;
    if (fullKey.startsWith(prefix)) {
      const sub = full.slice(logoxDir.length + (logoxDir.endsWith(sep) ? 0 : 1)).replaceAll('\\', '/');
      const subParts = sub.split('/').filter(Boolean).map(segment => segment.toLowerCase());
      if (!subParts.length || subParts.some(segment => segment === '.logox' || segment === '.logox-ts')) return true;
      const first = subParts[0]!;
      return PROJECT_RUNTIME_DIRS.has(first) || PROJECT_RUNTIME_FILES.has(first) || isPermissionsFile(first);
    }
  }
  return true;
}
/** Fixed diagnostic code for runtime-record writes; creative (development) mode allows it, and credential and repository protection are unaffected. */
export const RUNTIME_WRITE_DANGER = 'Modifies runtime state or history records';
/** Runtime records may be inspected; real credential and repository protection cannot be lifted by a directory read. */
export function pathDanger(path: string, effect: PermissionTarget['effect'], roots?: ProjectRoots, home?: UserHomes): string | undefined {
  const segments = parts(path);
  if (segments.some(part => ['.aws', '.ssh'].includes(part) || part.startsWith('.env') ||
    /^(?:auth\.json|credentials(?:\.json|\.toml)?|id_rsa|id_ed25519)(?:$|\.)/.test(part))) return 'Target involves credentials or private keys';
  if (segments.some(part => part === '.git')) return 'Target involves repository internals';
  if (effect === 'write' && runtimePath(path, roots, home)) return RUNTIME_WRITE_DANGER;
  return;
}
export function riskyPath(path: string, effect: PermissionTarget['effect'], roots?: ProjectRoots, home?: UserHomes): boolean {
  return !!pathDanger(path, effect, roots, home) || effect !== 'read' && runtimePath(path, roots, home);
}
export function searchablePath(path: string, includeRuntime: boolean): boolean {
  return !pathDanger(path, 'read') && !parts(path).includes('legacy') && (includeRuntime || !runtimePath(path));
}
export function searchExclusions(includeRuntime: boolean): readonly string[] {
  return ['**/.git/**', '**/node_modules/**', '**/dist/**', '**/.env*', '**/.aws/**', '**/.ssh/**',
    '**/auth.json*', '**/credentials', '**/credentials.*', '**/id_rsa*', '**/id_ed25519*', '**/legacy/**', '**/LEGACY/**',
    ...(includeRuntime ? [] : ['**/.logox/**', '**/.logox-ts/**'])];
}
