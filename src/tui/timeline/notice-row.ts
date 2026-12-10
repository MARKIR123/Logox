// A runtime notice (the prosoche's check, a Shell job's wake; `src/runtime/provenance.ts:runtimeNoticeSchema`) as its own dim row:
// `◌ Prosoche · Techne 12m on "title" · 14 calls · 2 files ▸`. Clicking the row opens the full notice text (12-row cap with the shared expander).
// It is never a peer message: no sender glyph, colour or name. Live and restored windows draw it through this one function.
import {faintColor} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import {patchRow, type createBuilder, type FrameWrap, type SceneAction} from './scene.js';
import {pushPeerBody} from './peer-message.js';

export const NOTICE_GLYPH = '◌';
/** The ledger's provenance line (`[Event <id>; …]`) that precedes the notice text; never shown. */
const EVENT = /^\s*\[Event [^\]\n]*\][ \t]*(?:\r?\n|$)/u;
export const noticeBody = (text: string): string => text.replace(EVENT, '').trim();

export interface NoticeRowBlock {
  /** The message id: the row's fold (`toggle_fold`); the body's own expander is `<id>-more`. */
  readonly id: string;
  /** The one-row text after the glyph (`RuntimeNotice.label`). */
  readonly label: string;
  /** The full notice text. */
  readonly text: string;
  readonly expanded: boolean;
  readonly bodyExpanded: boolean;
  readonly rail: string;
  readonly frame?: FrameWrap | undefined;
}

export function pushNoticeRow(builder: ReturnType<typeof createBuilder>, block: NoticeRowBlock): void {
  const frame: FrameWrap = block.frame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  const hovered = builder.hoveredFoldId === block.id, color = hovered ? palette.fg : faintColor();
  const arrow = block.expanded ? ' ▾' : ' ▸';
  const label = clipLine(block.label.replace(/\s+/g, ' '), Math.max(4, frame.innerWidth - stringWidth(NOTICE_GLYPH + ' ' + arrow)));
  const action: SceneAction = {kind: 'toggle_fold', foldId: block.id};
  const first = builder.rows.length;
  builder.pushFramedLine(block.id, block.rail, [{text: NOTICE_GLYPH + ' ', color: palette.muted, selectionOffset: 0}, {text: label, color, selectionOffset: 2},
    {text: arrow, color: hovered ? palette.fg : palette.muted, selectionOffset: 2 + label.length}], frame, action);
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!, endCol = row.gutterCols + stringWidth(row.text.trimEnd());
    builder.rows[index] = patchRow(row, {action, hover: {foldId: block.id, startCol: row.gutterCols, endCol}, hits: [{startCol: row.gutterCols, endCol, action}]});
  }
  if (block.expanded) pushPeerBody(builder, {id: block.id, body: noticeBody(block.text), expanded: block.bodyExpanded, color: palette.muted, frame});
}
