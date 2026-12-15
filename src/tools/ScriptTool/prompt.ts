import {z} from 'zod';
import {dataSchemas, SCRIPT_TOOLS} from './contracts.js';
export {SCRIPT_TOOLS};

const result = z.strictObject({text: z.string(), file: z.string().optional(), fileWritten: z.boolean().optional(),
  changedFiles: z.array(z.string()).optional(), images: z.array(z.strictObject({mimeType: z.string(), path: z.string().optional()})).optional()});

// Only the JSON shapes used by the callable contracts. The executor still validates refinements.
function typeOf(schema: z.core.JSONSchema.JSONSchema | boolean): string {
  if (typeof schema === 'boolean') return 'unknown';
  if (schema.enum) return schema.enum.map(value => JSON.stringify(value)).join(' | ');
  if ('const' in schema) return JSON.stringify(schema.const);
  const choices = schema.anyOf ?? schema.oneOf;
  if (choices) return [...new Set(choices.map(typeOf))].join(' | ');
  switch (schema.type) {
    case 'integer': return 'number';
    case 'string': case 'number': case 'boolean': case 'null': return schema.type;
    case 'array': return 'Array<' + typeOf(schema.items as z.core.JSONSchema.JSONSchema) + '>';
    case 'object': return '{ ' + Object.keys(schema.properties ?? {}).sort().map(key =>
      (/^\w+$/.test(key) ? key : JSON.stringify(key)) + (schema.required?.includes(key) ? ': ' : '?: ') + typeOf(schema.properties![key]!)).join('; ') + ' }';
    default: return 'unknown';
  }
}

export function programIndex({names, partial}: {names: readonly string[]; partial: boolean}, ownerId: string): string {
  if (!names.length) return '';
  const own: string[] = [], shared: string[] = [], others: string[] = [];
  for (const name of names) {
    if (name.startsWith(ownerId + '/')) own.push(name);
    else if (!name.includes('/')) shared.push(name);
    else others.push(name);
  }
  // Count each separator with its name, allowing for the missing first separator.
  const chosen = new Set<string>();
  let remaining = 320 + 2;
  function take(group: string[], count: number, reserve = 0) {
    const candidates = group.filter(name => !chosen.has(name));
    const cost = candidates.slice(0, count).reduce((sum, name) => sum + name.length + 2, 0);
    if (cost > remaining - reserve) candidates.sort((a, b) => a.length - b.length);
    for (const name of candidates) {
      if (!count || name.length + 2 > remaining - reserve) break;
      chosen.add(name);
      remaining -= name.length + 2;
      count--;
    }
  }
  // Reserve up to three shared slots while keeping room for a personal program.
  if (own.length) take(shared, 3, Math.min(...own.map(name => name.length + 2)));
  for (const group of [own, shared, others]) take(group, 12 - chosen.size);
  const shown = [...own, ...shared, ...others].filter(name => chosen.has(name));
  const more = partial || shown.length < names.length ? ' (partial, Glob for more)' : '';
  return 'Project programs for Script use' + more + ': ' + shown.join(', ') +
    '. Inspect relevant .logox/programs/<name>.js and reuse trusted matches before rebuilding.';
}

export const PROGRAM_USAGE = 'Run a trusted project program with return use("techne/metrics", {path:"src"}). Names use lowercase letters, digits, _ and - per segment. Glob .logox/programs/**/*.js to discover. Each file is one Read page of async JS using input, tools and use; loaded once per Script. Pin one file via use(name,input,revision) from await use.revision(name).';
export const WORKER_SCRIPT_DESCRIPTION = 'Fresh async JS, no Node. ' + PROGRAM_USAGE + ' Every tools.Name(args) call uses your grant. Await calls. Only return, log and image reach you.';

const USAGE = `Compose tools in fresh async JS. No Node, direct I/O or shared state. Await calls. Promise.all allows 8 concurrent reads. Mutations serialize. Actor permissions apply. Limits: 100 calls, 50 mutations, 25 foreground Shell commands including Edit/Write run, 120s (max 600s) excluding approvals.
Use result.data for processing even when text is indexed in file. Read text pages have unnumbered lines and optional nextOffset. Only log(...values), return (~16K chars) and image(result or result.images[i]) reach you. ToolError has tool, reason, disposition (denied/error/skipped/timeout) and result. fileWritten means the edit succeeded even if run failed. tools.call supports listed tools and MCP. MCP structuredContent up to 64 KB is available as result.data.
`;

export function scriptDescription(schemas: Record<typeof SCRIPT_TOOLS[number], z.ZodType>): string {
  const signatures = SCRIPT_TOOLS.map(name => {
    const input = z.toJSONSchema(schemas[name], {io: 'input'});
    if (name === 'Shell') {
      delete input.properties?.run_in_background;
      delete input.properties?.wake;
    }
    const data = Object.hasOwn(dataSchemas, name) ? dataSchemas[name as keyof typeof dataSchemas] : undefined;
    return '  ' + name + '(args: ' + typeOf(input) + '): R' + (data ? '<' + typeOf(z.toJSONSchema(data)) + '>' : '');
  });
  return [USAGE + PROGRAM_USAGE + ' After a clean trial return use.pins() for Automa (includes executed dependencies).\n' + 'type R<T=unknown> = Promise<' + typeOf(z.toJSONSchema(result)) + ' & {data?: T}>', 'declare const tools: {', ...signatures,
    '  call(name: string, args: object): R', '}'].join('\n');
}
