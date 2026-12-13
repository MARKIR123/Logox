import type {ToolInteractionAdapter, ToolUI} from './ui-types.js';
import {canonicalToolName} from './types.js';
import {defaultToolRegistry} from './registry.js';
import {createToolUI, messageToolCall} from '../tui/timeline/tool-ui.js';
import type {Interaction, Message} from '../runtime/contracts.js';
import {UI as Read} from './ReadTool/UI.js';
import {UI as Write} from './WriteTool/UI.js';
import {UI as Edit} from './EditTool/UI.js';
import {UI as Glob} from './GlobTool/UI.js';
import {UI as Grep} from './GrepTool/UI.js';
import {UI as Script} from './ScriptTool/UI.js';
import {UI as Shell} from './ShellTool/UI.js';
import {UI as ShellJob} from './ShellJobTool/UI.js';
import {UI as Skill} from './SkillTool/UI.js';
import {UI as AskUserQuestion} from './AskUserQuestionTool/UI.js';
import {UI as WebFetch} from './WebFetchTool/UI.js';
import {UI as WebSearch} from './WebSearchTool/UI.js';
import {UI as Actor} from './orchestration/ActorTool/UI.js';
import {UI as CraftActor} from './orchestration/CraftActorTool/UI.js';
import {UI as ReadActor} from './orchestration/ReadActorTool/UI.js';
import {UI as ListActors} from './coordination/ListActorsTool/UI.js';
import {UI as CancelActor} from './orchestration/CancelActorTool/UI.js';
import {UI as SendMessage} from './coordination/SendMessageTool/UI.js';
import {UI as LoadTools} from './protocol/LoadToolsTool/UI.js';
import {UI as GitStatus} from './protocol/_GitStatusTool/UI.js';
import {UI as Automa} from './orchestration/AutomaTool/UI.js';
import {UI as Plan} from './coordination/PlanTool/UI.js';
import {UI as Mcp} from '../extensions/UI.js';
import {callLabel, hiddenToolUI} from '../tui/timeline/tool-ui.js';
import {LEGACY_FINISH_ROUND} from '../context/round-memory.js';

export const toolUIs: Readonly<Record<string, ToolUI>> = {
  Read, Write, Edit, Glob, Grep, Skill, Script, Shell, ShellJob, AskUserQuestion, WebFetch, WebSearch, Actor, CraftActor, ReadActor,
  ListActors, CancelActor, SendMessage, Plan, Automa,
  _GitStatus: GitStatus, LoadTools, mcp: Mcp, BrowserCheck: Mcp,
  // Old ledgers still hold calls to the retired `_FinishRound`: restored, they stay as hidden as they always were.
  [LEGACY_FINISH_ROUND]: hiddenToolUI({visibility: 'hidden', title: () => ''}, callLabel(LEGACY_FINISH_ROUND, [])),
};
const lowercase = new Map(Object.entries(toolUIs).map(([name, ui]) => [name.toLowerCase(), ui]));
const fallback = createToolUI();
export function getToolUI(name: string): ToolUI {
  if (/^mcp__.+?__.+/i.test(name)) return Mcp; // direct `mcp__<server>__<tool>` names share the generic MCP presentation
  return toolUIs[canonicalToolName(name) ?? name] ?? lowercase.get(name.toLowerCase()) ?? fallback;
}
export function getInteractionUI(request: Interaction): ToolInteractionAdapter | undefined {
  return request.kind === 'question' ? AskUserQuestion.interaction : undefined;
}
export function isVisibleToolMessage(message: Message, showFailures = true): boolean {
  const call = messageToolCall(message);
  if (!call) return true;
  if (message.step?.state === 'running' && message.step.briefCheck) return true;
  const silent = (message.step?.terminalVisibility ?? defaultToolRegistry.getTerminalVisibility(call.name)) === 'silent';
  const ui = getToolUI(call.name);
  if (!silent && ui.visibility !== 'hidden' && (ui.drawn?.(message) ?? true)) return true;
  // Hidden and silent tools draw nothing on success; a failed call shows one quiet row so the failure is never lost.
  return showFailures && (message.step?.state === 'failed' || Boolean(message.step?.disposition));
}
