/**
 * Code and tables inside somebody's words. The shared Markdown layout frames them with rules and boxes; here they lie on one quiet piece of ground instead, so the
 * rows, their source ranges, the copy button and the table's hover stay exactly where the layout put them and only the line drawing goes.
 */
import {isLightTheme} from '../appearance/lighting.js';
import {mixHex} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {displayWidth} from '../terminal/text.js';
import {patchRow, type SceneRow, type SceneSegment} from '../timeline/scene.js';
import {highlightLine, languageOf} from '../timeline/tool-code.js';
import {readable} from './block.js';

/** The ground of code and tables: nearer to paper by day, a little moonlight by night. */
const ground = (): string => isLightTheme() ? mixHex('#FFFFFF', palette.bg, 0.5) : mixHex(palette.surface, palette.bg, 0.62);
const words = (row: SceneRow) => (row.segments ?? []).filter(piece => piece.color);
const blank = (text: string) => ' '.repeat(displayWidth(text));

/** Rewrites the rows from `first` on. `bg` is what they already stand on (a dispatch block): then the lines go and no ground is laid. */
export function dressProse(rows: SceneRow[], first: number, bg?: string): void {
  let hasDrawn = false;
  for (let index = first; index < rows.length; index++) {
    if (rows[index]!.drawn) {hasDrawn = true; break;}
  }
  if (!hasDrawn) return;
  let code: {family: ReturnType<typeof languageOf>; inBlock: boolean; width: number; line: SceneSegment[]} | undefined;
  const slab = bg ?? ground(), quiet = readable(palette.muted, slab);
  for (let index = first; index < rows.length; index++) {
    const row = rows[index]!, said = words(row), head = said[0];
    if (!head) continue;
    const {drawn} = row, table = drawn === 'table';
    if (!code && !drawn) continue;
    // A code row is as wide as its rule, a table row as wide as the table.
    const width = code?.width ?? said.reduce((sum, piece) => sum + displayWidth(piece.text), 0);
    let next = said.map((piece): SceneSegment => piece.color === palette.muted ? {...piece, color: quiet} : piece);
    // The box is drawn by pieces of its own: whole rules, and single bars between the cells.
    if (table) next = next.map(piece => piece.color !== quiet || !/^ ?│ ?$|^ ?[┌├└─┐]/.test(piece.text) ? piece : /^├/.test(piece.text)
      ? {...piece, text: '  ' + piece.text.slice(2, -2).replace(/─┼─/g, '   ') + '  ', color: bg ? mixHex(palette.muted, bg, 0.5) : palette.line}
      : {...piece, text: piece.text.replace(/[┌┬┐└┴┘│─]/g, ' ')});
    else if (drawn) {
      const name = drawn === 'open' ? /^── (.*?) ?─*$/.exec(head.text)?.[1] ?? '' : '';
      code = drawn === 'close' ? undefined : {family: languageOf('.' + name), inBlock: false, width, line: []};
      next = next.map((piece, at) => at ? {...piece, text: piece.text.replace(/─/g, ' ')} : {...piece, text: name + blank(piece.text).slice(displayWidth(name))});
    } else if (code) {
      // A wrapped line is read as one: its rows only cut what was coloured together.
      if (!code.line.length) {
        let text = '';
        for (let at = index; at < rows.length; at++) {text += words(rows[at]!).map(piece => piece.text).join(''); if (!rows[at]!.softWrap) break;}
        const lit = highlightLine(text, code.family, code.inBlock);
        code.inBlock = lit.inBlock; code.line = lit.segments;
      }
      next = []; let left = said.reduce((sum, piece) => sum + piece.text.length, 0);
      while (left > 0 && code.line.length) {
        const [piece, ...rest] = code.line, text = piece!.text.slice(0, left);
        next.push({...piece!, text, color: readable(piece!.color!, slab)}); left -= text.length;
        code.line = text === piece!.text ? rest : [{...piece!, text: piece!.text.slice(text.length)}, ...rest];
      }
    }
    // The indent of the frame around the words stays in front of them.
    const all = row.segments ?? [], lead = all.indexOf(head), segments = [...all.slice(0, lead), ...next, ...all.slice(lead).filter(piece => !piece.color)];
    rows[index] = patchRow(row, {segments, displayText: segments.map(piece => piece.text).join(''), ...(bg ? {} : {band: {color: slab, from: 0, to: width, rail: true, open: true}})});
  }
}
