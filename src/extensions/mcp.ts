import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import type {ValidateFunction} from 'ajv';
import {z} from 'zod';
import type {ActorContext} from '../actors/ensemble.js';
import type {ImageBlock, ToolCall, ToolDefinition} from '../runtime/messages.js';
import type {ToolResult} from '../tools/tools.js';
import type {McpServerConfig} from './config.js';
import {McpClient} from './mcp-client.js';
import {CLIP_HINT, RUN_CODE, SCREENSHOT, SVG_NAVIGATION_TEXT, clippedScreenshot, navigatesToSvg, scratchOutputArguments, screenshotSchema, withOutputDir} from './playwright.js';
import {attachPlaywrightImages, snapshotImages} from './playwright-images.js';
import {BROWSER_CHECK, BROWSER_CHECK_DESCRIPTION, BROWSER_CHECK_TOOL, browserCheckPlan, browserCheckReport, browserCheckSchema} from './browser-check.js';
import {Semaphore} from '../kernel/semaphore.js';
import {beginWorkspaceAudit} from '../tools/ShellTool/workspace-diff.js';
import {ensureActorScratchpadDir, getActorScratchpadDir} from '../kernel/scratchpad.js';
import {argumentFixes, invalidToolJson, PERMISSION_DENIED} from '../tools/tool-errors.js';

const argsSchema = z.discriminatedUnion('action', [
  z.strictObject({server: z.string().min(1), action: z.literal('list')}),
  z.strictObject({server: z.string().min(1), action: z.literal('call'), tool: z.string().min(1), arguments: z.record(z.string(), z.json())}),
]);
const mcpParametersSchema = z.strictObject({
  server: z.string().min(1).describe('The MCP server name (e.g. "playwright")'),
  action: z.enum(['list', 'call']).describe('Action to take: "list" to list available tools, or "call" to invoke a tool'),
  tool: z.string().min(1).optional().describe('Required with action "call". Use a name from this server\'s list result. Omit with action "list".'),
  arguments: z.record(z.string(), z.any()).optional().describe('Required with action "call". Match the listed schema, or pass {} for a tool with no inputs. Omit with action "list".'),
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
function toolResult(raw: unknown, readOnly?: boolean): ToolResult {
  const result = resultSchema.parse(raw);
  const images: ImageBlock[] = result.content.filter(block => block.type === 'image').map(block => imageSchema.parse(block));
  const text = collapseRepeatedLines(result.content.map(block => block.type === 'text' ? block.text ?? ''
    : block.type === 'image' ? '[Image: ' + block.mimeType + ']' : '[' + block.type + ' content]').join('\n')) +
    (result.structuredContent ? '\n' + JSON.stringify(result.structuredContent) : '');
  return {text: text.length > 64_000 ? text.slice(0, 64_000) + '\n[MCP output truncated]' : text,
    isError: result.isError ?? false, ...(images.length ? {images} : {}), ...(readOnly ? {observedOnly: true as const} : {})};
}

export class Mcp {
  // Keep each page action and both filesystem observations together, even during a Script fan-out.
  private readonly pageActions = new WeakMap<McpClient, Semaphore>();
  private readonly clients = new Map<string, McpClient>();
  private readonly catalogs = new Map<string, RemoteTool[]>();
  constructor(readonly cwd: string, readonly servers: Readonly<Record<string, McpServerConfig>>,
    private readonly approve: ExtensionApproval = askExtensionPermission) {
    for (const [name, config] of Object.entries(servers)) if (config.enabled) this.clients.set(name, new McpClient(config, cwd));
  }
  definitions(): readonly ToolDefinition[] {
    return this.clients.size ? [{name: 'mcp', description: 'Call MCP tools. First list a server, then call a listed tool with arguments matching its full schema. Calls require permission. Browser interactions and screenshots use the local playwright server; returned images are delivered directly to your visual input. ' +
      (this.clients.has('playwright') ? CLIP_HINT + ' ' : '') + 'Servers: ' +
      Object.keys(this.servers).filter(name => this.clients.has(name)).join(', '), parameters: z.toJSONSchema(mcpParametersSchema)},
    ...(this.clients.has('playwright') ? [{name: BROWSER_CHECK, description: BROWSER_CHECK_DESCRIPTION, parameters: z.toJSONSchema(browserCheckSchema, {io: 'input'})}] : [])] : [];
  }
  /** Scheduling hint only. Unknown tools stay serialized and no hint bypasses approval. */
  readOnlyHint(server: string, name: string): boolean {
    return this.catalogs.get(server)?.find(tool => tool.name === name)?.annotations?.readOnlyHint === true;
  }
  /** Enabled servers with the tool catalogs fetched so far (a server is listed on first use); read-only, for /ensemble. */
  folders() {
    return Object.keys(this.servers).filter(name => this.clients.has(name)).map(server => {
      const tools = this.catalogs.get(server);
      return {server, listed: tools !== undefined, tools: (tools ?? []).map(tool => ({name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema as Record<string, unknown>}))};
    });
  }
  status() {
    return Object.keys(this.servers).filter(name => this.clients.has(name)).map(name => ({name, state: this.clients.get(name)!.status()}));
  }
  /** A legacy adapter binds the one session it drives, so its MCP processes outlive /new, /resume and /rewind as before. */
  private boundSessionId: string | undefined;
  bindSession(sessionId: string | undefined): void {this.boundSessionId = sessionId;}
  /** Scoped client key: server + session + owner. The base client is only for legacy callers that name no session. */
  private scopeKey(server: string, sessionId: string, ownerId: string): string {return server + '\0' + sessionId + '\0' + ownerId;}
  private clientFor(server: string, ownerId?: string, sessionId?: string): McpClient | undefined {
    const base = this.clients.get(server);
    if (!base) return undefined;
    if (!sessionId || this.boundSessionId !== undefined) {
      if (!ownerId || isDirector(ownerId)) return base;
      const legacyKey = server + ':' + ownerId;
      let legacy = this.clients.get(legacyKey);
      if (!legacy) {
        const config = this.servers[server];
        if (!config) return base;
        legacy = new McpClient(sessionId && server === 'playwright'
          ? {...config, args: withOutputDir(config.args, getActorScratchpadDir(this.cwd, sessionId, ownerId!))} : config, this.cwd);
        this.clients.set(legacyKey, legacy);
      }
      return legacy;
    }
    const owner = ownerId ?? DIRECTOR_ID, key = this.scopeKey(server, sessionId, owner);
    let scoped = this.clients.get(key);
    if (!scoped) {
      const config = this.servers[server];
      if (!config) return base;
      // A session-owned browser writes automatically named output (screenshots without a filename) to its own actor's scratchpad.
      scoped = new McpClient(server === 'playwright'
        ? {...config, args: withOutputDir(config.args, getActorScratchpadDir(this.cwd, sessionId, owner))} : config, this.cwd);
      this.clients.set(key, scoped);
    }
    return scoped;
  }
  /** Closes only the clients opened for one session; other sessions keep their MCP processes. */
  async releaseSession(sessionId: string): Promise<void> {
    const marker = '\0' + sessionId + '\0';
    const entries = [...this.clients.entries()].filter(([key]) => key.includes(marker));
    const results = await Promise.allSettled(entries.map(([, client]) => client.close()));
    for (const [key] of entries) this.clients.delete(key);
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason instanceof Error ? result.reason : new Error(String(result.reason))] : []);
    if (failures.length) throw new AggregateError(failures, 'Some MCP clients of session ' + sessionId + ' did not close');
  }
  private async list(server: string, client: McpClient, signal: AbortSignal) {
    const tools: RemoteTool[] = [], cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 16; page++) {
      const response = listSchema.parse(await client.request('tools/list', cursor ? {cursor} : {}, signal));
      for (const tool of response.tools) {
        if (server === 'playwright' && tool.name === SCREENSHOT) tool.inputSchema = screenshotSchema(tool.inputSchema);
        tools.push(tool);
      }
      if (tools.length > 256 || new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error('MCP tool catalog too large or has duplicate names');
      if (!response.nextCursor) {this.catalogs.set(server, tools); return tools;}
      if (cursors.has(response.nextCursor)) throw new Error('Duplicate MCP pagination cursor');
      cursor = response.nextCursor; cursors.add(cursor);
    }
    throw new Error('MCP pagination exceeds 16 pages');
  }
  async execute(call: ToolCall, context: ActorContext, audit?: (run: () => Promise<ToolResult>) => Promise<ToolResult>): Promise<ToolResult> {
    try {
      context.signal.throwIfAborted();
      if (call.name === BROWSER_CHECK) return await this.browserCheck(call, context);
      if (call.name !== 'mcp') throw new Error('Unknown extension tool. Use mcp with a server and action "list" before selecting a tool.');
      let input: unknown;
      try {input = JSON.parse(call.arguments);} catch {throw new Error(invalidToolJson('mcp'));}
      const checked = argsSchema.safeParse(input);
      if (!checked.success) throw new Error(`${MCP_INVALID_TEXT}. ${argumentFixes('mcp', checked.error.issues, input)} Use action "list" with server alone, or action "call" with server, tool and arguments.`);
      const args = checked.data;
      const client = this.clientFor(args.server, context.ownerId, context.sessionId);
      if (!client) {
        const enabled = [...this.clients.keys()];
        throw new Error(`MCP server ${JSON.stringify(args.server)} does not exist or is disabled. ${enabled.length ? `Set server to an enabled name (${enabled.join(', ')}) and use action "list".` : 'Use an available built-in tool or ask the user to enable the server.'}`);
      }
      if (args.action === 'list') {
        context.startTool?.();
        if (!await this.approve({source: 'mcp', action: 'list', server: args.server, tool: 'list', callId: call.id,
          arguments: {}, inputSchema: {type: 'object'}}, context)) return {text: 'MCP catalog read was not permitted. ' + PERMISSION_DENIED, isError: true, disposition: 'denied'};
        context.signal.throwIfAborted();
        // Refresh on every explicit list so server changes are never hidden behind the cache.
        const latest = await this.list(args.server, client, context.signal);
        return {text: JSON.stringify(latest.map(tool => ({name: tool.name, description: tool.description?.slice(0, 500) ?? '',
          parameters: tool.inputSchema.properties ?? {}, required: tool.inputSchema.required ?? []}))).slice(0, 64_000), isError: false, observedOnly: true};
      }
      const tools = client.status() === 'connected' ? this.catalogs.get(args.server) ?? await this.list(args.server, client, context.signal)
        : await this.list(args.server, client, context.signal);
      const tool = tools.find(item => item.name === args.tool);
      if (!tool) throw new Error(`MCP tool ${JSON.stringify(args.tool)} is not in the catalog. Run ${listCall(args.server)} and use an exact tool name from the result.`);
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
      const allowed = await this.approve({source: 'mcp', action: 'call', server: args.server, tool: args.tool, callId: call.id,
        arguments: args.arguments, inputSchema: tool.inputSchema}, context);
      context.signal.throwIfAborted();
      if (!allowed) return {text: `Permission denied for ${args.server}/${args.tool}. ${PERMISSION_DENIED}`, isError: true, disposition: 'denied'};
      context.startTool?.();
      const request = clip ? {name: RUN_CODE, arguments: {code: clip.code}} : {name: args.tool, arguments: args.arguments};
      const invoke = async () => toolResult(await client.request('tools/call', request, context.signal), tool.annotations?.readOnlyHint);
      if (!playwright) return await invoke();
      // Only actor-authored code needs the workspace audit. The fixed clip adapter writes one scratch file.
      return await this.onPage(client, context, scratch, async run => {
        if (args.tool !== RUN_CODE) return await run();
        if (audit) return await audit(run);
        const finish = await beginWorkspaceAudit(this.cwd);
        return await finish(await run());
      }, invoke, (result, before) => {
        if (clip && !result.isError) result.text = '### Result\n- [Screenshot of region](' + clip.path + ')';
        return attachPlaywrightImages(result, before, this.cwd, scratch, args.tool, clip?.path ?? args.arguments.filename);
      });
    } catch (error) {
      return {text: error instanceof z.ZodError ? MCP_INVALID_TEXT + ': ' + zodCause(error) + '. The server returned data that LOGOX cannot read. Use another tool or report the server error to the user.'
        : error instanceof Error ? error.message : 'MCP execution failed. Use another available tool or report the server failure to the user.', isError: true};
    }
  }
  /** One page action at a time per browser; the images it saves in the actor's scratchpad come back with its result. */
  private async onPage(client: McpClient, context: ActorContext, scratch: string, wrap: (run: () => Promise<ToolResult>) => Promise<ToolResult>,
    invoke: () => Promise<ToolResult>, finish: (result: ToolResult, before: Awaited<ReturnType<typeof snapshotImages>>) => Promise<ToolResult>): Promise<ToolResult> {
    let queue = this.pageActions.get(client);
    if (!queue) {queue = new Semaphore(() => 1); this.pageActions.set(client, queue);}
    const release = await queue.acquire(context.signal);
    try {
      await ensureActorScratchpadDir(this.cwd, context.sessionId, context.ownerId ?? DIRECTOR_ID);
      const before = await snapshotImages(scratch);
      const run = async (): Promise<ToolResult> => {
        try {return await invoke();}
        catch (error) {return {isError: true, text: error instanceof Error ? error.message : 'Playwright call failed.'};}
      };
      return await finish(await wrap(run), before);
    } finally {release();}
  }
  /**
   * `BrowserCheck`: a fixed script (`browser-check.ts:browserCheckPlan`) run as `browser_run_code_unsafe` in the actor's own browser,
   * approved as `playwright/browser_check`. Its arguments are JSON data and its page functions run in the page, so it skips the workspace audit.
   */
  private async browserCheck(call: ToolCall, context: ActorContext): Promise<ToolResult> {
    let input: unknown;
    try {input = JSON.parse(call.arguments);} catch {throw new Error(invalidToolJson(BROWSER_CHECK));}
    const checked = browserCheckSchema.safeParse(input);
    if (!checked.success) throw new Error('Invalid ' + BROWSER_CHECK + ' arguments: ' + zodCause(checked.error) + '.');
    const client = this.clientFor('playwright', context.ownerId, context.sessionId);
    if (!client) throw new Error('The playwright MCP server is disabled, so ' + BROWSER_CHECK + ' cannot run. Ask the user to enable it.');
    const scratch = getActorScratchpadDir(this.cwd, context.sessionId, context.ownerId ?? DIRECTOR_ID);
    const plan = browserCheckPlan(checked.data, scratch);
    const allowed = await this.approve({source: 'mcp', action: 'call', server: 'playwright', tool: BROWSER_CHECK_TOOL, callId: call.id,
      arguments: input as Record<string, z.infer<ReturnType<typeof z.json>>>, inputSchema: z.toJSONSchema(browserCheckSchema, {io: 'input'}) as Record<string, z.infer<ReturnType<typeof z.json>>>}, context);
    context.signal.throwIfAborted();
    if (!allowed) return {text: 'Permission denied for playwright/' + BROWSER_CHECK_TOOL + '. ' + PERMISSION_DENIED, isError: true, disposition: 'denied'};
    context.startTool?.();
    const invoke = async () => toolResult(await client.request('tools/call', {name: RUN_CODE, arguments: {code: plan.code}}, context.signal));
    return await this.onPage(client, context, scratch, run => run(), invoke, (result, before) => {
      if (!result.isError) result = {...result, text: browserCheckReport(result.text) ?? result.text};
      return attachPlaywrightImages(result, before, this.cwd, scratch, RUN_CODE, undefined);
    });
  }
  async close(): Promise<void> {await Promise.all([...this.clients.values()].map(client => client.close())); this.catalogs.clear();}
}
