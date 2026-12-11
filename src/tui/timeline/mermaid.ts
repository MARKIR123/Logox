import {renderMermaidASCII} from 'beautiful-mermaid';
import {displayWidth} from '../terminal/text.js';

// beautiful-mermaid's text renderer is synchronous (about 10 ms for a flowchart) and has no DOM dependency. Layout runs often,
// so results (including failures) are cached by source and width.
const CACHE_LIMIT = 64;
const cache = new Map<string, readonly string[] | null>();

// The library counts every code point as one column, so a wide grapheme (CJK, emoji) would break box borders and centring. Each one is swapped for a
// private-use pair of one column each (a code unique to the grapheme, then FILLER), rendered, and swapped back, so the diagram is laid out in display cells.
const FILLER = '\ue000', FIRST = 0xe100, LAST = 0xf8ff;
const graphemes = new Intl.Segmenter('zh', {granularity: 'grapheme'});
const placeholder = /[\ue100-\uf8ff]\ue000/g;

function widen(source: string): {readonly text: string; readonly wide: ReadonlyMap<string, string>} | null {
  const wide = new Map<string, string>(), codes = new Map<string, string>();
  let text = '';
  for (const {segment} of graphemes.segment(source)) {
    if (segment.length === 1 && segment.charCodeAt(0) < 0x2e80) {text += segment; continue;}
    if (displayWidth(segment) !== 2) {text += segment; continue;}
    let code = codes.get(segment);
    if (!code) {
      if (FIRST + codes.size > LAST) return null;
      code = String.fromCharCode(FIRST + codes.size); codes.set(segment, code); wide.set(code, segment);
    }
    text += code + FILLER;
  }
  return {text, wide};
}

/** The diagram as Unicode box-drawing rows no wider than `width` display cells, or null (unsupported type, parse error, too wide) so the caller shows the source as code. */
export function renderMermaid(source: string, width: number): readonly string[] | null {
  const key = width + '\0' + source;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let rows: readonly string[] | null = null;
  try {
    const input = widen(source);
    if (input) {
      const text = renderMermaidASCII(input.text, {useAscii: false, colorMode: 'none'});
      const lines = text.replace(/\s+$/, '').split('\n').map(line => line.replace(placeholder, pair => input.wide.get(pair[0]!) ?? pair).replace(/\s+$/, ''));
      // A border that overwrote half a pair leaves a stray placeholder: that diagram is misaligned, so it falls back to source.
      if (lines.length && lines.every(line => displayWidth(line) <= width && !/[\ue000-\uf8ff\x1b]/.test(line))) rows = lines;
    }
  } catch {rows = null;}
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, rows);
  return rows;
}
