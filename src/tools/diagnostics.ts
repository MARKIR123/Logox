import type {ToolCall} from '../runtime/messages.js';
import type {ToolResult} from './types.js';
import {canonicalToolName} from './types.js';
import {commandText} from './facts.js';
import {builtins} from './catalog.js';
import {diagnoseMcp} from '../extensions/diagnostic.js';

/** Direct and nested cards, and caught Script failures, use the same classification. */
export function failureDisposition(result: ToolResult): ToolResult['disposition'] {
  if (!result.isError) return undefined;
  return result.disposition ?? (result.facts?.command?.state === 'timeout' || /^MCP operation timed out/i.test(result.text) ? 'timeout' : 'error');
}

/** The missing path: a path argument, else the quoted path the OS error names (`open 'x'`, `cannot access 'x'`); undefined when neither is known. */
export function missingPath(args: Record<string, unknown>, rawError: string): string | undefined {
  const argument = String(args.file_path ?? args.path ?? '').trim();
  if (argument) return argument;
  const quoted = /(?:open|stat|scandir|lstat|access|unlink|mkdir|rmdir|rename|copyfile|readdir|chdir|cannot access|cannot find path)\s*,?\s*['"`]([^'"`\r\n]+)['"`]/i.exec(rawError)
    ?? /['"`]([^'"`\r\n]+)['"`][^\r\n]*(?:ENOENT|no such file or directory)/i.exec(rawError);
  return quoted?.[1]?.trim() || undefined;
}

/**
 * Enriches tool errors with clean, two-part actionable self-healing guidance:
 * [Error Context]. [Actionable Prescription].
 */
export function diagnoseToolError(call: ToolCall, result: ToolResult): ToolResult {
  // Child errors already have diagnostics. Never let text in logs replace a Script's applied-effects receipt.
  if (!result.isError || result.disposition === 'denied' || result.disposition === 'skipped' || canonicalToolName(call.name) === 'Script') return result;

  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(call.arguments);
    if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
  } catch {}

  // Direct MCP names (mcp__<server>__<tool>) share the generic `mcp` handler.
  const direct = /^mcp__(.+?)__(.+)$/.exec(call.name);
  if (direct) args = {...args, __server: direct[1], __tool: direct[2]};
  const canonical = canonicalToolName(call.name);
  const handler = canonical ? builtins[canonical].diagnose : direct || call.name === 'mcp' ? diagnoseMcp : undefined;

  if ((canonical === 'Write' || canonical === 'Edit') && result.fileWritten && typeof args.run === 'string') {
    const output = commandText(result.text, result.facts);
    const shell = diagnoseToolError({id: call.id, name: 'Shell', arguments: JSON.stringify({command: args.run})}, {...result, text: output});
    return {...result, text: result.text.slice(0, result.facts?.commandStart ?? 0) + shell.text};
  }

  // 1. Tool-specific diagnostic recipe. A Shell result is the command's own output: the hint follows it, and no generic rewrite below
  // ever replaces it (a compiler's "No such file or directory" is evidence, not a missing argument path).
  if (canonical === 'Shell') {
    const hint = handler?.(args, result.text, result.facts?.command);
    return hint ? {...result, text: result.text.replace(/\s+$/, '') + '\n\n' + hint} : result;
  }
  if (handler) {
    const prescription = handler(args, result.text);
    if (prescription) {
      return {...result, text: prescription};
    }
  }

  // Generic OS I/O error enhancement.
  if (result.text.includes('ENOENT') || result.text.includes('no such file or directory')) {
    const targetPath = missingPath(args, result.text);
    return {
      ...result,
      text: `${targetPath ? `File or path "${targetPath}"` : 'A file or path named in the error'} does not exist. Call Glob to locate the actual path before retrying. Do not guess file names.`,
    };
  }
  if (/\b(?:EACCES|EPERM)\b/.test(result.text)) {
    const path = missingPath(args, result.text);
    return {...result, text: result.text.trimEnd() + `\n\nThe OS refused access${path ? ` to ${JSON.stringify(path)}` : ''}. Confirm that the path is accessible to this process, or ask the user to make it accessible.`};
  }

  return result;
}
