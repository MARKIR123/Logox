import {readdir, stat} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import type {ActorContext} from '../../../actors/ensemble.js';
import {patternsOverlap} from '../../ownership.js';
import {canonicalPath, within} from '../AutomaTool/paths.js';
import type {TaskSpec} from './ActorTool.js';

/** Maximum model turns the brief check may take before it must Finish with what it has. */
export const BRIEF_CHECK_MAX_TURNS = 4;
/** Modest output/reasoning token cap per turn for the brief check. */
export const BRIEF_CHECK_MAX_TOKENS = 8192;
/** Wall-clock timeout (ms) for a brief check; a stalled check times out and lets the dispatch proceed. */
export const BRIEF_CHECK_TIMEOUT_MS = 90_000;
/** Maximum project paths included in the up-front listing given to the brief check. */
export const BRIEF_CHECK_LISTING_LIMIT = 200;

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);
const BARE_FILE_PATTERN = /^[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|toml|yaml|yml|md|txt|html|htm|css|scss|less|svg|png|jpe?g|webp|gif|py|rs|go|sh|ps1|bat|sql|xml|csv|env|lock|cfg|ini|vue|svelte|c|cpp|h|hpp|java|rb|php|pdf|wasm)$/i;
const PATH_EXTENSION_PATTERN = /\.[A-Za-z0-9]{1,8}$/;
const MAX_NAMED_PATHS = 100;

export interface BriefCheckNamedPath {
  readonly path: string;
  readonly status: 'exists' | 'directory' | 'missing' | 'outside';
}

export interface BriefCheckWorkspace {
  /** Bounded BFS listing of project-relative paths (directories end with `/`), skipping ignored folders. */
  readonly files: readonly string[];
  /** True when the listing hit its path cap. */
  readonly truncated?: boolean | undefined;
  /** Existence check for paths named in the briefs (`owns`, `prompt`, `acceptance`). */
  readonly namedPaths: readonly BriefCheckNamedPath[];
}

/** One new task as the brief check reads it. */
export interface BriefCheckTask {
  readonly ownerId: string;
  readonly title: string;
  readonly prompt: string;
  readonly owns: readonly string[];
  readonly acceptance: readonly string[];
  readonly after: readonly string[];
  /** The plan node the task carries out, when it names one: what the plan says about it, to compare with the brief. */
  readonly node?: {readonly id: string; readonly title: string; readonly owner: string; readonly acceptance: readonly string[]} | undefined;
}
export interface BriefCheckInput {
  readonly tasks: readonly BriefCheckTask[];
  /** The display names of the companions that receive the briefs. */
  readonly companions: readonly string[];
  /** Authoritative workspace facts (project listing and named-path existence) supplied up front by `Tools.runBriefCheck()`. */
  readonly workspace?: BriefCheckWorkspace | undefined;
}

/** What the check found: `clear`, `blocked` with the numbered gaps, or `failed` (never blocks a dispatch) with a one-line reason. */
export type BriefCheckOutcome =
  | {readonly status: 'clear'}
  | {readonly status: 'blocked'; readonly gaps: string}
  | {readonly status: 'failed'; readonly reason: string};

/** Runs the check; supplied by the application (`Tools.runBriefCheck()`), absent in minimal setups, where no check runs. */
export type BriefChecker = (input: BriefCheckInput, context: ActorContext) => Promise<BriefCheckOutcome>;

type BriefCheckTaskLike = Pick<TaskSpec, 'prompt' | 'resumeTask' | 'owns' | 'acceptance' | 'after'>;

/**
 * The check runs only for multi-task batches of new tasks (never single-companion dispatches or `resumeTask`)
 * that have ordering dependencies (`after`) or share/overlap workspace paths across tasks.
 */
export function briefCheckNeeded(tasks: readonly BriefCheckTaskLike[], cwd = process.cwd()): boolean {
  const fresh = tasks.filter(task => !task.resumeTask);
  if (fresh.length < 2) return false;
  if (fresh.some(task => (task.after?.length ?? 0) > 0)) return true;
  const perTask = fresh.map(task => {
    const paths = extractNamedPaths([{owns: task.owns ?? [], prompt: task.prompt, acceptance: task.acceptance ?? []}]);
    for (const owned of task.owns ?? []) {
      const trimmed = owned.trim();
      if (trimmed && !paths.includes(trimmed)) paths.push(trimmed);
    }
    return paths;
  });
  for (let i = 0; i < perTask.length; i++) {
    for (let j = i + 1; j < perTask.length; j++) {
      if (perTask[i]!.some(left => perTask[j]!.some(right => patternsOverlap(left, right, cwd)))) return true;
    }
  }
  return false;
}

function cleanCandidate(raw: string): string | undefined {
  let text = raw.trim().replace(/^[`'"(\[{<]+/, '').replace(/[`'")\]}>,;:.!?]+$/, '');
  text = text.replace(/:\d+(?::\d+)?$/, '');
  if (!text || text === '.' || text === '..' || text === '/') return undefined;
  if (/^(?:https?:|file:|mailto:|#)/i.test(text)) return undefined;
  if (/[*?<>${}]|\.\.\./.test(text)) return undefined;
  text = text.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!text || /^\d+(?:[./]\d+)+$/.test(text)) return undefined;
  return text;
}

function looksLikePath(text: string, inBackticks: boolean): boolean {
  if (text.includes('/')) {
    if (inBackticks) return true;
    if (PATH_EXTENSION_PATTERN.test(text)) return true;
    if (/^(?:\.\.?\/|\/|[A-Za-z]:\/)/.test(text)) return true;
    if (text.endsWith('/')) return true;
    return text.split('/').filter(Boolean).length >= 3;
  }
  return BARE_FILE_PATTERN.test(text) && !/^v?\d+\.\d+/i.test(text);
}

/** Extracts deduplicated workspace path references from `owns`, `prompt` and `acceptance` fields. */
export function extractNamedPaths(tasks: readonly Pick<BriefCheckTask, 'owns' | 'prompt' | 'acceptance'>[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string, explicit: boolean, inBackticks = false) => {
    if (found.length >= MAX_NAMED_PATHS) return;
    const cleaned = cleanCandidate(raw);
    if (!cleaned) return;
    if (!explicit && !looksLikePath(cleaned, inBackticks)) return;
    const key = process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(cleaned);
  };
  const scanText = (text: string) => {
    for (const match of text.matchAll(/`([^`\r\n]+)`/g)) {
      const inner = match[1]!.trim();
      if (inner && !/\s/.test(inner)) add(inner, false, true);
    }
    for (const token of text.split(/\s+/)) {
      if (token) add(token, false, false);
    }
  };
  for (const task of tasks) {
    for (const entry of task.owns) add(entry, true);
    scanText(task.prompt);
    for (const item of task.acceptance) scanText(item);
  }
  return found;
}

/** Builds the authoritative up-front workspace snapshot: bounded BFS project listing (skipping ignored folders) plus named-path existence. */
export async function inspectBriefCheckWorkspace(cwd: string, tasks: readonly BriefCheckTask[], limit = BRIEF_CHECK_LISTING_LIMIT): Promise<BriefCheckWorkspace> {
  const root = canonicalPath(cwd);
  const files: string[] = [];
  let truncated = false;
  const queue: string[] = [''];
  while (queue.length && !truncated) {
    const relDir = queue.shift()!;
    let entries;
    try {entries = await readdir(relDir ? join(root, relDir) : root, {withFileTypes: true});}
    catch {continue;}
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (files.length >= limit) {truncated = true; break;}
      if (entry.isDirectory()) {
        files.push(rel + '/');
        queue.push(rel);
      } else {
        files.push(rel);
      }
    }
  }
  const namedPaths: BriefCheckNamedPath[] = [];
  for (const candidate of extractNamedPaths(tasks)) {
    const lexical = resolve(cwd, candidate);
    const canonical = canonicalPath(lexical);
    if (!within(root, lexical) || !within(root, canonical)) {
      namedPaths.push({path: candidate, status: 'outside'});
      continue;
    }
    try {
      const info = await stat(canonical);
      namedPaths.push({path: candidate, status: info.isDirectory() ? 'directory' : 'exists'});
    } catch {
      namedPaths.push({path: candidate, status: 'missing'});
    }
  }
  return {files, ...(truncated ? {truncated: true} : {}), namedPaths};
}

/** The worker's one message: workspace facts up front (when supplied), every task's fields, verbatim, and who receives them. */
export function renderBriefCheckInput(input: BriefCheckInput): string {
  const list = (items: readonly string[]) => items.length ? '\n' + items.map(item => '- ' + item.replace(/\s+/g, ' ')).join('\n') : ' none';
  const workspaceLines: string[] = [];
  if (input.workspace) {
    workspaceLines.push('## Project files (authoritative)');
    if (input.workspace.files.length) {
      for (const file of input.workspace.files) workspaceLines.push('- ' + file);
      if (input.workspace.truncated) workspaceLines.push(`... (truncated at ${input.workspace.files.length} paths)`);
    } else {
      workspaceLines.push('(empty directory)');
    }
    workspaceLines.push('');
    if (input.workspace.namedPaths.length) {
      workspaceLines.push('## Named paths');
      for (const item of input.workspace.namedPaths) {
        const label = item.status === 'directory' ? 'exists (directory)' : item.status === 'outside' ? 'outside project root' : item.status;
        workspaceLines.push(`- ${item.path}: ${label}`);
      }
      workspaceLines.push('');
    }
  }
  const tasks = input.tasks.map((task, index) => [`## Task ${index + 1}: ${task.title}`, `Companion: ${task.ownerId}`, 'Prompt:', task.prompt,
    'Owns:' + list(task.owns), 'Acceptance:' + list(task.acceptance), 'After:' + list(task.after),
    ...task.node ? [`Plan node ${task.node.id}: ${task.node.title} (owner ${task.node.owner})`, 'Plan acceptance:' + list(task.node.acceptance)] : []].join('\n'));
  return [`Companions receiving these briefs: ${input.companions.join(', ')}.`, '', ...workspaceLines, ...tasks.flatMap(task => [task, ''])].join('\n').trimEnd();
}
