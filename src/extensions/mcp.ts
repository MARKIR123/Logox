import {ChildBudget} from '../host/child-budget.js';
import {DIRECTOR_ID} from '../runtime/director-id.js';
import {skippedForSteer} from '../runtime/steer.js';
import type {ValidateFunction} from 'ajv';
import {z} from 'zod';
import type {ActorContext} from '../actors/ensemble.js';
import type {ImageBlock, ToolCall, ToolDefinition} from '../runtime/messages.js';
import type {ToolResult} from '../tools/tools.js';
import type {McpServerConfig} from './config.js';
import {McpClient} from './mcp-client.js';
import {BATCH_HINT, CLIP_HINT, RUN_CODE, SCREENSHOT, SVG_NAVIGATION_TEXT, clippedScreenshot, navigatesToSvg, scratchOutputArguments, screenshotSchema, withOutputDir} from './playwright.js';
import {attachPlaywrightImages, snapshotImages} from './playwright-images.js';
import {Semaphore} from '../kernel/semaphore.js';
import {beginWorkspaceAudit} from '../tools/ShellTool/workspace-diff.js';
import {ensureActorScratchpadDir, getActorScratchpadDir} from '../kernel/scratchpad.js';
import {argumentFixes, invalidToolJson, PERMISSION_DENIED} from '../tools/tool-errors.js';

const discovery = {query: z.string().trim().max(160).optional(), offset: z.number().int().nonnegative().optional()};
const serverName = z.string().min(1);
const toolName = z.string().min(1).max(256);
const argsSchema = z.discriminatedUnion('action', [
  z.strictObject({action: z.literal('servers'), ...discovery}),
  z.strictObject({action: z.literal('list'), server: serverName, ...discovery, tool: toolName.optional()}),
  z.strictObject({action: z.literal('call'), server: serverName, tool: toolName, arguments: z.record(z.string(), z.json())}),
]);
const mcpParametersSchema = z.strictObject({
  action: z.enum(['servers', 'list', 'call']).describe('servers: local directory, no connection. list: connect to one server. call: invoke a tool.'),
  server: serverName.optional().describe('Enabled server name for list or call.'),
  query: discovery.query.describe('Filter server or tool names and descriptions by words.'),
  offset: discovery.offset.describe('Continue a search at nextOffset.'),
  tool: toolName.optional().describe('Exact name. list returns its full input schema. Required for call.'),
  arguments: z.record(z.string(), z.any()).optional().describe('For call only. Pass {} for no inputs.'),
});
const remoteToolSchema = z.object({name: z.string().min(1).max(256), description: z.string().max(10_000).optional(),
  inputSchema: z.record(z.string(), z.json()), annotations: z.object({readOnlyHint: z.boolean().optional()}).optional()});
type RemoteTool = z.infer<typeof remoteToolSchema> & {validator?: ValidateFunction};
const listSchema = z.object({tools: z.array(remoteToolSchema).max(256), nextCursor: z.string().max(1024).optional()});
const imageSchema = z.object({data: z.string().min(1), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])});
const resultSchema = z.object({isError: z.boolean().optional(), content: z.array(z.object({
  type: z.string(), text: z.string().optional(), data: z.string().optional(), mimeType: z.string().optional(),
})).max(256), structuredContent: z.record(z.string(), z.json()).optional()});
const MCP_INVALID_TEXT = 'Invalid MCP parameters or response content';
const listCall = (server: string) => `mcp(${JSON.stringify({server, action: 'list'})})`;
/** Underlying cause of a schema failure: up to three issues as path: message. */
export function zodCause(error: z.ZodError): string {
  const issues = error.issues.slice(0, 3).map(issue => (issue.path.length ? issue.path.join('.') : '(root)') + ': ' + issue.message);
  return issues.join('; ') + (error.issues.length > 3 ? ' (+' + (error.issues.length - 3) + ' more)' : '');
}
/** Collapses runs of identical consecutive non-blank lines into one line plus " (×N)"; conservative: only runs of 3 or more. */
export function collapseRepeatedLines(text: string): string {
  const lines = text.split('\n'), out: string[] = [];
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    if (j - i >= 3 && lines[i]!.trim()) out.push(lines[i] + ' (×' + (j - i) + ')');
    else out.push(...lines.slice(i, j));
    i = j;
  }
  return out.join('\n');
}
export interface ExtensionApprovalRequest {
  readonly source: 'mcp'; readonly server: string; readonly tool: string; readonly callId: string;
  readonly action?: 'list' | 'call';
  readonly arguments: Record<string, z.infer<ReturnType<typeof z.json>>>;
  readonly inputSchema: Record<string, z.infer<ReturnType<typeof z.json>>>;
}
export type ExtensionApproval = (request: ExtensionApprovalRequest, context: ActorContext) => Promise<boolean>;
/** Single approval entry point; once the caller injects a policy, context.permission is no longer called. */
export const askExtensionPermission: ExtensionApproval = (request, context) => request.action === 'list' ? Promise.resolve(true) : context.permission({
  kind: 'permission', title: 'Allow this MCP tool call?', tool: 'mcp:' + request.server + ':' + request.tool,
  arguments: request.arguments, reason: 'Remote tools may modify files or access external services.',
});
/** Keep unusually deep results out of the JS guest even when their JSON is short. */
function withinDepth(value: unknown, remaining = 32): boolean {
  if (!value || typeof value !== 'object') return true;
  if (!remaining) return false;
  for (const item of Object.values(value)) if (!withinDepth(item, remaining - 1)) return false;
  return true;
}
function toolResult(raw: unknown, readOnly?: boolean, inScript?: boolean): ToolResult {
  const result = resultSchema.parse(raw);
  const images: ImageBlock[] = result.content.filter(block => block.type === 'image').map(block => imageSchema.parse(block));
  const structured = result.structuredContent && JSON.stringify(result.structuredContent);
  const expose = inScript && structured && Buffer.byteLength(structured) <= 64_000 && withinDepth(result.structuredContent);
  const text = collapseRepeatedLines(result.content.map(block => block.type === 'text' ? block.text ?? ''
    : block.type === 'image' ? '[Image: ' + block.mimeType + ']' : '[' + block.type + ' content]').join('\n')) +
    (structured ? '\n' + structured : '');
  return {text: text.length > 64_000 ? text.slice(0, 64_000) + '\n[MCP output truncated]' : text,
    ...(expose ? {scriptData: result.structuredContent!} : {}), isError: result.isError ?? false, ...(images.length ? {images} : {}), ...(readOnly ? {observedOnly: true as const} : {})};
}

type Scope = Pick<ActorContext, 'sessionId' | 'ownerId'>;
interface Connection {
  readonly server: string;
  readonly session: string;
  readonly client: McpClient;
  readonly loading: Semaphore;
  catalog?: Map<string, RemoteTool>;
}

/** Discovery pages never cut through a schema. Only an exact lookup includes the full schema. */
function directory(items: readonly {name: string; description?: string | undefined}[], query = '', offset = 0): ToolResult {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = words.length ? items.filter(item => {
    const text = (item.name + ' ' + (item.description ?? '')).toLowerCase();
    return words.every(word => text.includes(word));
  }) : items;
  const page = matches.slice(offset, offset + 12).map(item => ({name: item.name, description: item.description?.slice(0, 160) ?? ''}));
  const next = offset + page.length;
  const data = {items: page, total: matches.length, ...(next < matches.length ? {nextOffset: next} : {})};
  return {text: JSON.stringify(data), scriptData: data, isError: false, observedOnly: true};
}

export class Mcp {
  // Keep each page action and both filesystem observations together, even during a Script fan-out.
  private readonly pageActions = new WeakMap<McpClient, Semaphore>();
  private readonly connections = new Map<string, Connection>();
  private readonly enabled: string[];
  private readonly definitionsForModel: readonly ToolDefinition[];
  private boundSessionId: string | undefined;
  private closed = false;
  constructor(readonly cwd: string, readonly servers: Readonly<Record<string, McpServerConfig>>,
    private readonly approve: ExtensionApproval = askExtensionPermission, private readonly budget = new ChildBudget()) {
    this.enabled = Object.keys(servers).filter(name => servers[name]!.enabled);
    this.definitionsForModel = this.enabled.length ? [{name: 'mcp', description: 'Discover enabled MCP servers locally. List one server with query to find tools, then list with tool for its schema. Bare list refreshes the index. Calls require permission. ' +
      (this.enabled.includes('playwright') ? CLIP_HINT + ' ' + BATCH_HINT + ' ' : '') + 'Servers: ' +
      (this.enabled.length <= 12 ? this.enabled.join(', ') : 'use action "servers"'), parameters: z.toJSONSchema(mcpParametersSchema)}] : [];
  }
  definitions(): readonly ToolDefinition[] {return this.definitionsForModel;}
  /** A single-session host keeps its actors across foreground switches. Concurrent hosts scope every connection by session. */
  bindSession(sessionId: string | undefined): void {this.boundSessionId = sessionId;}
  private key(server: string, scope: Scope) {
    return JSON.stringify([server, this.boundSessionId === undefined ? scope.sessionId : '', scope.ownerId ?? DIRECTOR_ID]);
  }
  private connection(server: string, scope: Scope): Connection {
    const key = this.key(server, scope);
    let entry = this.connections.get(key);
    if (!entry) {
      const config = this.servers[server]!;
      const client = new McpClient(server === 'playwright'
        ? {...config, args: withOutputDir(config.args, getActorScratchpadDir(this.cwd, scope.sessionId, scope.ownerId ?? DIRECTOR_ID))} : config,
        this.cwd, this.budget, server === 'playwright');
      entry = {server, session: scope.sessionId, client, loading: new Semaphore(() => 1)};
      this.connections.set(key, entry);
    }
    return entry;
  }
  /** Unscoped inspection is only for the host. Models and actor pages always supply their own scope. */
  private find(server: string, scope?: Scope) {
    if (scope) return this.connections.get(this.key(server, scope));
    for (const entry of this.connections.values()) if (entry.server === server) return entry;
    return undefined;
  }
  readOnlyHint(server: string, name: string, scope: Scope): boolean {
    const entry = this.find(server, scope);
    return entry?.client.status() === 'connected' && entry.catalog?.get(name)?.annotations?.readOnlyHint === true;
  }
  folders(scope?: Scope) {
    return this.enabled.map(server => {
      const entry = this.find(server, scope);
      const tools = entry?.client.status() === 'connected' ? entry.catalog : undefined;
      return {server, listed: tools !== undefined, tools: Array.from(tools?.values() ?? [], tool =>
        ({name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema as Record<string, unknown>}))};
    });
  }
  inventory(scope: Scope) {
    const owner = scope.ownerId ?? DIRECTOR_ID;
    return this.inventoryByOwner(scope.sessionId, [owner]).get(owner)!;
  }
  /** One pass over configured servers, with each connection scoped to its owner.
   * The workbench never obtains tool schemas, client configuration or a transport. */
  inventoryByOwner(sessionId: string, owners: readonly string[]) {
    const result = new Map<string, {name: string; state: string; count?: number}[]>();
    for (const owner of owners) result.set(owner, []);
    for (const name of this.enabled) for (const [ownerId, rows] of result) {
      const entry = this.find(name, {sessionId, ownerId});
      const state = this.closed ? 'closed' : entry?.client.status() ?? 'stopped';
      const count = state === 'connected' ? entry?.catalog?.size : undefined;
      rows.push({name, state, ...(count === undefined ? {} : {count})});
    }
    return result;
  }
  status(scope?: Scope) {
    return this.enabled.map(name => ({name, state: this.closed ? 'closed' : this.find(name, scope)?.client.status() ?? 'stopped'}));
  }
  async releaseSession(sessionId: string): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [key, entry] of this.connections) if (entry.session === sessionId) {
      this.connections.delete(key);
      closing.push(entry.client.close());
    }
    const results = await Promise.allSettled(closing);
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'Some MCP clients of session ' + sessionId + ' did not close');
  }
  private async catalog(entry: Connection, signal: AbortSignal, refresh = false) {
    if (!refresh && entry.client.status() === 'connected' && entry.catalog) return entry.catalog;
    const release = await entry.loading.acquire(signal);
    try {
      signal.throwIfAborted();
      if (!refresh && entry.client.status() === 'connected' && entry.catalog) return entry.catalog;
      delete entry.catalog;
      entry.catalog = await this.list(entry.server, entry.client, signal);
      return entry.catalog;
    } finally {release();}
  }
  private async list(server: string, client: McpClient, signal: AbortSignal) {
    const tools = new Map<string, RemoteTool>(), cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 16; page++) {
      const response = listSchema.parse(await client.request('tools/list', cursor ? {cursor} : {}, signal));
      for (const tool of response.tools) {
        if (server === 'playwright' && tool.name === SCREENSHOT) tool.inputSchema = screenshotSchema(tool.inputSchema);
        if (tools.size >= 256 || tools.has(tool.name)) throw new Error('MCP tool catalog too large or has duplicate names');
        tools.set(tool.name, tool);
      }
      if (!response.nextCursor) return tools;
      if (cursors.has(response.nextCursor)) throw new Error('Duplicate MCP pagination cursor');
      cursor = response.nextCursor; cursors.add(cursor);
    }
    throw new Error('MCP pagination exceeds 16 pages');
  }
  async execute(call: ToolCall, context: ActorContext, audit?: (run: () => Promise<ToolResult>) => Promise<ToolResult>): Promise<ToolResult> {
    try {
      context.signal.throwIfAborted();
      if (call.name !== 'mcp') throw new Error('Unknown extension tool. Use mcp with a server and action "list" before selecting a tool.');
      let input: unknown;
      try {input = JSON.parse(call.arguments);} catch {throw new Error(invalidToolJson('mcp'));}
      const checked = argsSchema.safeParse(input);
      if (!checked.success) throw new Error(`${MCP_INVALID_TEXT}. ${argumentFixes('mcp', checked.error.issues, input)} Use "servers", "list" with server, or "call" with server, tool and arguments.`);
      const args = checked.data;
      if (this.closed) throw new Error('MCP closed');
      if (args.action === 'servers') {
        return directory(this.enabled.map(name => ({name, description: this.servers[name]!.description})), args.query, args.offset);
      }
      if (!this.enabled.includes(args.server)) throw new Error(`MCP server ${JSON.stringify(args.server)} does not exist or is disabled. Use action "servers" to find an enabled name.`);
      if (args.action === 'list' && args.tool && (args.query !== undefined || args.offset !== undefined)) throw new Error('Use either tool or query and offset with list.');
      const existing = this.find(args.server, context);
      if (args.action === 'list' || existing?.client.status() !== 'connected' || !existing.catalog) {
        const allowed = await this.approve({source: 'mcp', action: 'list', server: args.server, tool: 'list', callId: call.id,
          arguments: {}, inputSchema: {type: 'object'}}, context);
        if (context.steerPending?.()) return skippedForSteer();
        if (!allowed) return {text: 'MCP catalog read was not permitted. ' + PERMISSION_DENIED, isError: true, disposition: 'denied'};
        context.signal.throwIfAborted();
        if (args.action === 'list') context.startTool?.();
        if (this.closed) throw new Error('MCP closed');
      }
      const entry = this.connection(args.server, context), client = entry.client;
      const refresh = args.action === 'list' && !args.tool && args.query === undefined && args.offset === undefined;
      const tools = await this.catalog(entry, context.signal, refresh);
      if (args.action === 'list' && !args.tool) {
        return directory([...tools.values()], args.query, args.offset);
      }
      const tool = tools.get(args.tool!);
      if (!tool) throw new Error(`MCP tool ${JSON.stringify(args.tool)} is not in the catalog. Run ${listCall(args.server)} and use an exact tool name from the result.`);
      if (args.action === 'list') {
        const data = {name: tool.name, description: tool.description?.slice(0, 500) ?? '', inputSchema: tool.inputSchema};
        const text = JSON.stringify(data);
        if (Buffer.byteLength(text) > 64_000 || !withinDepth(data)) throw new Error('MCP tool schema exceeds the size or nesting limit.');
        return {text, scriptData: data, isError: false, observedOnly: true};
      }
      const dialect = tool.inputSchema.$schema;
      if (dialect !== undefined && dialect !== 'http://json-schema.org/draft-07/schema#' && dialect !== 'https://json-schema.org/draft/2020-12/schema') {
        throw new Error(`This JSON Schema dialect is not supported yet (${String(dialect)}). Use a different tool from ${listCall(args.server)} or report the server schema issue to the user.`);
      }
      if (!tool.validator) {
        // Lazy-load AJV (89 files) only when an MCP tool schema is first compiled.
        const [{Ajv}, {Ajv2020}, formatsMod] = await Promise.all([
          import('ajv'),
          import('ajv/dist/2020.js'),
          import('ajv-formats'),
        ]);
        // Register each schema's $id independently; a catalog refresh replaces the objects and their validators.
        const compiler = dialect === 'https://json-schema.org/draft/2020-12/schema'
          ? new Ajv2020({strict: false, allErrors: false, useDefaults: true})
          : new Ajv({strict: false, allErrors: false, useDefaults: true});
        const addFormats = (formatsMod.default as unknown as ((ajv: unknown) => void) | {default: (ajv: unknown) => void});
        (typeof addFormats === 'function' ? addFormats : addFormats.default)(compiler);
        tool.validator = compiler.compile(tool.inputSchema);
      }
      const validator = tool.validator;
      const playwright = args.server === 'playwright';
      if (playwright && navigatesToSvg(args.tool, args.arguments)) return {text: SVG_NAVIGATION_TEXT, isError: true};
      const scratch = getActorScratchpadDir(this.cwd, context.sessionId, context.ownerId ?? DIRECTOR_ID);
      if (playwright && args.tool !== RUN_CODE) {
        // run_code's filename names an input script, not an output.
        args.arguments = scratchOutputArguments(args.arguments, scratch) as typeof args.arguments;
      }
      if (!validator(args.arguments)) throw new Error('MCP arguments do not satisfy the full schema: ' + JSON.stringify(validator.errors));
      const clip = playwright && args.tool === SCREENSHOT && args.arguments.clip !== undefined ? clippedScreenshot(args.arguments, scratch) : undefined;
      if (context.steerPending?.()) return skippedForSteer();
      const allowed = await this.approve({source: 'mcp', action: 'call', server: args.server, tool: args.tool, callId: call.id,
        arguments: args.arguments, inputSchema: tool.inputSchema}, context);
      context.signal.throwIfAborted();
      if (context.steerPending?.()) return skippedForSteer();
      if (!allowed) return {text: `Permission denied for ${args.server}/${args.tool}. ${PERMISSION_DENIED}`, isError: true, disposition: 'denied'};
      context.startTool?.();
      const request = clip ? {name: RUN_CODE, arguments: {code: clip.code}} : {name: args.tool, arguments: args.arguments};
      const invoke = async () => context.steerPending?.() ? skippedForSteer() : toolResult(await client.request('tools/call', request, context.signal), tool.annotations?.readOnlyHint, context.inScript);
      if (!playwright) return await invoke();
      let queue = this.pageActions.get(client);
      if (!queue) {queue = new Semaphore(() => 1); this.pageActions.set(client, queue);}
      const release = await queue.acquire(context.signal);
      try {
        await ensureActorScratchpadDir(this.cwd, context.sessionId, context.ownerId ?? DIRECTOR_ID);
        const before = await snapshotImages(scratch);
        const run = async () => {
          try {return await invoke();}
          catch (error) {return {isError: true, text: error instanceof Error ? error.message : 'Playwright call failed.'};}
        };
        // Only actor-authored code needs the workspace audit. The fixed clip adapter writes one scratch file.
        let result: ToolResult;
        if (args.tool !== RUN_CODE) result = await run();
        else if (audit) result = await audit(run);
        else {
          const finish = await beginWorkspaceAudit(this.cwd);
          result = await finish(await run());
        }
        if (clip && !result.isError) result.text = '### Result\n- [Screenshot of region](' + clip.path + ')';
        return await attachPlaywrightImages(result, before, this.cwd, scratch, args.tool, clip?.path ?? args.arguments.filename);
      } finally {release();}
    } catch (error) {
      return {text: error instanceof z.ZodError ? MCP_INVALID_TEXT + ': ' + zodCause(error) + '. The server returned data that LOGOX cannot read. Use another tool or report the server error to the user.'
        : error instanceof Error ? error.message : 'MCP execution failed. Use another available tool or report the server failure to the user.', isError: true};
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    const closing = Array.from(this.connections.values(), entry => entry.client.close());
    this.connections.clear();
    await Promise.all(closing);
  }
}
