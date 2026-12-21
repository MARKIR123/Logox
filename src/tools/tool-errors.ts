import type {ZodIssue} from 'zod';
import {SHELL_JOB_WAIT_INVALID} from './ShellJobTool/prompt.js';

// The TUI shows the batch outcome, not the repair instructions sent to the model.
export const BATCH_REFUSAL = '. To prevent partial side effects, the whole batch was not executed. Submit the corrected call and any other still-needed calls.';
export const RETRY_INVALID_CALL = ' Fix the arguments and reissue only this call.';

export const PERMISSION_DENIED = 'Operation denied. Leave this action stopped. Use an approved alternative, or explain the blocked action to the user if it is required.';
/** `advice` (an automatic approval denial) replaces the generic "leave it stopped" tail with what to do instead. */
export const permissionDenied = (note?: string, reason?: string, advice?: string): string =>
  (reason ? 'Operation denied. ' + reason + ' ' + (advice ?? 'Leave this action stopped. Use an approved alternative or explain the blocked action to the user.') : PERMISSION_DENIED) +
  (note ? ' The user said why: ' + JSON.stringify(note) : '');

export const invalidToolJson = (name: string): string => `Invalid JSON in tool arguments for ${name}. Send one complete JSON object with double-quoted keys and no trailing comma.`;
export const toolArgumentsObject = (value: unknown): string =>
  `Tool arguments must be a JSON object, received ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}. Use named fields inside braces, or {} for a tool that takes no arguments.`;

export function toolUnavailable(name: string, offered: readonly string[], deferred = false): string {
  const next = deferred && offered.includes('LoadTools') ? `Use LoadTools to look up ${name}, then call it with its returned schema.`
    : offered.length ? `Use an offered tool: ${offered.join(', ')}.` : 'No tool is currently offered. Explain the limitation to the user.';
  return `Tool is unavailable for this actor: ${name}. ${next}`;
}

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  for (const key of path) {
    if (typeof input !== 'object' || input === null || !Object.hasOwn(input, key)) return undefined;
    input = Reflect.get(input, key);
  }
  return input;
}

export function argumentFixes(tool: string, issues: readonly ZodIssue[], input?: unknown): string {
  const lines = issues.slice(0, 8).map(issue => {
    const field = issue.path.join('.') || 'arguments';
    const value = valueAt(input, issue.path);
    if (tool === 'ShellJob' && field === 'wait' && issue.code === 'invalid_union') {
      return SHELL_JOB_WAIT_INVALID;
    }
    switch (issue.code) {
      case 'invalid_type':
        return value === undefined ? `${field} is missing. Supply ${field} as ${issue.expected}.`
          : `${field} has the wrong type (${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}). Supply ${issue.expected}.`;
      case 'unrecognized_keys':
        return `${field} contains ${issue.keys.map(key => JSON.stringify(key)).join(', ')}. Remove these fields.`;
      case 'invalid_value':
        return `${field} has an unsupported value. Use ${issue.values.map(item => JSON.stringify(item) ?? String(item)).join(' or ')}.`;
      case 'too_big':
      case 'too_small': {
        if (tool === 'Shell' && field === 'timeout') return 'timeout is outside the supported range. Use seconds between 0.001 and 600, or use run_in_background: true for a long command and wait with ShellJob.';
        if (issue.code === 'too_big' && issue.origin === 'string' && issue.inclusive && typeof value === 'string') {
          const length = tool === 'WebSearch' && field === 'query' ? value.trim().length : value.length;
          return field + ' is too long (' + length + '/' + issue.maximum + ' characters).';
        }
        const units = issue.origin === 'string' ? ' characters' : issue.origin === 'array' || issue.origin === 'set' ? ' items' : '';
        const bound = issue.code === 'too_big' ? `${issue.inclusive ? 'at most' : 'less than'} ${issue.maximum}` : `${issue.inclusive ? 'at least' : 'more than'} ${issue.minimum}`;
        return `${field} is out of range. Supply ${bound}${units}.`;
      }
      case 'custom':
        return `${field}: ${issue.message}`;
      default:
        return `${field}: ${issue.message}. Supply a valid ${field} value in the format shown in the tool schema.`;
    }
  });
  if (issues.length > lines.length) lines.push(`Fix these fields first; ${issues.length - lines.length} additional validation issues were omitted.`);
  return lines.join(' ');
}
