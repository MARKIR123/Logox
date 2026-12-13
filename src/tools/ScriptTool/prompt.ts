import {z} from 'zod';

export const SCRIPT_TOOLS = ['Edit', 'Glob', 'Grep', 'Read', 'Shell', 'WebFetch', 'WebSearch', 'Write'] as const;
const result = z.strictObject({text: z.string(), images: z.array(z.strictObject({mimeType: z.string(), path: z.string().optional()})).optional()});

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

const USAGE = `Run a fresh async JavaScript function body for 3+ known calls, loops, fan-out or measure-then-decide work. Use a single tool directly for one call. No Node, filesystem, network or state between scripts. Await calls. Use Promise.all for independent reads (8 parallel). Mutations run in submission order. Limits: 100 calls, 50 mutations, 25 foreground Shell commands including Write/Edit run. No background jobs. Timeout 120s, up to 600s excluding approval waits.
Only return and log(value, ...) reach you (~16K characters, larger output saved). Use image(result) or image(result.images[i]) to include images. Failures throw ToolError with tool and reason. Actor permissions apply to every call. Use tools.call(name, args) for deferred tools or MCP, e.g. image(await tools.call("mcp", {server:"playwright",action:"call",tool:"browser_take_screenshot",arguments:{clip:{x:0,y:0,width:320,height:180}}})). No other tools.
`;

export function scriptDescription(schemas: Record<typeof SCRIPT_TOOLS[number], z.ZodType>): string {
  const signatures = SCRIPT_TOOLS.map(name => {
    const input = z.toJSONSchema(schemas[name], {io: 'input'});
    if (name === 'Shell') {
      delete input.properties?.run_in_background;
      delete input.properties?.wake;
    }
    return '  ' + name + '(args: ' + typeOf(input) + '): Promise<ToolResult>';
  });
  return [USAGE + 'type ToolResult = ' + typeOf(z.toJSONSchema(result)), 'declare const tools: {', ...signatures,
    '  call(name: string, args: object): Promise<ToolResult>', '}'].join('\n');
}
