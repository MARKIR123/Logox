import {diffLines} from 'diff';
import type {ScriptCall} from '../../runtime/contracts.js';
import type {ToolResult} from '../types.js';
import {z} from 'zod';
import type {CanonicalToolName} from '../types.js';

/** Only these built-ins cross the Script bridge. Scheduling and the guest API use the same list. */
const contracts = {
  Edit: 'file', Glob: 'read', Grep: 'read', Read: 'read', Shell: 'shell',
  WebFetch: 'read', WebSearch: 'read', Write: 'file',
} as const satisfies Partial<Record<CanonicalToolName, string>>;
type ScriptName = keyof typeof contracts;
export const SCRIPT_TOOLS = Object.keys(contracts).sort() as ScriptName[];
export function scriptKind(name: string) {
  return Object.hasOwn(contracts, name) ? contracts[name as ScriptName] : undefined;
}

/** JSON projections built from native values, never parsed back out of terminal text. */
export const dataSchemas = {
  Read: z.strictObject({lines: z.array(z.string()), nextOffset: z.number().optional()}),
  Glob: z.strictObject({paths: z.array(z.string()), limited: z.boolean()}),
  Grep: z.strictObject({rows: z.array(z.strictObject({
    path: z.string(), count: z.number().optional(), line: z.number().optional(),
    text: z.string().optional(), context: z.boolean().optional(), clipped: z.boolean().optional(),
  })), limited: z.boolean()}),
  Shell: z.strictObject({exitCode: z.number().optional(), stdout: z.string(), stderr: z.string()}),
  WebFetch: z.strictObject({url: z.string(), file: z.string()}),
  WebSearch: z.strictObject({urls: z.array(z.string())}),
} satisfies Partial<Record<ScriptName, z.ZodType>>;
export type ScriptData<K extends keyof typeof dataSchemas = keyof typeof dataSchemas> = z.infer<(typeof dataSchemas)[K]>;

/** Bound diff work on large replacements. Missing stats never change whether a save succeeds. */
export function scriptFileStats(before: string, after: string): Pick<ToolResult, 'fileStats'> {
  if (!before) {
    let added = Number(!!after && !after.endsWith('\n'));
    for (let i = after.indexOf('\n'); i >= 0; i = after.indexOf('\n', i + 1)) added++;
    return {fileStats: {added, removed: 0}};
  }
  if (before.length + after.length > 2 * 1024 * 1024) return {};
  const changes = diffLines(before, after, {stripTrailingCr: true, maxEditLength: 2048, timeout: 40});
  if (!changes) return {};
  let added = 0, removed = 0;
  for (const part of changes) {
    if (part.added) added += part.count;
    if (part.removed) removed += part.count;
  }
  return {fileStats: {added, removed}};
}

export function scriptFacts(name: string, result: ToolResult): ScriptCall['facts'] {
  const data = result.scriptData;
  const facts: NonNullable<ScriptCall['facts']> = {};
  if (result.fileStats) facts.file = {stats: result.fileStats};
  if ((name === 'Shell' || result.fileWritten) && data && 'exitCode' in data && typeof data.exitCode === 'number') facts.command = {exitCode: data.exitCode};
  if (name === 'Glob' && data && 'paths' in data && Array.isArray(data.paths)) facts.search = {files: data.paths.length};
  if (name === 'Grep' && data && 'rows' in data && Array.isArray(data.rows)) {
    const paths = new Set<string>();
    for (const row of data.rows) {
      if (row && typeof row === 'object' && 'path' in row && typeof row.path === 'string') paths.add(row.path);
    }
    facts.search = {files: paths.size};
  }
  return Object.keys(facts).length ? facts : undefined;
}
