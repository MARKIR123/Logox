// Scroller text helpers: CJK-aware paragraph joining, display-width wrapping and ellipsis clipping.
import {clipLine, displayWidth as stringWidth, safeText} from '../terminal/text.js';

const graphemes = new Intl.Segmenter('zh', {granularity: 'grapheme'});

const CJK_OR_FULLWIDTH = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

/** Join single hard line breaks within a paragraph (no stray space between CJK/fullwidth characters). */
function joinParagraphLines(rawParagraph: string): string {
  const parts = rawParagraph.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let joined = '';
  for (const part of parts) {
    if (!joined) {joined = part; continue;}
    const lastChar = [...joined].at(-1) ?? '';
    const firstChar = [...part][0] ?? '';
    const needSpace = !(CJK_OR_FULLWIDTH.test(lastChar) || CJK_OR_FULLWIDTH.test(firstChar));
    joined += (needSpace ? ' ' : '') + part;
  }
  return joined.replace(/[ \t]+/g, ' ').trim();
}

/** Split a paragraph into CJK-aware wrap tokens (ASCII word runs stay atomic; CJK/wide graphemes break cleanly at display width). */
function wrapTokens(paragraph: string): string[] {
  const tokens: string[] = [];
  let run = '';
  const flush = () => {if (run) {tokens.push(run); run = '';}};
  for (const {segment} of graphemes.segment(paragraph)) {
    if (segment === ' ' || segment === '\t') {
      flush();
      if (tokens.length > 0 && tokens[tokens.length - 1] !== ' ') tokens.push(' ');
    } else if (CJK_OR_FULLWIDTH.test(segment) || stringWidth(segment) > 1) {
      flush();
      tokens.push(segment);
    } else {
      run += segment;
    }
  }
  flush();
  return tokens;
}

/**
 * Reflow multi-line text into paragraphs (joining single source line breaks, preserving blank-line paragraph breaks),
 * wrap by display width with CJK awareness, and clip to at most `maxLines` lines with an ellipsis when truncated.
 */
export function reflowSynopsis(text: string, maxWidth: number, maxLines: number): string[] {
  if (maxWidth <= 0 || maxLines <= 0) return [];
  const paragraphs = safeText(text)
    .split(/\r?\n[ \t]*\r?\n+/)
    .map(joinParagraphLines)
    .filter(Boolean);
  if (!paragraphs.length) return [];

  const lines: string[] = [];
  let truncated = false;

  for (let p = 0; p < paragraphs.length; p++) {
    if (lines.length >= maxLines) {truncated = true; break;}
    const tokens = wrapTokens(paragraphs[p]!);
    let line = '';
    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t]!;
      if (tok === ' ' && !line) continue;
      const candidate = line + tok;
      if (stringWidth(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (tok === ' ') {
        if (lines.length + 1 >= maxLines) {
          truncated = t + 1 < tokens.length || p + 1 < paragraphs.length;
          break;
        }
        lines.push(line.trimEnd());
        line = '';
        continue;
      }
      if (line) {
        if (lines.length + 1 >= maxLines) {
          truncated = true;
          const rest = tokens.slice(t).join('');
          line = clipLine((line + rest).trimEnd(), maxWidth);
          break;
        }
        lines.push(line.trimEnd());
        line = '';
      }
      if (stringWidth(tok) > maxWidth) {
        if (lines.length + 1 >= maxLines) {
          truncated = true;
          line = clipLine(tokens.slice(t).join(''), maxWidth);
          break;
        }
        let chunk = '';
        let remainder = '';
        let cutting = false;
        for (const {segment} of graphemes.segment(tok)) {
          if (!cutting && stringWidth(chunk + segment) <= maxWidth) chunk += segment;
          else {cutting = true; remainder += segment;}
        }
        lines.push(chunk || clipLine(tok, maxWidth));
        if (remainder) {
          tokens[t] = remainder;
          t--;
        }
      } else {
        line = tok;
      }
    }
    if (line.trimEnd()) lines.push(line.trimEnd());
    if (truncated) break;
  }

  if (truncated && lines.length > 0 && !lines[lines.length - 1]!.endsWith('…')) {
    lines[lines.length - 1] = clipLine(lines[lines.length - 1]!, Math.max(1, maxWidth - 1)).trimEnd() + '…';
  }
  return lines.slice(0, maxLines);
}

/** Wrap `text` to at most `maxLines` lines of display width `maxWidth`, clipping the last line with `…`. */
export function clipLines(text: string, maxWidth: number, maxLines: number): string[] {
  return reflowSynopsis(text, maxWidth, maxLines);
}

/** Clip `text` to `width` display columns, appending `…` if truncated. */
export function clipEllipsis(text: string, width: number): string {
  const clean = safeText(text).replace(/\s+/g, ' ').trim();
  if (width <= 0) return '';
  if (stringWidth(clean) <= width) return clean;
  if (width === 1) return '…';
  return clipLine(clean, width - 1).trimEnd() + '…';
}
