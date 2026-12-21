import type {ToolFacts} from '../facts.js';
import type {SceneSegment} from '../../tui/timeline/scene.js';
import type {ToolUI} from '../ui-types.js';
import {createToolUI, messageToolCall} from '../../tui/timeline/tool-ui.js';
import {cardTitle, receiptBody, renderToolCard, resultView, type ToolLine, type ToolView} from '../../tui/timeline/tool-card.js';
import {faintColor} from '../../tui/appearance/colors.js';
import {palette} from '../../tui/appearance/theme.js';
import {callArgs, stageText} from '../ui-format.js';
import {pathSegments} from '../GlobTool/UI.js';

interface Hit {readonly line: string; readonly text: string; readonly context: boolean}
interface Group {readonly path: string; readonly hits: Hit[]; count?: number}

/** Parses Grep output (content, files_with_matches or count mode) into per-file groups. */
function parseGrep(result: string, {mode, limited, grouped, matches, context}: NonNullable<ToolFacts['search']>): Group[] {
  const rows = result.split('\n');
  if (limited && !grouped) rows.pop();
  const groups: Group[] = [], byPath = new Map<string, Group>();
  const group = (path: string): Group => {
    let found = byPath.get(path);
    if (!found) {found = {path, hits: []}; byPath.set(path, found); groups.push(found);}
    return found;
  };
  if (grouped) {
    let current: Group | undefined, remaining = matches + context;
    for (const row of rows) {
      if (!remaining) break; // Limit notice or runtime notes are not file headings.
      const hit = /^(\d+)([:-]) (.*)$/s.exec(row);
      if (!hit) current = group(row);
      else if (current) {
        current.hits.push({line: hit[1]!, text: hit[3]!, context: hit[2] === '-'});
        remaining--;
      }
    }
    return groups;
  }
  for (const row of rows) {
    if (mode === 'files_with_matches') {group(row); continue;}
    if (mode === 'count') {
      const at = row.lastIndexOf(':'), count = Number(row.slice(at + 1));
      group(at > 0 ? row.slice(0, at) : row).count = Number.isFinite(count) ? count : 0;
      continue;
    }
    // Take the first record separator: context text can itself contain a path:line: reference.
    const hit = /^(.*?)(?::(\d+): |-(\d+)- |: )(.*)$/s.exec(row);
    if (hit) group(hit[1]!).hits.push({line: hit[2] ?? hit[3] ?? '', text: hit[4]!, context: hit[3] !== undefined});
  }
  return groups;
}

/** Splits `text` so every match of `pattern` is bold in the warm highlight color. */
export function highlightMatches(text: string, pattern: RegExp | undefined, base: Omit<SceneSegment, 'text'>): SceneSegment[] {
  if (!pattern) return [{...base, text}];
  const parts: SceneSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    if (!match[0]) continue;
    if (match.index > cursor) parts.push({...base, text: text.slice(cursor, match.index)});
    parts.push({...base, text: match[0], color: palette.highlight, bold: true});
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) parts.push({...base, text: text.slice(cursor)});
  return parts.length ? parts : [{...base, text}];
}

const plural = (count: number, one: string, many = one + 's') => `${count} ${count === 1 ? one : many}`;

/** Group only the displayed body. Neither context rows nor paths carry outcome metadata. */
export function grepView(args: Record<string, unknown>, result: string, facts?: ToolFacts, width = Infinity): ToolView {
  const search = facts?.search;
  if (!search || search.mode === 'glob') return {body: receiptBody(result)};
  const {mode, files, matches, limited, context, clipped} = search;
  const count = mode === 'files_with_matches' ? plural(files, 'file') : plural(matches, 'match', 'matches');
  const total = mode === 'files_with_matches' ? count : count + ' in ' + plural(files, 'file');
  const flags = [limited && 'limited', clipped && (clipped + ' clipped'), facts?.indexed && 'indexed'].filter(Boolean);
  const summary = [...flags, total, context && (context + ' context')].filter(Boolean).join(' · ');
  // A continuation can itself look like a path:line: hit. Keep the original multiline records intact.
  const body = facts?.indexed || (mode === 'content' && args.multiline === true && files) ? receiptBody(result) : {empty: limited ? 'No records returned' : 'No matches',
    lines: () => files ? grepLines(args, parseGrep(result, search), mode) : []};
  return resultView(body, summary, String(flags[0] || count), width);
}

function grepLines(args: Record<string, unknown>, groups: Group[], mode: string): ToolLine[] {
  let pattern: RegExp | undefined;
  try {pattern = new RegExp(String(args.pattern ?? ''), 'g' + (args['-i'] === true ? 'i' : '') + 'u');} catch {pattern = undefined;}
  const faint = faintColor();
  const lines: ToolLine[] = [];
  const width = Math.max(1, ...groups.flatMap(group => group.hits.map(hit => hit.line.length)));
  for (const group of groups) {
    const count = mode === 'count' ? group.count ?? 0 : group.hits.filter(hit => !hit.context).length;
    lines.push({segments: [...pathSegments(group.path), ...(mode === 'files_with_matches' ? [] : [{text: '  ' + count, color: faint}])]});
    for (const hit of group.hits) lines.push({segments: [
      {text: '  ' + hit.line.padStart(width) + '  ', color: faint},
      ...(hit.context ? [{text: hit.text, color: palette.muted}] : highlightMatches(hit.text, pattern, {color: palette.fg}))]});
  }
  return lines;
}

export const UI: ToolUI = {
  ...createToolUI(['pattern', 'path']),
  stageLabel: call => stageText('Searching', typeof callArgs(call).pattern === 'string' ? JSON.stringify(callArgs(call).pattern) : undefined),
  render(context) {
    const call = context.call ?? messageToolCall(context.message);
    if (!call) return;
    const args = callArgs(call);
    renderToolCard(context, {title: cardTitle(context, call), view: result => grepView(args, result, context.message.step?.facts,
      context.frame?.innerWidth ?? context.builder.contentWidth)});
  },
};
