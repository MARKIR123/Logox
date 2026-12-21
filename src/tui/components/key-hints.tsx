import {Text} from 'ink';
import {palette} from '../appearance/theme.js';
import type {FooterPart} from './panel-frame.js';

/** One styled piece of a key-hint line: keys in the body colour, labels and separators muted. */
export interface HintSegment {readonly text: string; readonly key: boolean}

const KEY = /^(?:[↑↓←→]{1,4}|Enter|Esc|Tab|Space|Home|End|PgUp|PgDn|Del|Backspace|F\d{1,2}|(?:Ctrl|Shift|Alt|Cmd)\+\S+|\[[^\]]+\]|[[\]?a-z0-9])$/;
/** A key token, or keys joined by `/` (`Tab/Shift+Tab`); a bare `/` joins keys or is the Search key itself. */
const isKeyToken = (token: string) => token === '/' || token.split('/').every(part => KEY.test(part));

/**
 * Splits a footer such as `↑↓ Move · Enter Open · Esc Close` into key and label pieces. A hint's key is its leading run of
 * key-like tokens (`←↑↓→`, `Enter`, `Ctrl+S`, `[ ]`, `/`, `y`, joined by `/` as in `↑↓ / PgUp PgDn` or `Tab/Shift+Tab`); text without keys stays one muted piece.
 * The text is never changed, so clickable footer regions keep their cells.
 */
export function hintSegments(text: string): HintSegment[] {
  const out: HintSegment[] = [];
  const push = (piece: string, key: boolean) => {
    if (!piece) return;
    const last = out.at(-1);
    if (last && last.key === key) out[out.length - 1] = {text: last.text + piece, key};
    else out.push({text: piece, key});
  };
  for (const [index, hint] of text.split(' · ').entries()) {
    if (index) push(' · ', false);
    const tokens = hint.split(/( +)/);
    let at = 0, keyEnd = 0;
    // Keys lead the hint and are followed by a label; a hint that is only keys (or only words) is plain text.
    while (at < tokens.length) {
      const token = tokens[at]!;
      if (/^ +$/.test(token) || token === '') {at++; continue;}
      if (!isKeyToken(token)) break;
      at++;
      keyEnd = at;
    }
    const keyText = tokens.slice(0, keyEnd).join('');
    const rest = tokens.slice(keyEnd).join('');
    // A lone letter or digit is a key only before a capitalised label (`y Discard`), so prose such as `a skill was saved` stays plain.
    const loneLetter = /^[a-z0-9]$/.test(keyText) && !/^\s*\p{Lu}/u.test(rest);
    if (keyText && rest.trim() && !loneLetter) {
      push(keyText, true);
      push(rest, false);
    } else push(hint, false);
  }
  return out;
}

/** Draws a key-hint line: keys in the body colour, the rest muted; a hovered clickable part takes `hoverColor` in bold. */
export function HintText({text, parts, hovered, hoverColor}: {
  text: string; parts?: readonly FooterPart[] | undefined; hovered?: FooterPart | undefined; hoverColor?: string | undefined;
}) {
  const pieces = parts ?? [{text}];
  return <Text color={palette.muted} wrap="truncate">{pieces.map((part, index) => part === hovered && hoverColor
    ? <Text key={index} color={hoverColor} bold>{part.text}</Text>
    : hintSegments(part.text).map((seg, at) => <Text key={index + ':' + at} color={seg.key ? palette.fg : palette.muted}>{seg.text}</Text>))}</Text>;
}
