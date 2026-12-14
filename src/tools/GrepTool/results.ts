import type {ScriptData} from '../ScriptTool/contracts.js';
import type {ToolResult} from '../types.js';

type Row = ScriptData<'Grep'>['rows'][number];

/** Both search engines produce the same rows. Formatting a path or hiding line numbers never changes the data. */
export function contentRow(path: string, line: number, raw: string, context = false): Row {
  const text = raw.trimEnd();
  return {path, line, text: text.slice(0, 2000), ...(context ? {context} : {}), ...(text.length > 2000 ? {clipped: true} : {})};
}

export function grepResult(rows: Row[], limited: boolean, numbers = true): ToolResult {
  const output = rows.map(({path, line, text, context, count}) => {
    if (count !== undefined) return path + ':' + count;
    if (line === undefined) return path;
    if (context) return path + '-' + line + '- ' + text;
    return path + (numbers ? ':' + line : '') + ': ' + text;
  });
  // Preserve the full display output for offload. Keep the extra JSON sent into the guest bounded.
  let size = 0;
  const cut = output.findIndex(value => (size += value.length) > 256 * 1024);
  return {
    text: (output.join('\n') || 'No matches found.') + (limited ? '\n(Display limit reached, search stopped)' : ''),
    isError: false,
    scriptData: {rows: cut < 0 ? rows : rows.slice(0, cut), limited: limited || cut >= 0},
  };
}
