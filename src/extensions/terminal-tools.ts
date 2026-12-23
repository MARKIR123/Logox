import {z} from 'zod';
import type {ActorContext} from '../actors/ensemble.js';
import {isDirector} from '../runtime/director-id.js';
import type {ToolCall} from '../runtime/messages.js';
import type {TerminalSession} from '../terminal-plugin.js';
import type {ToolRegistration} from '../tools/catalog.js';
import {outboundSchema, type Outbound} from '../tools/facts.js';
import {registerActiveProcess} from '../tools/process.js';
import {canonicalToolName, type ToolResult} from '../tools/types.js';

interface TerminalResult {text: string; isError?: boolean; receipt?: string; outbound?: Outbound}
export interface TerminalTool {
  description: string;
  parameters: Record<string, unknown>;
  /** Pure preview before approval; never used to establish delivery. */
  outbound?(args: Record<string, unknown>): Outbound | undefined;
  handler(args: Record<string, unknown>, session: TerminalSession, signal: AbortSignal): TerminalResult | Promise<TerminalResult>;
}

export function terminalTool(name: string, tool: TerminalTool, source: string, lifetime: AbortSignal) {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || canonicalToolName(name) || /^(mcp|tool_search|constructor|finish)$/i.test(name) ||
    typeof tool.handler !== 'function' || typeof tool.description !== 'string' || !tool.description.trim() ||
    (tool.outbound !== undefined && typeof tool.outbound !== 'function')) throw new Error('Invalid plugin tool.');
  const parameters = JSON.parse(JSON.stringify(tool.parameters));
  if (parameters.type !== 'object') throw new Error('Expected an object schema.');
  z.fromJSONSchema(parameters);
  const registration: ToolRegistration = {
    definition: {name, description: tool.description, parameters},
    metadata: {name, category: 'plugin', roles: 'director', loading: 'eager', terminalVisibility: 'card'},
  };
  return {registration, source, lifetime, handler: tool.handler, outbound: tool.outbound};
}
export type RegisteredTerminalTool = ReturnType<typeof terminalTool>;

/** Session scoped. Revoking a binding cancels its running calls and removes disclosure together. */
export class TerminalTools {
  private readonly tools = new Map<string, RegisteredTerminalTool>();
  private binding?: {session: (source: string) => TerminalSession; controller: AbortController};
  bind(tools: readonly RegisteredTerminalTool[], session: (source: string) => TerminalSession) {
    const controller = new AbortController();
    this.binding = {session, controller};
    for (const tool of tools) this.tools.set(tool.registration.definition.name, tool);
    return () => {
      this.tools.clear();
      delete this.binding;
      controller.abort();
    };
  }
  has(name: string) {return this.tools.has(name);}
  registrations() {return Array.from(this.tools.values(), item => item.registration);}
  preview(call: ToolCall) {
    try {
      const outbound = outboundSchema.safeParse(this.tools.get(call.name)?.outbound?.(JSON.parse(call.arguments)));
      if (outbound.success) return {outbound: outbound.data};
    } catch { /* Optional projection must not break the batch. */ }
    return undefined;
  }
  async execute(call: ToolCall, context: ActorContext): Promise<ToolResult> {
    const item = this.tools.get(call.name), binding = this.binding;
    if (!item || !binding || !isDirector(context.ownerId) || context.via || context.inScript) {
      return {text: 'Plugin tool unavailable.', isError: true, disposition: 'denied'};
    }
    const session = binding.session(item.source);
    if (session.sessionId !== context.sessionId) throw new Error('Plugin session changed.');
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, context.signal, binding.controller.signal, item.lifetime]);
    signal.throwIfAborted();
    const release = registerActiveProcess(call.id, {pid: 0, activityId: context.activityId, toolId: call.id, sessionId: context.sessionId, kill: () => stop.abort()});
    try {
      const result = await item.handler(JSON.parse(call.arguments), session, signal);
      if (typeof result?.text !== 'string') throw new Error('Invalid plugin tool result.');
      const facts: NonNullable<ToolResult['facts']> = {};
      const outbound = outboundSchema.safeParse(result.outbound);
      if (outbound.success) facts.outbound = outbound.data;
      if (result.receipt !== undefined) {
        if (typeof result.receipt !== 'string' || !result.receipt || Buffer.byteLength(result.receipt) > 16384) {
          return {text: result.text + '\nInvalid plugin receipt; check delivery before retrying.', isError: true};
        }
        facts.pluginReceipt = {source: item.source, receipt: result.receipt};
      }
      return {text: result.text, isError: signal.aborted || !!result.isError, ...(Object.keys(facts).length ? {facts} : {})};
    } finally {release();}
  }
}
