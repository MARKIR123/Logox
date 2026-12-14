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
