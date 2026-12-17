import {ChildBudget} from '../host/child-budget.js';
import type {ActorContext, ActorExecutor} from '../actors/ensemble.js';
import type {Config} from '../config/config.js';
import type {ToolCall} from '../runtime/messages.js';
import {Resources, type ResourceOptions} from '../resources/manager.js';
import {Tools, type ToolResult} from '../tools/tools.js';
import type {ToolRegistration} from '../tools/catalog.js';
import {Hooks} from './hooks.js';
import {Mcp, type ExtensionApproval} from './mcp.js';
import {playwrightServer} from './playwright.js';

/** Project-level owner that can be handed to rebuilt sessions; closed only when the project finally shuts down. */
export class ProjectExtensions {
  readonly resources: Resources;
  readonly mcp: Mcp;
  readonly hooks: Hooks;
  constructor(cwd: string, config: Config, options: ResourceOptions = {}, approve?: ExtensionApproval,
    diagnose?: (text: string) => void, budget = new ChildBudget()) {
    this.resources = new Resources(cwd, options);
    const servers = {...config.mcp.servers};
    if (config.mcp.playwright && !Object.hasOwn(servers, 'playwright')) servers.playwright = playwrightServer(cwd);
    this.mcp = new Mcp(cwd, servers, approve, budget);
    this.hooks = new Hooks(cwd, config.hooks, diagnose, options.home);
  }
  async initialize(): Promise<void> {await Promise.all([this.resources.reload(), this.hooks.initialize()]);}
  async close(): Promise<void> {await Promise.all([this.mcp.close(), this.hooks.close()]);}
}
/** The configured MCP services as registry entries (category `extensions`), for request assembly and the /ensemble tool tree. */
export function mcpRegistrations(mcp: Mcp): ToolRegistration[] {
  return mcp.definitions().map(definition => ({definition,
    metadata: {name: definition.name, category: 'extensions', roles: 'all', terminalVisibility: 'card', description: 'Discover and call configured MCP services'}}));
}
export function observeTools(tools: Tools, hooks: Hooks): Tools {
  const execute = tools.execute.bind(tools);
  tools.execute = async (call, context) => {
    const result = await execute(call, context);
    observeTool(hooks, call, context, result); return result;
  };
  return tools;
}
export function observeTool(hooks: Hooks, call: ToolCall, context: ActorContext, result: ToolResult): void {
  const command = result.facts?.command;
  // Explicit allowlist: no paths, arguments, diff contents, stdout or diagnostic text.
  hooks.emit('post_tool_use', {session_id: context.sessionId, activity_id: context.activityId,
    owner_id: context.ownerId, call_id: call.id, tool: call.name, ok: !result.isError,
    ...(result.disposition ? {disposition: result.disposition} : {}),
    ...(result.fileWritten ? {file_written: true} : {}),
    ...(command ? {command_state: command.state} : {}),
    ...(command?.exitCode !== undefined ? {exit_code: command.exitCode} : {})});
}
export function observeExtra(hooks: Hooks, execute: (call: ToolCall, context: ActorContext) => Promise<ToolResult>) {
  return async (call: ToolCall, context: ActorContext): Promise<ToolResult> => {
    const result = await execute(call, context); observeTool(hooks, call, context, result); return result;
  };
}
export function observeTasks<Id extends string>(hooks: Hooks, execute: ActorExecutor<Id>): ActorExecutor<Id> {
  return async (prompt, context) => {
    let ok = false;
    try {await execute(prompt, context); ok = true;}
    finally {hooks.emit('stop', {session_id: context.sessionId, activity_id: context.activityId,
      owner_id: context.ownerId, ok, cancelled: context.signal.aborted});}
  };
}
