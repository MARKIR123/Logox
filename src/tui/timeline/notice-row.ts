// A runtime notice (the prosoche's check, a Shell job's wake; `src/runtime/provenance.ts:runtimeNoticeSchema`) as its own dim row:
// `◌ Prosoche · Techne 12m on "title" · 14 calls · 2 files`. Clicking the row opens the full notice text (12-row cap with the shared expander).
// It is never a peer message: no sender glyph, colour or name. Live and restored windows draw it through this one function.
import {stripEventHeader} from '../../runtime/envelope.js';
import {faintColor} from '../appearance/colors.js';
import {palette} from '../appearance/theme.js';
import {type createBuilder, type FrameWrap} from './scene.js';
import {pushPeerBody} from './peer-message.js';
import {noticeFoldId} from './fold-id.js';
import {CORNER, CORNER_INDENT, hostFrame, indented} from './corner-core.js';
import {pushToolBody, receiptBody} from './tool-card.js';
import {jobNoticeBody} from '../../tools/ShellJobTool/prompt.js';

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
  readonly shell?: boolean | undefined;
  readonly attached?: boolean;
}

export function pushNoticeRow(builder: ReturnType<typeof createBuilder>, block: NoticeRowBlock): void {
  const frame = hostFrame(builder, block.frame);
  const foldId = noticeFoldId(block.id);
  const title = block.label.replace(/\s+/g, ' ');
  const color = block.tone === 'error' ? palette.error : faintColor();
  builder.pushOrdinaryCard({id: foldId, kind: 'Tool', title, railColor: block.rail,
    parentFrame: block.attached ? indented(frame, CORNER_INDENT) : frame,
    mark: block.attached ? CORNER : NOTICE_GLYPH, markColor: palette.muted,
    titleSegments: [{text: title, color: builder.hoveredFoldId === foldId && !block.tone ? frame.surfaceColor ?? builder.surfaceColor : color,
      ...(builder.hoveredFoldId === foldId ? {bold: true} : {})}],
    open: block.expanded, bodyLines: [], renderBody(inner) {
      const body = stripEventHeader(block.text.trimStart()).trim();
      if (block.shell) pushToolBody(builder, block.id, block.rail, inner, receiptBody(jobNoticeBody(body)), block.bodyExpanded);
      else pushPeerBody(builder, {id: block.id, body, expanded: block.bodyExpanded, color: palette.muted, frame: inner});
    }});
}
