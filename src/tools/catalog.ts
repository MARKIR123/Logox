import type {ToolDefinition} from '../runtime/messages.js';
import {defineTool, type ToolMetadataInput, type ToolMetadata} from './metadata.js';
import {canonicalToolName, type CanonicalToolName} from './types.js';
import {metadata as scriptMetadata, scriptSchema} from './ScriptTool/contracts.js';
import {scriptDescription} from './ScriptTool/prompt.js';
import {tool as Read} from './ReadTool/ReadTool.js';
import {tool as Write} from './WriteTool/WriteTool.js';
import {tool as Edit} from './EditTool/EditTool.js';
import {tool as Glob} from './GlobTool/GlobTool.js';
import {tool as Grep} from './GrepTool/GrepTool.js';
import {tool as Shell} from './ShellTool/ShellTool.js';
import {tool as Skill} from './SkillTool/SkillTool.js';
import {tool as ShellJob} from './ShellJobTool/ShellJobTool.js';
import {tool as AskUserQuestion} from './AskUserQuestionTool/AskUserQuestionTool.js';
import {tool as WebFetch} from './WebFetchTool/WebFetchTool.js';
import {tool as WebSearch} from './WebSearchTool/WebSearchTool.js';
import {tool as _GitStatus} from './protocol/_GitStatusTool/_GitStatusTool.js';
import {tool as SendMessage} from './coordination/SendMessageTool/SendMessageTool.js';
import {tool as Echoes} from './coordination/EchoesTool/EchoesTool.js';
import {tool as ListActors} from './coordination/ListActorsTool/ListActorsTool.js';
import {tool as Actor} from './orchestration/ActorTool/ActorTool.js';
import {tool as CraftActor} from './orchestration/CraftActorTool/CraftActorTool.js';
import {tool as ReadActor} from './orchestration/ReadActorTool/ReadActorTool.js';
import {tool as CancelActor} from './orchestration/CancelActorTool/CancelActorTool.js';
import {tool as Plan} from './coordination/PlanTool/PlanTool.js';
import {tool as Reload} from './coordination/ReloadTool/ReloadTool.js';
import {tool as Automa} from './orchestration/AutomaTool/AutomaTool.js';
import {tool as LoadTools} from './protocol/LoadToolsTool/LoadToolsTool.js';

export interface ToolRegistration {metadata: ToolMetadataInput; definition: ToolDefinition}
export interface ResolvedTool {metadata: ToolMetadata; definition: ToolDefinition}

// SendMessage is validated by the collaboration service, not by Tools.execute.
// Script's description is generated from its allowlisted children, never the executor.
const core = {Read, Write, Edit, Glob, Grep, Shell, Skill, ShellJob, AskUserQuestion, WebFetch, WebSearch, _GitStatus};
const ensemble = {ListActors, Actor, CraftActor, ReadActor, CancelActor, Plan, Reload, Automa, Echoes};
function schemasOf<T extends Record<string, {schema: unknown}>>(tools: T) {
  return Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, t.schema])) as {[K in keyof T]: T[K]['schema']};
}
export const schemas = schemasOf({...core, ...ensemble, Script: {schema: scriptSchema}, LoadTools});
export type ToolName = keyof typeof schemas;
const Script = defineTool({metadata: scriptMetadata, schema: scriptSchema, description: scriptDescription(schemas)});
// Order is part of the provider's cache prefix.
export const builtins = {...core, SendMessage, ...ensemble, Script, LoadTools} satisfies Record<CanonicalToolName, ToolRegistration>;
export const descriptions = Object.fromEntries(Object.entries(builtins).map(([name, t]) =>
  [name, t.definition.description])) as Record<CanonicalToolName, string>;

export function builtinToolRegistrations(): readonly ToolRegistration[] {
  return Object.values(builtins).map(({metadata, definition}) => ({metadata, definition}));
}

export function isReadOnlyTool(name: string): boolean {
  const canonical = canonicalToolName(name);
  return canonical !== undefined && builtins[canonical].metadata.readOnly === true;
}
