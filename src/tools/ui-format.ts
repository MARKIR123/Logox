import {isAbsolute, relative} from 'node:path';
import type {ToolCall} from '../runtime/messages.js';
import {cast} from '../actors/ensemble.js';

const SCRATCHPAD_ACTOR_PATH = /(?:^|[\\/])logox-scratchpad[\\/][^\\/]+[\\/][^\\/]+[\\/](?!pasted[\\/]|tool-results[\\/])[^\\/]+[\\/](.+)$/i;
const SCRATCHPAD_SESSION_PATH = /(?:^|[\\/])logox-scratchpad[\\/][^\\/]+[\\/][^\\/]+(?:[\\/](.+))?$/i;

/** Shows a path relative to the workspace when it lies inside it (forward slashes), or relative to the actor's scratchpad (`scratchpad/...`); other external paths stay as given. */
export function relativeToCwd(path: string, cwd: string | undefined): string {
  if (!path || !isAbsolute(path)) return path;
  const rel = cwd && relative(cwd, path);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.replaceAll(String.fromCharCode(92), '/');
  const scratch = SCRATCHPAD_ACTOR_PATH.exec(path) ?? SCRATCHPAD_SESSION_PATH.exec(path);
  if (scratch) {
    const rest = scratch[1]?.replaceAll(String.fromCharCode(92), '/').replace(/^\/+/, '');
    return rest ? 'scratchpad/' + rest : 'scratchpad';
  }
  return path;
}

const ABSOLUTE_PATH = /(?<![\w.~/\\-])(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?]*[^\s"'`<>|*?.,;:)\]]/g;
const SCRATCHPAD_PATH = /logox-scratchpad[\\/][^\\/]+[\\/][^\\/]+[\\/][^\\/]+(?:[\\/](.*))?$/;

/** Shortens the absolute paths inside free text (an error line, a hint) as titles are shortened: inside the workspace relative, inside an actor's scratchpad `scratchpad/<file>`, others as given. */
export function shortenPaths(text: string, cwd: string | undefined): string {
  return text.replace(ABSOLUTE_PATH, path => {
    const scratch = SCRATCHPAD_PATH.exec(path);
    if (scratch) return 'scratchpad' + (scratch[1] ? '/' + scratch[1].replaceAll(String.fromCharCode(92), '/') : '');
    return relativeToCwd(path, cwd);
  });
}

export function formatToolTitle(call: ToolCall, keys: readonly string[], cwd?: string): string {
  try {
    const args: unknown = JSON.parse(call.arguments);
    if (!args || typeof args !== 'object') return call.name;
    const description = Reflect.get(args, 'description') ?? Reflect.get(args, 'summary');
    const intent = typeof description === 'string' ? description.trim() : '';
    for (const key of keys) {
      const value: unknown = Reflect.get(args, key);
      if (typeof value !== 'string') continue;
      const detail = (key === 'file_path' || key === 'path' ? relativeToCwd(value, cwd) : value).replace(/\s+/g, ' ').slice(0, 90);
      return intent ? `${call.name} · ${intent} (${detail})` : `${call.name} ${detail}`;
    }
    return intent ? `${call.name} · ${intent}` : call.name;
  } catch {return call.name;}
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function truncateDisplayPath(fullPath: string, maxLength = 45): string {
  if (!fullPath || fullPath.length <= maxLength) return fullPath;
  const isBackslash = fullPath.includes('\\');
  const sep = isBackslash ? '\\' : '/';
  const parts = fullPath.split(/[\\\/]/).filter(Boolean);
  if (parts.length === 0) return fullPath;
  if (parts.length === 1) return '...' + fullPath.slice(-(maxLength - 3));

  const filename = parts[parts.length - 1]!;
  let accumulated = filename;

  for (let i = parts.length - 2; i >= 0; i--) {
    let seg = parts[i]!;
    if (seg.length > 14) {
      seg = seg.slice(0, 8) + '..';
    }
    const next = seg + sep + accumulated;
    if (next.length + 4 <= maxLength) {
      accumulated = next;
    } else {
      break;
    }
  }

  return '...' + sep + accumulated;
}

export function truncateCommand(cmd: string, maxLen = 60): string {
  if (!cmd) return '';
  const commentMatch = /^#\s*([^\r\n]+)/.exec(cmd);
  if (commentMatch) {
    const label = commentMatch[1]!.trim();
    return label.length > maxLen ? label.slice(0, maxLen - 1) + '…' : label;
  }
  const firstLine = cmd.split(/\r?\n/)[0]?.trim().replace(/\s+/g, ' ') ?? '';
  return firstLine.length > maxLen ? firstLine.slice(0, maxLen - 1) + '…' : firstLine;
}

/** Formats rich coordinates and outcome in tool card title (modeled after Claude Code). */
export function formatToolCardTitle(call: ToolCall, resultText?: string, _isCompleted?: boolean, fallbackTitle?: string, cwd?: string): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(call.arguments);
    if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
  } catch {}

  const name = call.name.toLowerCase();
  if (name === 'read') {
    let rawPath = String(args.file_path ?? args.path ?? '');
    if (!rawPath && fallbackTitle) {
      const match = /^Read\s+(.+)$/i.exec(fallbackTitle.trim());
      if (match) rawPath = match[1]!;
    }
    const displayPath = truncateDisplayPath(relativeToCwd(rawPath, cwd));
    return rawPath ? `Read(${displayPath})` : call.name;
  }

  if (name === 'edit') {
    let rawPath = String(args.file_path ?? args.path ?? '');
    if (!rawPath && fallbackTitle) {
      const match = /^Edit\s+(.+)$/i.exec(fallbackTitle.trim());
      if (match) rawPath = match[1]!;
    }
    const displayPath = truncateDisplayPath(relativeToCwd(rawPath, cwd));
    const desc = typeof args.description === 'string' && args.description.trim() ? args.description.trim() : '';
    if (desc) {
      return `Edit · ${desc} (${displayPath})`;
    }
    return rawPath ? `Edit(${displayPath})` : `Edit`;
  }

  if (name === 'write') {
    let rawPath = String(args.file_path ?? args.path ?? '');
    if (!rawPath && fallbackTitle) {
      const match = /^Write\s+(.+)$/i.exec(fallbackTitle.trim());
      if (match) rawPath = match[1]!;
    }
    const displayPath = truncateDisplayPath(relativeToCwd(rawPath, cwd));
    const desc = typeof args.description === 'string' && args.description.trim() ? args.description.trim() : '';
    const content = typeof args.content === 'string' ? args.content : '';
    const count = content ? content.split('\n').length : 0;
    const linePart = count > 0 ? ` · ${count} line${count === 1 ? '' : 's'}` : '';

    if (desc) {
      return `Write · ${desc} (${displayPath})${linePart}`;
    }
    return rawPath ? `Write(${displayPath})${linePart}` : call.name;
  }

  if (name === 'grep') {
    const pattern = String(args.pattern ?? '');
    const rawPath = args.path ? truncateDisplayPath(relativeToCwd(String(args.path), cwd)) : '';
    const desc = typeof args.description === 'string' && args.description.trim() ? args.description.trim() : '';
    const target = rawPath ? `"${pattern}" in ${rawPath}` : `"${pattern}"`;
    if (desc) {
      return `Grep · ${desc} (${target})`;
    }
    return `Grep(${target})`;
  }

  if (name === 'glob') {
    const pattern = String(args.pattern ?? '');
    const rawPath = args.path ? truncateDisplayPath(relativeToCwd(String(args.path), cwd)) : '';
    const desc = typeof args.description === 'string' && args.description.trim() ? args.description.trim() : '';
    const target = rawPath ? `${pattern} in ${rawPath}` : pattern;
    if (desc) {
      return `Glob · ${desc} (${target})`;
    }
    return `Glob(${target})`;
  }

  if (name === 'shell' || name === 'bash') {
    const cmd = truncateCommand(String(args.command ?? ''));
    const desc = typeof args.description === 'string' && args.description.trim() ? args.description.trim() : '';
    if (desc) {
      return `Shell · ${desc}`;
    }
    return cmd ? `Shell(${cmd})` : 'Shell';
  }

  if (name === 'sendmessage') {
    const target = String(args.to ?? '').toLowerCase();
    const role = (cast as any)[target];
    const targetLabel = role ? `${role.symbol} ${role.name}` : target;
    const desc = typeof args.description === 'string' && args.description.trim()
      ? args.description.trim()
      : typeof args.summary === 'string' && args.summary.trim()
        ? args.summary.trim()
        : '';
    const mode = args.mode === 'interrupt' || resultText?.includes('interrupt') ? 'interrupt' : 'queued';
    const descStr = desc ? ` · ${desc}` : '';
    return `SendMessage to ${targetLabel}${descStr} · ${mode}`;
  }

  return fallbackTitle ?? defaultToolTitle(call, cwd);
}

/** Fallback for callers without a tool-specific UI adapter. */
export const defaultToolTitle = (call: ToolCall, cwd?: string): string => formatToolTitle(call, ['file_path', 'path', 'command', 'tool', 'to', 'actor', 'ownerId', 'name', 'url'], cwd);

/** The card title without outcome parts (those belong to the summary): `Read(path)`, `Edit · intent (path)`, `Shell(command)`. */
export function baseCardTitle(call: ToolCall, fallbackTitle?: string, cwd?: string): string {
  const title = formatToolCardTitle(call, undefined, false, fallbackTitle, cwd);
  const name = call.name.toLowerCase();
  if (name === 'write') return title.replace(/ · \d+ lines?$/, '');
  return title;
}

/** Parsed JSON arguments of a call; `{}` when they are not an object. */
/** `Reading src/a.ts`: a fallback stage label for the activity line, one clipped line, built from a call's argument (workspace-relative when it is a path). Never shown as the model's words. */
export function stageText(verb: string, value: unknown, max = 70, cwd?: string): string {
  const detail = typeof value === 'string' ? relativeToCwd(value, cwd).replace(/\s+/g, ' ').trim() : '';
  const text = detail ? `${verb} ${detail}` : verb;
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

export function callArgs(call: ToolCall | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(call?.arguments ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {return {};}
}
