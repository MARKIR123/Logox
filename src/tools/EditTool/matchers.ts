/**
 * Fallback matchers for Edit, tried in order only when `old_string` is not found exactly. They work on LF-normalised text and report spans in it.
 * A fallback is accepted only when it names exactly one place (or, for replace_all, one distinct text); anything looser is left to the caller's
 * error. The whole-line matchers can widen what an old_string selects, so replace_all never uses them.
 */
export interface EditSpan {readonly start: number; readonly end: number}

export interface FallbackMatch {
  readonly spans: EditSpan[];
  /** new_string adjusted to the text actually matched (indentation delta, quote style, unescaped characters). */
  readonly replacement: string;
  /** What the matcher did, for the tool result: "matched after <note>". */
  readonly note: string;
}
export type FallbackResult =
  | ({readonly kind: 'matched'} & FallbackMatch)
  | {readonly kind: 'ambiguous'; readonly count: number; readonly note: string};

interface Attempt {
  readonly spans: EditSpan[];
  /** Builds the replacement for the file text that the first span actually covers. */
  readonly adjust: (actual: string) => string;
}
interface Matcher {
  readonly note: string;
  /** Selects whole lines, so it may match more than the old_string says: not allowed with replace_all. */
  readonly broad: boolean;
  find(text: string, old: string, replacement: string): Attempt | undefined;
}

/** All places `needle` occurs, overlapping ones included so that overlap counts as ambiguity. */
function occurrences(text: string, needle: string): EditSpan[] {
  const spans: EditSpan[] = [];
  if (!needle) return spans;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) spans.push({start: at, end: at + needle.length});
  return spans;
}

// ---- 1. Typographic characters -------------------------------------------------------------------------------------------------------------
// Every mapping is one UTF-16 unit to one unit, so offsets in the normalised text are offsets in the real text.
const SINGLE_QUOTES = '‘’‚‛′', DOUBLE_QUOTES = '“”„‟″';
const DASHES = '‐‑‒–—−';
const SPACES = '\u00A0\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u202F\u3000';
const TYPOGRAPHIC_PATTERN = new RegExp('[' + SINGLE_QUOTES + DOUBLE_QUOTES + DASHES + SPACES + ']', 'g');
function straighten(value: string): string {
  return value.replace(TYPOGRAPHIC_PATTERN, char => SINGLE_QUOTES.includes(char) ? "'" : DOUBLE_QUOTES.includes(char) ? '"' : DASHES.includes(char) ? '-' : ' ');
}

const LEFT_DOUBLE = '“', RIGHT_DOUBLE = '”', LEFT_SINGLE = '‘', RIGHT_SINGLE = '’';
function curl(value: string, quote: '"' | "'"): string {
  const chars = [...value];
  return chars.map((char, index) => {
    if (char !== quote) return char;
    const previous = chars[index - 1], next = chars[index + 1];
    if (quote === "'" && previous !== undefined && /\p{L}/u.test(previous) && next !== undefined && /\p{L}/u.test(next)) return RIGHT_SINGLE;
    const opening = previous === undefined || /[\s([{–—]/.test(previous);
    return quote === '"' ? (opening ? LEFT_DOUBLE : RIGHT_DOUBLE) : (opening ? LEFT_SINGLE : RIGHT_SINGLE);
  }).join('');
}

const quotes: Matcher = {
  note: 'normalising quotes and typographic characters', broad: false,
  find(text, old, replacement) {
    const flatText = straighten(text), flatOld = straighten(old);
    if (flatText === text && flatOld === old) return undefined;
    return {
      spans: occurrences(flatText, flatOld),
      // Keep the file's quote style: a match that holds curly quotes means the file uses them there.
      adjust: actual => {
        let result = replacement;
        if (/[“”]/.test(actual)) result = curl(result, '"');
        if (/[‘’]/.test(actual)) result = curl(result, "'");
        return result;
      },
    };
  },
};

// ---- 2. Read line-number prefixes ----------------------------------------------------------------------------------------------------------
/** The text with the `N: `, `N→` or `N<tab>` prefix of every line removed, when every line carries one and the numbers count up by one. */
export function stripLineNumbers(value: string): string | undefined {
  const lines = value.split('\n'), trailing = lines.length > 1 && lines[lines.length - 1] === '';
  const body = trailing ? lines.slice(0, -1) : lines, stripped: string[] = [];
  let previous: number | undefined;
  for (const line of body) {
    const match = /^[ \t]*(\d+)(?:(?:: |→|\t)(.*)|:)$/.exec(line);
    if (!match) return undefined;
    const number = Number(match[1]);
    if (previous !== undefined && number !== previous + 1) return undefined;
    previous = number;
    stripped.push(match[2] ?? '');
  }
  return stripped.join('\n') + (trailing ? '\n' : '');
}

const lineNumbers: Matcher = {
  note: 'removing Read line-number prefixes', broad: false,
  find(text, old, replacement) {
    const stripped = stripLineNumbers(old);
    if (stripped === undefined || !stripped.trim()) return undefined;
    // new_string copied from the same Read output carries the same prefixes; one that does not is taken as written.
    return {spans: occurrences(text, stripped), adjust: () => stripLineNumbers(replacement) ?? replacement};
  },
};

// ---- whole-line helpers ----------------------------------------------------------------------------------------------------------------------
/** Windows of whole lines of `text` that equal the search lines under `same`; a search ending in a newline must be followed by one in the text. */
function lineWindows(text: string, old: string, same: (actual: string[], wanted: string[]) => boolean): EditSpan[] {
  const trailing = old.endsWith('\n'), wanted = (trailing ? old.slice(0, -1) : old).split('\n');
  if (wanted.every(line => !line.trim())) return [];
  const lines = text.split('\n'), starts: number[] = [];
  let offset = 0;
  for (const line of lines) {starts.push(offset); offset += line.length + 1;}
  const spans: EditSpan[] = [];
  for (let first = 0; first + wanted.length <= lines.length; first++) {
    const last = first + wanted.length - 1;
    if (trailing && last >= lines.length - 1) break;
    if (!same(lines.slice(first, last + 1), wanted)) continue;
    spans.push({start: starts[first]!, end: starts[last]! + lines[last]!.length + (trailing ? 1 : 0)});
  }
  return spans;
}

// ---- 3. Trailing whitespace ----------------------------------------------------------------------------------------------------------------
const trailingWhitespace: Matcher = {
  note: 'ignoring trailing whitespace', broad: true,
  find(text, old, replacement) {
    const spans = lineWindows(text, old, (actual, wanted) => actual.every((line, index) => line.trimEnd() === wanted[index]!.trimEnd()));
    return {spans, adjust: () => replacement};
  },
};

// ---- 4. Uniform indentation shift ----------------------------------------------------------------------------------------------------------
function indentOf(line: string): string {return /^[ \t]*/.exec(line)![0];}
/** The leading whitespace shared by every non-blank line (their longest common prefix), or undefined when all lines are blank. */
function commonIndent(lines: readonly string[]): string | undefined {
  let common: string | undefined;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = indentOf(line);
    if (common === undefined) {common = indent; continue;}
    let length = 0;
    while (length < common.length && length < indent.length && common[length] === indent[length]) length++;
    common = common.slice(0, length);
  }
  return common;
}

const indentation: Matcher = {
  note: 'adjusting indentation', broad: true,
  find(text, old, replacement) {
    const wanted = (old.endsWith('\n') ? old.slice(0, -1) : old).split('\n');
    if (wanted.length < 2) return undefined;
    const base = commonIndent(wanted);
    if (base === undefined) return undefined;
    // The delta cannot be applied to a line of new_string indented less than old_string was; the matcher then does not apply.
    if (replacement.split('\n').some(line => line.trim() && !line.startsWith(base))) return undefined;
    const dedent = (line: string, indent: string): string => line.trim() ? line.slice(indent.length) : '';
    const spans = lineWindows(text, old, (actual, search) => {
      const indent = commonIndent(actual);
      return indent !== undefined && actual.every((line, index) => line.trim() ? dedent(line, indent) === dedent(search[index]!, base) : !search[index]!.trim());
    });
    return {
      spans,
      adjust: actual => {
        const target = commonIndent(actual.split('\n'));
        if (target === undefined || target === base) return replacement;
        return replacement.split('\n').map(line => line.trim() ? target + line.slice(base.length) : line).join('\n');
      },
    };
  },
};

// ---- 5. Escaped \n and \t ----------------------------------------------------------------------------------------------------------------------
const ESCAPES = /\\\\|\\r\\n|\\n|\\t/g;
const unescape = (value: string): string => value.replace(ESCAPES, token => token === '\\\\' ? token : token === '\\t' ? '\t' : '\n');
const hasEscapes = (value: string): boolean => /\\[nt]/.test(value);
const isEscapedOnly = (value: string): boolean => !/[\n\t]/.test(value);

const escapes: Matcher = {
  note: 'unescaping literal \\n and \\t', broad: false,
  find(text, old, replacement) {
    if (!hasEscapes(old) || !isEscapedOnly(old)) return undefined;
    const literal = unescape(old);
    if (literal === old) return undefined;
    // A replacement that already holds real newlines or tabs is not written in escaped style; it is kept as written.
    return {spans: occurrences(text, literal), adjust: () => isEscapedOnly(replacement) && hasEscapes(replacement) ? unescape(replacement) : replacement};
  },
};

const MATCHERS: readonly Matcher[] = [quotes, lineNumbers, trailingWhitespace, indentation, escapes];

function overlaps(spans: readonly EditSpan[]): boolean {
  return spans.some((span, index) => index > 0 && span.start < spans[index - 1]!.end);
}

/**
 * The first matcher that finds anything decides. One match (replace_all: one distinct text, no overlap) is `matched`; several are `ambiguous`,
 * which stops the search, as a looser matcher after an ambiguous one would only match more.
 */
export function findFallback(text: string, old: string, replacement: string, replaceAll: boolean): FallbackResult | undefined {
  for (const matcher of MATCHERS) {
    if (replaceAll && matcher.broad) continue;
    const attempt = matcher.find(text, old, replacement);
    if (!attempt || !attempt.spans.length) continue;
    const spans = [...attempt.spans].sort((x, y) => x.start - y.start);
    const actual = text.slice(spans[0]!.start, spans[0]!.end);
    const unique = replaceAll ? !overlaps(spans) && spans.every(span => text.slice(span.start, span.end) === actual) : spans.length === 1;
    if (!unique) return {kind: 'ambiguous', count: spans.length, note: matcher.note};
    return {kind: 'matched', spans, replacement: attempt.adjust(actual), note: matcher.note};
  }
  return undefined;
}
