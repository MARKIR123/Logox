// The one rule (docs/DESIGN-PRINCIPLES.md principle 3): `─── Title ──────── Right ───`. Chrome rules (page top and bottom, section headings, the Inbox) take the window
// colour; a plain divider inside content takes `palette.line`. Pure: styled segments, each tagged with the part it belongs to so hosts can hit-test `right`.
import stringWidth from 'string-width';
import {clipLine, safeText} from '../terminal/text.js';

export interface RulePiece {readonly text: string; readonly color?: string; readonly bold?: boolean}
export interface RuleSegment {text: string; color: string; bold?: boolean; part: 'rule' | 'title' | 'right'}
export interface RuleInput {
  readonly width: number;
  /** Colour of the dashes (and of any piece without its own colour): the window colour for chrome, `palette.line` for a divider. */
  readonly color: string;
  /** Heading after the leading dashes: a string, or pieces with their own colour and weight. */
  readonly title?: string | readonly RulePiece[];
  /** A label before the trailing dashes (a control such as `Send all`); dropped when the title would fall under five cells with it. */
  readonly right?: string | readonly RulePiece[];
}
export interface RuleRow {
  readonly segments: RuleSegment[];
  /** Cell range of the right label, or undefined when it is absent or did not fit. */
  readonly rightRange?: {readonly x0: number; readonly x1: number};
}

export const RULE_LEAD = '───';
const MIN_TITLE = 5;
const pieces = (value: string | readonly RulePiece[]): RulePiece[] => typeof value === 'string' ? [{text: safeText(value)}] : value.map(piece => ({...piece, text: safeText(piece.text)}));
const widthOf = (value: readonly RulePiece[]): number => value.reduce((sum, piece) => sum + stringWidth(piece.text), 0);
function clipPieces(value: readonly RulePiece[], room: number): RulePiece[] {
  const out: RulePiece[] = [];
  let left = Math.max(0, room);
  for (const piece of value) {
    if (left <= 0) break;
    const text = clipLine(piece.text, left);
    out.push({...piece, text});
    left -= stringWidth(text);
  }
  return out;
}

/** The rule as segments: no title is dashes across `width`; a title is `─── Title ───…`; with `right` the label sits before the closing `───`. */
export function ruleRow(input: RuleInput): RuleRow {
  const width = Math.max(0, input.width), color = input.color;
  const dashes = (count: number): RuleSegment[] => count > 0 ? [{text: '─'.repeat(count), color, part: 'rule'}] : [];
  if (input.title === undefined || width < RULE_LEAD.length + 1 + MIN_TITLE + 2) return {segments: dashes(width)};
  const title = pieces(input.title), right = input.right === undefined ? undefined : pieces(input.right);
  const rightWidth = right ? widthOf(right) : 0;
  // `─── ` + title + ` ` + fill (1+) [+ ` ` + right + ` ───`]
  const base = RULE_LEAD.length + 1 + 1 + 1, tail = right ? 1 + rightWidth + 1 + RULE_LEAD.length : 0;
  const showRight = right !== undefined && width - base - tail >= MIN_TITLE;
  const shown = clipPieces(title, width - base - (showRight ? tail : 0));
  const fill = Math.max(1, width - (RULE_LEAD.length + 1) - widthOf(shown) - 1 - (showRight ? tail : 0));
  const segments: RuleSegment[] = [{text: RULE_LEAD + ' ', color, part: 'rule'},
    ...shown.map((piece): RuleSegment => ({text: piece.text, color: piece.color ?? color, ...(piece.bold ? {bold: true} : {}), part: 'title'})),
    {text: ' ' + '─'.repeat(fill), color, part: 'rule'}];
  if (!showRight) return {segments};
  const x0 = width - RULE_LEAD.length - 1 - rightWidth;
  segments.push({text: ' ', color, part: 'rule'},
    ...right!.map((piece): RuleSegment => ({text: piece.text, color: piece.color ?? color, ...(piece.bold ? {bold: true} : {}), part: 'right'})),
    {text: ' ' + RULE_LEAD, color, part: 'rule'});
  return {segments, rightRange: {x0, x1: x0 + rightWidth}};
}
