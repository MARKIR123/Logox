import type {Interaction} from '../../runtime/contracts.js';
import {safeText} from '../terminal/text.js';

/** Never let a double activation answer a newly displayed request. */
export const APPROVAL_SETTLE_MS = 400;
type PermissionRequest = Extract<Interaction, {kind: 'permission'}>;
export type ApprovalDecision = 'allow_once' | 'allow_session' | 'allow_project' | 'deny';
export interface ApprovalOption {readonly id: ApprovalDecision; readonly key: 'y' | 's' | 'a' | 'n'; readonly prefix: string; readonly emphasis?: string; readonly suffix?: string}
export interface ApprovalModel {
  readonly tool: string;
  readonly target: {readonly kind: 'shell' | 'target'; readonly text: string};
  /** One plain line saying what the operation is for: the `description` argument, else `Tool · target`. */
  readonly purpose: string;
  readonly risk: string;
  readonly mode?: string | undefined;
  readonly options: readonly ApprovalOption[];
}
const PATH_KEYS = ['file_path', 'path', 'target_file', 'file', 'dir', 'cwd', 'directory'];
const URL_KEYS = ['url', 'uri'];
const MAX_TARGET = 600;
export const toolTitle = (tool: string) => tool.startsWith('mcp:') ? tool : tool.split(/[_\s]+/).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');

/** A compact, human target for the call: the command for shell, the path or URL otherwise, never raw JSON. */
export function approvalTarget(tool: string, args: Readonly<Record<string, unknown>>): ApprovalModel['target'] {
  const clip = (text: string) => safeText(text.length > MAX_TARGET ? text.slice(0, MAX_TARGET) + ' …' : text);
  const command = args.command;
  if (tool.toLowerCase() === 'shell' && typeof command === 'string') return {kind: 'shell', text: clip(command.trim())};
  for (const key of [...PATH_KEYS, ...URL_KEYS]) {
    const value = args[key];
    if (typeof value === 'string' && value) return {kind: 'target', text: clip(value)};
  }
  for (const key of ['paths', 'files']) {
    const value = args[key];
    if (Array.isArray(value) && value.length) return {kind: 'target', text: clip(value.filter(item => typeof item === 'string').slice(0, 3).join(', ') + (value.length > 3 ? ' +' + (value.length - 3) + ' more' : ''))};
  }
  const parts = Object.entries(args).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)).slice(0, 3)
    .map(([key, value]) => key + ': ' + (typeof value === 'string' && value.length > 60 ? value.slice(0, 60) + '…' : String(value)));
  return {kind: 'target', text: clip(parts.join(' · '))};
}

/** The one-line purpose of a call: its `description` argument when present, else a generated `Tool · target`. */
export function approvalPurpose(tool: string, args: Readonly<Record<string, unknown>>): string {
  const description = args.description;
  if (typeof description === 'string' && description.trim()) return safeText(description.replace(/\s+/g, ' ').trim().slice(0, 200));
  const target = approvalTarget(tool, args).text.replace(/\s+/g, ' ');
  return safeText(toolTitle(tool) + (target ? ' · ' + (target.length > 100 ? target.slice(0, 100) + '…' : target) : ''));
}

export function approvalModel(request: PermissionRequest, actorName: string, command: 'preview' | 'full' = 'preview'): ApprovalModel {
  const options: ApprovalOption[] = [{id: 'allow_once', key: 'y', prefix: 'Allow once'}];
  if (request.suggestion) {
    options.push({id: 'allow_session', key: 's', prefix: 'Allow ', emphasis: request.suggestion.label, suffix: ' for this session'});
    if (!request.suggestion.sessionOnly) {
      options.push({id: 'allow_project', key: 'a', prefix: 'Always allow ', emphasis: request.suggestion.label, suffix: ' in this project'});
    }
  }
  const suffix = 'and tell ' + actorName + ' why…';
  options.push({id: 'deny', key: 'n', prefix: 'Deny ', suffix});
  const target = approvalTarget(request.tool, request.arguments);
  // The sheet and its scrollable fallback must measure and show the same unabridged command.
  const raw = request.arguments.command;
  const shown = command === 'full' && target.kind === 'shell' && typeof raw === 'string'
    ? {...target, text: safeText(raw.trim())} : target;
  return {tool: toolTitle(request.tool), target: shown, purpose: approvalPurpose(request.tool, request.arguments), risk: safeText(request.reason), mode: request.mode, options};
}
export const optionIndex = (model: ApprovalModel, key: string) => model.options.findIndex(option => option.key === key);
