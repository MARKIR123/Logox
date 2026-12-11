// A runtime notice (the prosoche's check, a Shell job's wake; `src/runtime/provenance.ts:runtimeNoticeSchema`) as its own dim row:
// `◌ Prosoche · Techne 12m on "title" · 14 calls · 2 files`. Clicking the row opens the full notice text (12-row cap with the shared expander).
// It is never a peer message: no sender glyph, colour or name. Live and restored windows draw it through this one function.
import {stripEventHeader} from '../../runtime/envelope.js';
import {faintColor} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {hoverStyle} from '../appearance/hover.js';
import {foldMark, FOLD_MARK_COLS} from './fold-mark.js';
import {clipLine, displayWidth as stringWidth} from '../terminal/text.js';
import {patchRow, type createBuilder, type FrameWrap, type SceneAction} from './scene.js';
import {pushPeerBody} from './peer-message.js';
import {noticeFoldId} from './fold-id.js';

export const NOTICE_GLYPH = '◌';
/** A runtime system text as a row label: `[Context] Compacted ~9k to ~3k` reads `Context · Compacted ~9k to ~3k`; first line only. */
export function systemNoticeLabel(text: string): string {
  const first = text.trim().split(/\r?\n/)[0]?.trim() ?? '';
  const tagged = /^\[([A-Za-z][\w ]*)\]\s*(.*)$/u.exec(first);
  return tagged ? (tagged[2] ? `${tagged[1]} · ${tagged[2]}` : tagged[1]!) : first;
}
/** Failures keep the error colour: the row names one in its own words. */
export const isFailureNotice = (text: string): boolean => /\b(?:fail(?:ed|ure|s)?|could not|cannot|unable|invalid|error)\b/iu.test(text.split(/\r?\n/)[0] ?? '');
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
  /** `error`: a failure the row reports, drawn in the error colour. */
  readonly tone?: 'error' | undefined;
}

export function pushNoticeRow(builder: ReturnType<typeof createBuilder>, block: NoticeRowBlock): void {
  const frame: FrameWrap = block.frame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  const foldId = noticeFoldId(block.id);
  const hovered = builder.hoveredFoldId === foldId, windowColor = frame.surfaceColor ?? builder.surfaceColor;
  const rest = block.tone === 'error' ? palette.error : faintColor();
  const label = clipLine(block.label.replace(/\s+/g, ' '), Math.max(4, frame.innerWidth - stringWidth(NOTICE_GLYPH + ' ') - FOLD_MARK_COLS));
  const action: SceneAction = {kind: 'toggle_fold', foldId};
  const first = builder.rows.length;
  builder.pushFramedLine(block.id, block.rail, [{text: NOTICE_GLYPH + ' ', color: palette.muted, selectionOffset: 0}, {text: label, ...hoverStyle(hovered, windowColor, {color: rest}), selectionOffset: 2},
    {...foldMark(block.expanded, hovered, windowColor), selectionOffset: 2 + label.length}], frame, action);
  for (let index = first; index < builder.rows.length; index++) {
    const row = builder.rows[index]!, endCol = row.gutterCols + stringWidth(row.text.trimEnd());
    builder.rows[index] = patchRow(row, {action, hover: {foldId, startCol: row.gutterCols, endCol}, hits: [{startCol: row.gutterCols, endCol, action}]});
  }
  if (block.expanded) pushPeerBody(builder, {id: block.id, body: stripEventHeader(block.text.trimStart()).trim(), expanded: block.bodyExpanded, color: palette.muted, frame});
}
