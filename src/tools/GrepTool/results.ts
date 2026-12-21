import type {ScriptData} from '../ScriptTool/contracts.js';
import type {ToolResult} from '../types.js';
import type {GrepArgs} from './GrepTool.js';

type Row = ScriptData<'Grep'>['rows'][number];
export const DEFAULT_HEAD_LIMIT = 250;
const MAX_TEXT = 2000;

/** Both search engines produce the same rows. Formatting a path or hiding line numbers never changes the data. */
export function contentRow(path: string, line: number, raw: string, context = false): Row {
  // Remove the record terminator only. Trailing spaces may be the match itself.
  const text = raw.replace(/\r?\n$/, '');
  const clipped = text.length > MAX_TEXT;
  const stop = clipped && /[\uD800-\uDBFF]/.test(text[MAX_TEXT - 1]!) ? MAX_TEXT - 1 : MAX_TEXT;
  return {path, line, text: text.slice(0, stop), ...(context ? {context} : {}), ...(clipped ? {clipped} : {})};
}

/** ripgrep-style headings. Each numbered record keeps its original body and separator.
 * Singletons cost no more than a flat record, but don't switch formats unless a path repeats. */
function groupedContent(rows: Row[], output: string[]): string | undefined {
  if (!rows.some((row, i) => row.path === rows[i - 1]?.path)) return;
  const lines: string[] = [];
  for (const [i, row] of rows.entries()) {
    if (!row.line || /[\r\n]/.test(row.text ?? '')) return;
    if (row.path !== rows[i - 1]?.path) {
      if (!row.path || /^[0-9]+[:-] |[\r\n]/.test(row.path)) return;
      lines.push(row.path);
    }
    // Strip the known path and its separator, not any path-like text in the match.
    lines.push(output[i]!.slice(row.path.length + 1));
  }
  if (output.length > rows.length) lines.push(output[rows.length]!);
  return lines.join('\n');
}

export function grepResult(rows: Row[], limited: boolean, args: GrepArgs): ToolResult {
  const mode = args.output_mode ?? 'files_with_matches', limit = args.head_limit ?? DEFAULT_HEAD_LIMIT;
  const files = new Set<string>();
  let matches = 0, context = 0, clipped = 0;
  // The guest's data budget is independent of display annotations and does not truncate the model output.
  let size = 0, cut = rows.length;
  const output = rows.map((row, index) => {
    const {path, line, count} = row;
    files.add(path);
    if (row.context) context++;
    else matches += count ?? 1;
    const record = count !== undefined ? path + ':' + count : line === undefined ? path
      : row.context ? path + '-' + line + '- ' + row.text : path + (args['-n'] === false ? '' : ':' + line) + ': ' + row.text;
    size += record.length;
    if (size > 256 * 1024 && cut === rows.length) cut = index;
    if (!row.clipped) return record;
    clipped++;
    return record + ' … [clipped]';
  });
  if (limited) output.push(`(Search stopped at ${limit} record${limit === 1 ? '' : 's'}.)`);
  const inlineText = mode === 'content' && args['-n'] !== false && !args.multiline ? groupedContent(rows, output) : undefined;
  const search = {mode, files: files.size, matches, context, clipped, limited, limit};
  return {
    text: output.join('\n') || 'No matches found.',
    ...(inlineText ? {inline: {text: inlineText, facts: {search: {...search, grouped: true as const}}}} : {}),
    facts: {search},
    isError: false,
    scriptData: {rows: cut === rows.length ? rows : rows.slice(0, cut), limited: limited || cut < rows.length},
  };
}
