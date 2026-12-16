import {defineTool} from '../metadata.js';
import {diagnoseGlob} from './diagnostic.js';
import {GLOB_DESCRIPTION} from './prompt.js';
import {glob, lstat, realpath} from 'node:fs/promises';
import {isAbsolute, join, relative, sep} from 'node:path';
import {z} from 'zod';
import {pathArg, type ToolResult} from '../types.js';
import {runtimePath, searchablePath} from '../../permissions/paths.js';

export const globSchema = z.strictObject({
  pattern: z.string().min(1).describe('The glob pattern to match files against'),
  path: pathArg.optional().describe('The directory to search in. Defaults to the current working directory.'),
});

export type GlobArgs = z.infer<typeof globSchema>;

function inside(root: string, path: string): boolean {
  const remainder = relative(root, path);
  return !isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith('..' + sep);
}

export async function executeGlob(
  args: GlobArgs,
  canonicalPath: string,
  originalPath: string,
  signal?: AbortSignal
): Promise<ToolResult> {
  if (isAbsolute(args.pattern) || args.pattern.split(/[\\/]/).includes('..')) {
    throw new Error('pattern must be relative to target directory. Put the directory in path and pass a relative pattern such as "**/*.ts".');
  }
  const results: string[] = [];
  const includeRuntime = runtimePath(originalPath) || runtimePath(canonicalPath) || runtimePath(args.pattern);

  // Overlap independent filesystem checks, never reading past the remaining candidate budget.
  const batch: string[] = [];
  const flush = async () => {
    const files = await Promise.all(batch.map(async candidate => {
      const full = join(canonicalPath, candidate);
      if (!searchablePath(full, includeRuntime) || !(await lstat(full)).isFile()) return false;
      return inside(canonicalPath, await realpath(full));
    }));
    signal?.throwIfAborted();
    for (const [index, ok] of files.entries()) if (ok) results.push(batch[index]!);
    batch.length = 0;
  };
  signal?.throwIfAborted();
  for await (const candidate of glob(args.pattern, {
    cwd: canonicalPath,
    exclude: candidate =>
      !searchablePath(candidate, includeRuntime) ||
      candidate.split(/[\\/]/).some(part => ['node_modules', 'dist'].includes(part.toLowerCase())),
  })) {
    signal?.throwIfAborted();
    batch.push(candidate);
    if (batch.length >= Math.min(32, 1000 - results.length)) await flush();
    if (results.length >= 1000) break;
  }
  if (batch.length) await flush();

  return globResult(results.sort().slice(0, DISPLAY_LIMIT), results.length > DISPLAY_LIMIT);
}

const DISPLAY_LIMIT = 200;
export function globResult(paths: string[], limited: boolean): ToolResult {
  return {
    text: (paths.join('\n') || 'No matches found.') + (limited ? '\n(Limit: ' + DISPLAY_LIMIT + ' paths; narrow the pattern.)' : ''),
    facts: {search: {mode: 'glob', files: paths.length, matches: paths.length, context: 0, clipped: 0, limited, limit: DISPLAY_LIMIT}},
    scriptData: {paths, limited},
    isError: false,
  };
}

export const metadata: import('../metadata.js').ToolMetadataInput = {name: 'Glob', category: 'core', roles: 'all', terminalVisibility: 'card', readOnly: true, description: 'Fast pattern matching of file paths'};
export const tool = defineTool({metadata, schema: globSchema, description: GLOB_DESCRIPTION, diagnose: diagnoseGlob});
