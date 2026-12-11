import {renderMermaidASCII} from 'beautiful-mermaid';
import {displayWidth} from '../terminal/text.js';

// beautiful-mermaid's text renderer is synchronous (about 10 ms for a flowchart) and has no DOM dependency. Layout runs often,
// so results (including failures) are cached by source and width.
const CACHE_LIMIT = 64;
const cache = new Map<string, readonly string[] | null>();

/** The diagram as Unicode box-drawing rows no wider than `width`, or null (unsupported type, parse error, too wide) so the caller shows the source as code. */
export function renderMermaid(source: string, width: number): readonly string[] | null {
  const key = width + '\0' + source;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let rows: readonly string[] | null = null;
  try {
    const text = renderMermaidASCII(source, {useAscii: false, colorMode: 'none'});
    const lines = text.replace(/\s+$/, '').split('\n').map(line => line.replace(/\s+$/, ''));
    if (lines.length && lines.every(line => displayWidth(line) <= width) && !lines.some(line => /\x1b/.test(line))) rows = lines;
  } catch {rows = null;}
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, rows);
  return rows;
}
