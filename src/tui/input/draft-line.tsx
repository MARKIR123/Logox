import {Text} from 'ink';
import {imageLinkStyle} from '../appearance/hover.js';
import {palette} from '../appearance/theme.js';
import {graphemes, linkNumberAt, type InputLine} from './editor.js';

/** Both composer sizes paint the same grapheme ranges; selection takes priority over links. */
export function DraftLine({line, selection, hover, selectionBg = palette.selectionBg}: {
  line: InputLine; selection: {start: number; end: number} | null | undefined; hover: number | undefined; selectionBg?: string;
}) {
  if (!line.links && (!selection || selection.end <= line.start || selection.start >= line.end)) return line.text || ' ';
  const parts = graphemes(line.text);
  const style = (i: number) => selection && selection.start <= i && i < selection.end ? 'selected' : linkNumberAt(line.links, i);
  const spans = [];
  for (let i = 0; i < parts.length;) {
    const kind = style(line.start + i), start = i++;
    while (i < parts.length && style(line.start + i) === kind) i++;
    const text = parts.slice(start, i).join('');
    spans.push(kind === undefined ? text : kind === 'selected'
      ? <Text key={start} color={palette.selectionFg} backgroundColor={selectionBg}>{text}</Text>
      : <Text key={start} {...imageLinkStyle(hover === kind)}>{text}</Text>);
  }
  return spans;
}
