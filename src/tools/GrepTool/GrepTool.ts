import {defineTool} from '../metadata.js';
import {diagnoseGrep} from './diagnostic.js';
import {GREP_DESCRIPTION} from './prompt.js';
import {lstat, realpath, stat, readdir, readFile} from 'node:fs/promises';
import {basename, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {z} from 'zod';
import {pathArg, type ToolResult} from '../types.js';
import {runtimePath, searchablePath, searchExclusions} from '../../permissions/paths.js';
import {runProcess} from '../process.js';
import {normalizeAliases} from '../aliases.js';
import {resolveRgPath} from './rg-path.js';
import {contentRow, DEFAULT_HEAD_LIMIT, grepResult} from './results.js';
import type {ScriptData} from '../ScriptTool/contracts.js';

const grepArgs = z.strictObject({
  pattern: z.string().min(1).describe('The regular expression pattern to search for in file contents'),
  path: pathArg.optional().describe('File or directory to search in. Defaults to the current working directory.'),
  glob: z.string().optional().describe('Glob pattern to filter files (e.g. "*.js", "**/*.tsx")'),
  output_mode: z.enum(['content', 'files_with_matches', 'count']).optional()
    .describe('Output mode: "content" shows matching lines, "files_with_matches" shows file paths, "count" shows match counts. Defaults to "files_with_matches".'),
  '-B': z.number().int().nonnegative().optional().describe('Number of lines to show before each match (content mode only)'),
  '-A': z.number().int().nonnegative().optional().describe('Number of lines to show after each match (content mode only)'),
  '-C': z.number().int().nonnegative().optional().describe('Number of lines to show before and after each match (content mode only)'),
  '-n': z.boolean().optional().describe('Show line numbers in content mode (default true)'),
  '-i': z.boolean().optional().describe('Case insensitive search'),
  type: z.string().optional().describe('File type to search (e.g. "js", "py")'),
  head_limit: z.number().int().min(1).max(5000).optional().describe('Stop at N records, including context. Defaults to 250.'),
  multiline: z.boolean().optional().describe('Enable multiline mode, where "." matches newlines'),
});

/** Deprecated aliases: `limit` maps to `head_limit`; `offset` is ignored during the migration window. */
export const grepSchema = z.preprocess(value => {
  const normalized = normalizeAliases(value, {limit: 'head_limit'});
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return normalized;
  const result = {...(normalized as Record<string, unknown>)};
  delete result.offset;
  return result;
}, grepArgs);

export type GrepArgs = z.infer<typeof grepArgs>;

function inside(root: string, path: string): boolean {
  const remainder = relative(root, path);
  return !isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith('..' + sep);
}

function globRegExp(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!;
    if (char === '*') {
      if (glob[index + 1] === '*') {
        source += '.*';
        index++;
      } else source += '[^/\\\\]*';
    } else if (char === '?') source += '.';
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + source + '$');
}

function displayPath(base: string, file: string): string {
  return relative(base, file).replaceAll('\\', '/');
}

function fallbackExcluded(name: string, includeRuntime: boolean): boolean {
  if (name === 'node_modules' || name === '.git') return true;
  return !includeRuntime && (name === '.logox' || name === '.Logox');
}

async function executeJsGrep(
  args: GrepArgs,
  canonicalPath: string,
  cwd: string,
  includeRuntime: boolean,
  signal: AbortSignal
): Promise<ToolResult> {
  const mode = args.output_mode ?? 'files_with_matches';
  const headLimit = args.head_limit ?? DEFAULT_HEAD_LIMIT;
  const base = await realpath(cwd).catch(() => cwd);
  const flags = 'u' + (args['-i'] ? 'i' : '') + (args.multiline ? 's' : '');
  let regex: RegExp;
  try {
    regex = new RegExp(args.pattern, flags);
  } catch {
    regex = new RegExp(args.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  }
  const globalRegex = args.multiline ? new RegExp(regex.source, flags + 'g') : undefined;
  const glob = args.glob ? globRegExp(args.glob) : undefined;
  const matches: ScriptData<'Grep'>['rows'] = [];

  const searchFile = async (file: string): Promise<void> => {
    if (signal.aborted || matches.length >= headLimit) return;
    if (glob && !glob.test(displayPath(base, file)) && !glob.test(relative(canonicalPath, file).replaceAll('\\', '/'))) return;
    let content: string;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      return;
    }
    const lines = content.split(/\r?\n/);
    if (mode === 'files_with_matches') {
      if (regex.test(args.multiline ? content : lines.join('\n'))) matches.push({path: displayPath(base, file)});
      return;
    }
    if (mode === 'count') {
      const count = globalRegex ? (content.match(globalRegex)?.length ?? 0)
        : lines.reduce((total, line) => total + (regex.test(line) ? 1 : 0), 0);
      if (count) matches.push({path: displayPath(base, file), count});
      return;
    }
    for (let index = 0; index < lines.length; index++) {
      if (matches.length >= headLimit) break;
      if (!regex.test(lines[index]!)) continue;
      matches.push(contentRow(displayPath(base, file), index + 1, lines[index]!));
    }
  };

  const walk = async (directory: string): Promise<void> => {
    if (signal.aborted || matches.length >= headLimit) return;
    const entries = await readdir(directory, {withFileTypes: true}).catch(() => []);
    for (const entry of entries) {
      if (signal.aborted || matches.length >= headLimit) break;
      const full = resolve(directory, entry.name);
      if (!searchablePath(full, includeRuntime) || fallbackExcluded(entry.name, includeRuntime)) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) await searchFile(full);
    }
  };

  const pathStat = await stat(canonicalPath).catch(() => null);
  if (!pathStat) return {text: 'Path not found: ' + canonicalPath + '. Use Glob to locate it, then pass the existing file or directory in path.', isError: true};
  if (pathStat.isFile()) await searchFile(canonicalPath);
  else await walk(canonicalPath);

  return grepResult(matches, matches.length >= headLimit, args);
}

function commonArgs(args: GrepArgs, includeRuntime: boolean): string[] {
  return [
    '--no-config',
    '--hidden',
    '--no-ignore',
    ...(args.glob ? ['--glob', args.glob] : []),
    ...(args.type ? ['--type', args.type] : []),
    ...(args['-i'] ? ['--ignore-case'] : []),
    ...(args.multiline ? ['--multiline', '--multiline-dotall'] : []),
    ...(args['-B'] !== undefined ? ['-B', String(args['-B'])] : []),
    ...(args['-A'] !== undefined ? ['-A', String(args['-A'])] : []),
    ...(args['-C'] !== undefined ? ['-C', String(args['-C'])] : []),
    ...searchExclusions(includeRuntime).flatMap(pattern => ['--iglob', '!' + pattern]),
  ];
}

export async function executeGrep(
  args: GrepArgs,
  canonicalPath: string,
  originalPath: string,
  cwd: string,
  signal: AbortSignal = new AbortController().signal,
  memoryBases: readonly string[] = [],
): Promise<ToolResult> {
  // Memory stores are created on the first write. Searching an empty store must
  // neither create a project directory nor mask a missing file or an outside link.
  if (basename(originalPath).toLowerCase() === 'memory') {
    const memoryRoot = (dir: string) => memoryBases.some(base => relative(join(base, '.logox', 'memory'), dir) === '');
    if (memoryRoot(originalPath) && memoryRoot(canonicalPath)) {
      try {await lstat(originalPath);}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return grepResult([], false, args);
        throw error;
      }
    }
  }
  const includeRuntime = runtimePath(originalPath) || runtimePath(canonicalPath);
  const mode = args.output_mode ?? 'files_with_matches';
  const headLimit = args.head_limit ?? DEFAULT_HEAD_LIMIT;
  const rg = resolveRgPath();
  const base = await realpath(cwd).catch(() => cwd);

  try {
    if (mode === 'content') {
      const rowSchema = z.object({
        type: z.enum(['match', 'context']),
        data: z.object({
          path: z.object({text: z.string()}),
          line_number: z.number(),
          lines: z.object({text: z.string()}),
        }),
      });
      const output: ScriptData<'Grep'>['rows'] = [];
      const result = await runProcess(
        rg,
        [...commonArgs(args, includeRuntime), '--json', '--regexp', args.pattern, '--', canonicalPath],
        cwd,
        signal,
        30_000,
        64_000,
        line => {
          if (output.length >= headLimit) return false;
          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            return true;
          }
          const row = rowSchema.safeParse(raw);
          if (!row.success) return true;
          const {data, type} = row.data;
          if (!searchablePath(data.path.text, includeRuntime)) return true;
          const file = resolve(cwd, data.path.text);
          const shown = displayPath(base, file);
          output.push(contentRow(shown, data.line_number, data.lines.text, type === 'context'));
          return output.length < headLimit;
        }
      );
      if (result.code !== 0 && result.code !== 1) throw new Error(result.stderr || `rg search failed (exit ${result.code}). Check path with Glob and retry with a narrower pattern.`);
      return grepResult(output, output.length >= headLimit, args);
    }

    const flag = mode === 'count' ? '--count' : '--files-with-matches';
    // Read complete path records. The process stdout preview can discard the middle of a large listing.
    const records: string[] = [];
    const result = await runProcess(
      rg,
      [...commonArgs(args, includeRuntime), flag, '--with-filename', '--regexp', args.pattern, '--', canonicalPath],
      cwd,
      signal,
      30_000,
      64_000,
      line => {
        if (line.trim()) records.push(line.replace(/\r$/, ''));
        return records.length < headLimit;
      }
    );
    if (result.code !== 0 && result.code !== 1) throw new Error(result.stderr || `rg search failed (exit ${result.code}). Check path with Glob and retry with a narrower pattern.`);
    const items: ScriptData<'Grep'>['rows'] = [];
    // Bound in-flight filesystem calls even at head_limit=5000. Preserve ripgrep's record order.
    const batchSize = 32;
    for (let start = 0; start < records.length; start += batchSize) {
      signal.throwIfAborted();
      const rows = await Promise.all(records.slice(start, start + batchSize).map(async line => {
        const separator = mode === 'count' ? line.lastIndexOf(':') : -1;
        const file = separator > 0 ? line.slice(0, separator) : line;
        if (!searchablePath(file, includeRuntime)) return;
        const canonical = await realpath(resolve(cwd, file)).catch(() => undefined);
        if (!canonical || !searchablePath(canonical, includeRuntime) || !inside(canonicalPath, canonical)) return;
        return {path: displayPath(base, canonical), ...(separator > 0 ? {count: Number(line.slice(separator + 1))} : {})};
      }));
      signal.throwIfAborted();
      for (const row of rows) if (row) items.push(row);
    }
    return grepResult(items, records.length >= headLimit, args);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || String(error).includes('ENOENT')) {
      return executeJsGrep(args, canonicalPath, cwd, includeRuntime, signal);
    }
    throw error;
  }
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Grep', category: 'core', roles: 'all', terminalVisibility: 'card', readOnly: true, description: 'Regex search in file contents via built-in ripgrep'};
export const tool = defineTool({metadata, schema: grepSchema, description: GREP_DESCRIPTION, diagnose: diagnoseGrep});
