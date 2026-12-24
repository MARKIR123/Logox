import {isPrintableAscii, wrapSegments} from './segments.js';
import {cardRowId, copyTargetId, isFaultFold} from './fold-id.js';
import {isDirector} from '../../runtime/director-id.js';
import type {Activity, Step} from '../../runtime/contracts.js';
import {stepElapsed} from '../../runtime/steps.js';
import {expandedTint, faintColor, quietRail, windowAccent} from '../appearance/colors.js';
import {clipSegments, pushToolLine, type ToolLine} from './tool-card.js';
import {foldMark, FOLD_MARK_COLS} from './fold-mark.js';
import {STOP_LABEL, STOPPING_LABEL, stopControl, type StopState} from './stop-control.js';
import {familyPart} from '../appearance/family.js';
import {hoverStyle} from '../appearance/hover.js';
import {palette} from '../appearance/theme.js';
import {clipLine, displayWidth as stringWidth, patchRow, safeText, segmenter, wrapCells} from '../terminal/text.js';
export {patchRow};
import {userLabel} from '../../config/user-profile.js';
import {customActivityFrames, ownerColor, ownerHeader, ownerStyle, type ActorStyle, type ActorStyles} from '../appearance/actor-style.js';
import {cast} from '../../actors/ensemble.js';
import {type Row} from './viewport.js';
import type {ContentCell} from './selection.js';
import {borderWithCopy, layoutMarkdown, wrapWords, type MarkdownLine, type SourceCell} from './markdown.js';
import {callMark, callMarkColor, toolMark} from '../appearance/call-mark.js';
import {stepStatus, stepIcon, thinkingDuration, swarmElapsed, subtitleClock} from '../appearance/animation.js';

/** Separator between row parts; always its own muted segment. */
export const SEPARATOR = ' · ';
export {TOOL_MARK, toolMark} from '../appearance/call-mark.js';

/** The `■ Stop` control of a card header: drawn at the end of the status by `pushCardHeader`, its hit region computed from the row that draws it (`timeline/stop-control.ts:stopControl`). */
export interface HeaderStop {readonly state: StopState; readonly windowColor: string; readonly action: SceneAction}

export interface SceneSegment {
  readonly text: string;
  readonly color?: string;
  readonly bg?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  /** Links, URLs and domains are always underlined. */
  readonly underline?: boolean;
  /** Marks a ` · ` separator so adjacent segments never merge into it. */
  readonly separator?: true;
  readonly selectionKey?: string;
  readonly selectionOffset?: number;
  readonly imageLink?: SceneAction;
}

export interface SceneAction {
  readonly kind:
    | 'toggle_fold'
    | 'actor_summary'
    | 'actor_body'
    | 'select_permission'
    | 'confirm_permission'
    | 'select_style'
    | 'focus_custom'
    | 'confirm_style'
    | 'select_answer'
    | 'confirm_answer'
    | 'focus_interaction'
    | 'cycle_approval'
    | 'stop_actor'
    | 'open_image'
    | 'apply_title'
    | 'open_plan_task'
    | 'open_command'
    | 'notice_action'
    | 'copy_text'
    | 'jump_bottom'
    | 'jump_message'
    | 'later';
  readonly requestId?: string;
  readonly foldId?: string;
  /** Visible state (a live work group defaults open even without a fold override). */
  readonly expanded?: boolean;
  readonly owner?: string;
  readonly value?: string;
  /** A jump can reveal its destination without toggling it. */
  readonly openFold?: string;
  /** What a `copy_text` action copied, for its notice: `code`, `table`, `math` or `mermaid`. */
  readonly label?: string;
  readonly imageNumber?: number;
  readonly noticeAction?: import('../../runtime/notices.js').NoticeAction;
}

export interface SceneRow extends Row {
  /** Non-selectable message margin; targets refer to the actual speaker, never to rendered text. */
  readonly marginTarget?: import('./message-margin.js').MarginTarget;
  readonly color?: string;
  /** One row of a picture that can be drawn as pixels over its half-block cells (see `terminal/image-graphics.ts`). */
  readonly image?: import('../terminal/image-graphics.js').ImageSlot;
  readonly hover?: {readonly foldId: string; readonly startCol: number; readonly endCol: number};
  /**
   * The tinted band of a folding chat block (`timeline/peer-message.ts:pushPeerMessage`), painted by `row-presentation.ts:presentedSegments` while the block is
   * open or its `hover.foldId` is hovered. `from`/`to` are columns of `segments` (the block's own columns: a hosting card's frame segments stay outside), `rail`
   * whether the row's rail cell is the block's too (a top-level block). Every row of the block carries the same band, so the block lights up as one.
   */
  readonly band?: {readonly color: string; readonly from: number; readonly to: number; readonly rail: boolean; readonly open: boolean};
  /** Line drawing of the Markdown layout (a block's rule, a table's row), which a look may replace; words never carry it. */
  readonly drawn?: 'open' | 'close' | 'table';
  /** Marks the header of a user turn (a human message, or the Director's assignment in an actor window): the sticky header pins the latest one above the viewport. */
  readonly turnStart?: boolean;
  /** Painted outside the speaker's content. Never repeated on the pinned question or copied. */
  readonly turnMargin?: readonly SceneSegment[];
  /** The header of an open chat block (a released report, a peer message) whose body runs on below: while that body is in view and the header is not, the header pins at the top with its `▾` (`timeline/timeline-overlay.ts:stickyIndex`). The value is the block's fold. */
  readonly foldHead?: string;
  /** A hover fade (`timeline/timeline-overlay.ts`): the plane eases `level` from 0 to 1 while `hover.foldId === id` is hovered and back, and asks `paint` for the row's segments at each level. */
  readonly glow?: {readonly id: string; readonly fadeMs?: number; readonly soft?: boolean; readonly paint: (level: number) => readonly SceneSegment[]};
  /**
   * Somebody speaks from here, and a look may light the page around it (`retro/light.ts`). `at` counts the rows since the first one. `ground` is a background of
   * this row that the light takes the place of. `member` marks a dispatch in the Director's window, `live` while they work on it.
   */
  readonly lamp?: {readonly who: string; readonly color: string; readonly at: number; readonly member?: boolean; readonly live?: boolean; readonly ground?: string};
  readonly bg?: string;
  readonly prefixSegments?: readonly SceneSegment[];
  readonly suffixSegments?: readonly SceneSegment[];
  readonly segments?: readonly SceneSegment[];
  readonly action?: SceneAction;
  readonly hits?: readonly {readonly startCol: number; readonly endCol: number; readonly action: SceneAction; readonly clickOnly?: boolean}[];
  readonly animation?: {readonly step?: Step; readonly thinking?: boolean;
    /** A folded actor card's live activity (segment key `:live`) shimmers like the card's own running row. */ readonly live?: boolean; readonly highlighted?: boolean; readonly actorBg?: string; readonly actorColor?: string; readonly active?: boolean; readonly open?: boolean; readonly frames?: readonly string[] | undefined; readonly clockStart?: number | undefined};
  readonly controls?: readonly {readonly startCol: number; readonly endCol: number; readonly action: SceneAction; readonly disabled?: boolean}[];
}

/** Semantic rail tone at the root timeline level (depth 0). Inside any nested inline timeline or framed card, the root rail always stays the host timeline's surface colour. */
export type RailTone = 'surface' | 'user' | 'system' | 'error' | 'warning' | 'muted';

/** Single rail-colour rule: root semantic tones apply only at depth 0; every actor/Director row and every nested row keeps the hosting timeline's surface owner colour. */
export function resolveRailColor(surfaceColor: string, tone: RailTone = 'surface', nested = false): string {
  if (nested) return surfaceColor;
  switch (tone) {
    case 'user': return palette.user;
    case 'system': return palette.system;
    case 'error': return palette.error;
    case 'warning': return palette.warning;
    case 'muted': return palette.muted;
    default: return surfaceColor;
  }
}

/** The gutter of a nested timeline: Classic draws the owner's rail, Retro Modern only steps in. */
/** A thought that has ended is no tool call: Retro Modern keeps its own sign for it. */
const thoughtMark = familyPart('▮', '∴');
const nestRail = familyPart('│ ', '  ');
/** Resolve the surface owner colour of a timeline (Director window, actor window, or inline actor/Anamnesis card). */
export function timelineOwnerColor(ownerId: string, roles: ActorStyles = cast): string {
  if (ownerId === 'anamnesis') return palette.anamnesis;
  return windowAccent(ownerId, ownerColor(ownerId, roles));
}

function whoName(who: string, roles: ActorStyles = cast): string {
  if (who === 'user') return userLabel();
  if (who === 'system') return '';
  if (isDirector(who)) return 'Logox';
  if (who === 'anamnesis') return 'Anamnesis';
  return roles[who]?.name ?? who;
}
/** The speaker glyph drawn on the rail of a turn header. */
function whoGlyph(who: string, roles: ActorStyles = cast): string {
  if (who === 'user') return '❯';
  if (isDirector(who)) return '◈';
  return roles[who]?.symbol ?? '◇';
}

/** Removes trailing newlines and whitespace-only lines; the indentation of the last real line is kept. */
export function trimTrailingBlankLines(text: string): string {
  return text.replace(/(?:\r?\n[ \t]*)+$/, '').replace(/^[ \t\r\n]+$/, '');
}

/** Reasoning keeps its paragraphs on separate lines but never shows empty rows, at the edges or between paragraphs. */
export function compactParagraphs(text: string): string {
  return text.split(/\r?\n/).filter(line => line.trim()).join('\n');
}

function statusColor(status: string, actorColor = palette.accent): string {
  if (/Awaiting|Waiting/.test(status)) return actorColor;
  if (/Pending review/.test(status)) return palette.warning;
  return palette.muted;
}

export interface FrameWrap {
  readonly leftSegments: readonly SceneSegment[];
  readonly rightSegments: readonly SceneSegment[];
  readonly leftCols: number;
  readonly rightCols: number;
  readonly innerWidth: number;
  readonly bg?: string;
  /** Color of the surface owner (the actor whose card hosts these rows, Logox on the timeline); row hover highlights and tints use it. */
  readonly surfaceColor?: string;
  /** Number of tinted (open) cards / inline timelines the frame sits in; the next open card tints at `depth + 1` so it differs from its parent. */
  readonly depth?: number;
  /** True once inside a nested inline timeline (an actor or Anamnesis card). */
  readonly nested?: boolean;
}

/** The speaker header activity: the current stage or a temporary wait state, as quiet text after a separator. */
export interface TurnActivity {
  /** The stage text (or a temporary state such as `Awaiting approval`); quiet muted text once the round is done. */
  readonly label?: string;
}

export interface RowBuilder {
  rows: SceneRow[];
  width: number;
  baseGutterCols: number;
  contentWidth: number;
  surfaceColor: string;
  hoveredFoldId: string | null;
  /** Open a nested inline timeline (an actor or Anamnesis card) at `depth + 1`: produces the level's fixed 2-col non-copyable gutter once in the owner's colour. */
  inlineTimeline(ownerId: string, parent?: FrameWrap, bg?: string): FrameWrap;
  pushBlank(railColor?: string, frame?: FrameWrap, action?: SceneAction): void;
  pushTurnHeader(id: string, who: string, origin?: string, clock?: string, activity?: TurnActivity, userTurn?: boolean): void;
  pushProse(id: string, text: string, railColor: string, tone?: 'body' | 'direction' | 'header', frame?: FrameWrap, action?: SceneAction, color?: string): void;
  /** `accent` colours inline code and other emphasis; it follows the OWNER of the text (default: the rail colour). */
  pushMarkdown(id: string, text: string, railColor: string, frame?: FrameWrap, accent?: string, bodyColor?: string): void;
  pushFramedLine(
    id: string,
    railColor: string,
    innerSegments: readonly SceneSegment[],
    frame: FrameWrap,
    action?: SceneAction,
    lineBg?: string,
  ): void;
  pushCardCap(
    id: string,
    edge: 'top' | 'bottom',
    cardBg: string | undefined,
    railColor: string,
    parentFrame?: FrameWrap,
    action?: SceneAction,
  ): void;
  /**
   * Corner rows drawn before the result corner of the next card: a tool row's approval decision (`⎿ Auto-approved`) happened before its result (`⎿ Error`), so it hangs first.
   * The next `pushOrdinaryCard` draws it right under its header when folded, ahead of its own `afterHeader`; open, under its body (corners always close what they hang
   * from, never split a header from its body); `takeLeadCorner` returns what no card claimed.
   */
  leadCorner(draw: ((frame: FrameWrap) => void) | undefined): void;
  takeLeadCorner(): ((frame: FrameWrap) => void) | undefined;
  pushCardHeader(id: string, label: readonly SceneSegment[], title: string, status: string, frame: FrameWrap, railColor: string, action: SceneAction, statusTint?: string, textTint?: string, textBold?: boolean, titleTail?: readonly SceneSegment[], foldMark?: SceneSegment, stop?: HeaderStop): void;
  pushOrdinaryCard(opts: {
    id: string;
    kind: string;
    title: string;
    titleSegments?: readonly SceneSegment[] | undefined;
    summary?: string | undefined;
    /** Shown after the title behind a muted ` · ` (tool cards: `lines 1–200 of 312`, `Exit 1`); only when it adds information the title lacks. */
    summarySegments?: readonly SceneSegment[] | undefined;
    /** Replaces `summarySegments` in the header when `open` is true (e.g. only the fault word `Error`/`Denied`/`Timed out` so the full reason is not repeated in header and body). */
    expandedSummarySegments?: readonly SceneSegment[] | undefined;
    /** A running tool that can be cancelled on its own: draws `■ Stop` (or `Stopping…`) at the far right; the control carries `action`. */
    stop?: {readonly disabled: boolean; readonly focused: boolean; readonly hovered: boolean; readonly action: SceneAction};
    /** A static one-row card (an image): no fold action, no hover. */
    fixed?: boolean;
    /** Color of the leading `▮` when it should not follow the step state. */
    mark?: string | undefined;
    markColor?: string;
    /** A row that stands for several calls wears the mark of one, although it is expandable. */
    group?: boolean;
    faultLabel?: string;
    bodyLines: readonly string[];
    status?: string;
    open: boolean;
    railColor: string;
    parentFrame?: FrameWrap;
    ownerId?: string;
    toneColor?: string;
    step?: Step;
    tokens?: number;
    renderBody?(frame: FrameWrap): void;
    /** Group titles have no tool icon. An open heading wraps; every line toggles the same fold. */
    wrapTitle?: boolean;
    expandable?: boolean;
    /** Rows drawn under a collapsed header (for example the running tools of a group). Their hover and clicks belong to this card. */
    renderAfterHeader?(frame: FrameWrap): void;
    /** Rows that hang directly under the header whether the card is folded or open (the `⎿` result corner of a failed call); they keep their own hover and clicks. */
    afterHeader?(frame: FrameWrap): void;
  }): void;
}

export function insetFrame(parent: FrameWrap, bg: string | undefined, left = 2, right = left): FrameWrap {
  left = Math.min(left, Math.max(0, parent.innerWidth - 1));
  right = Math.min(right, Math.max(0, parent.innerWidth - left - 1));
  return {
    leftSegments: [...parent.leftSegments, {text: ' '.repeat(left), ...(bg ? {bg} : {})}],
    rightSegments: [{text: ' '.repeat(right), ...(bg ? {bg} : {})}, ...parent.rightSegments],
    leftCols: parent.leftCols + left,
    rightCols: parent.rightCols + right,
    innerWidth: Math.max(1, parent.innerWidth - left - right),
    ...(bg ? {bg} : {}),
    ...(parent.surfaceColor ? {surfaceColor: parent.surfaceColor} : {}),
    ...(parent.depth ? {depth: parent.depth} : {}),
    ...(parent.nested ? {nested: true} : {}),
  };
}

interface FramedCellSpec {
  readonly id: string;
  readonly lineIndex: number;
  readonly leftCount: number;
  readonly innerCount: number;
  readonly baseOffset: number;
  readonly segments: readonly SceneSegment[];
}

const framedCellsCache = new WeakMap<FramedCellSpec, readonly ContentCell[]>();

function computeFramedSelectionCells(spec: FramedCellSpec): readonly ContentCell[] {
  const cached = framedCellsCache.get(spec);
  if (cached) return cached;
  const {id, leftCount, innerCount, segments} = spec;
  const selectionCells: ContentCell[] = [];
  let column = 0;
  let offset = spec.baseOffset;
  // Gutter segments (0..leftCount-1) advance the display column but produce no selectable cells;
  // trailing padding and right frame margins (leftCount + innerCount..) are also excluded.
  for (let partIndex = 0; partIndex < leftCount; partIndex++) {
    column += stringWidth(segments[partIndex]!.text);
  }
  const contentEnd = leftCount + innerCount;
  for (let partIndex = leftCount; partIndex < contentEnd; partIndex++) {
    const segment = segments[partIndex]!;
    let fieldOffset = segment.selectionOffset ?? offset;
    const key = segment.selectionKey ?? id;
    const text = segment.text;
    if (isPrintableAscii(text)) {
      for (let i = 0; i < text.length; i++) {
        selectionCells.push({column: column++, width: 1, key, offset: fieldOffset++});
      }
    } else {
      for (const {segment: glyph} of segmenter.segment(text)) {
        const w = Math.max(1, stringWidth(glyph));
        selectionCells.push({column, width: w, key, offset: fieldOffset});
        column += w; fieldOffset += glyph.length;
      }
    }
    offset += text.length;
  }
  framedCellsCache.set(spec, selectionCells);
  return selectionCells;
}

class FramedSceneRow {
  readonly messageId: string;
  readonly line: number;
  readonly text: string;
  readonly displayText: string;
  readonly railColor: string;
  readonly gutterCols: number;
  readonly softWrap: boolean;
  readonly noSelect = true;
  readonly tone = 'body' as const;
  readonly segments: readonly SceneSegment[];
  readonly bg?: string;
  readonly action?: SceneAction;
  readonly #spec: FramedCellSpec;
  constructor(
    messageId: string, line: number, text: string, displayText: string, railColor: string,
    gutterCols: number, softWrap: boolean, segments: readonly SceneSegment[],
    spec: FramedCellSpec, bg?: string, action?: SceneAction,
  ) {
    this.messageId = messageId;
    this.line = line;
    this.text = text;
    this.displayText = displayText;
    this.railColor = railColor;
    this.gutterCols = gutterCols;
    this.softWrap = softWrap;
    this.segments = segments;
    if (bg) this.bg = bg;
    if (action) this.action = action;
    this.#spec = spec;
  }
  get selectionCells(): readonly ContentCell[] {
    return computeFramedSelectionCells(this.#spec);
  }
  withPatch(patch: Partial<SceneRow>): SceneRow {
    const copy = new FramedSceneRow(
      this.messageId, this.line, this.text, this.displayText, this.railColor,
      this.gutterCols, this.softWrap, this.segments, this.#spec, this.bg, this.action,
    );
    return Object.assign(copy, this, patch) as unknown as SceneRow;
  }
}

class MarkdownSceneRow {
  readonly messageId: string;
  readonly line: number;
  readonly text: string;
  readonly displayText: string;
  readonly railColor: string;
  readonly gutterCols: number;
  readonly softWrap: boolean;
  readonly noSelect: boolean;
  readonly tone = 'body' as const;
  readonly sourceText: string;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly segments: readonly SceneSegment[];
  readonly sourceBlock?: {readonly start: number; readonly end: number};
  readonly bg?: string;
  readonly prefixSegments?: readonly SceneSegment[];
  readonly suffixSegments?: readonly SceneSegment[];
  readonly drawn?: 'open' | 'close' | 'table';
  readonly #mdLine: MarkdownLine;
  constructor(
    messageId: string, line: number, text: string, displayText: string, railColor: string,
    gutterCols: number, softWrap: boolean, noSelect: boolean, sourceText: string,
    sourceStart: number, sourceEnd: number, segments: readonly SceneSegment[],
    mdLine: MarkdownLine, sourceBlock?: {readonly start: number; readonly end: number}, bg?: string,
    prefixSegments?: readonly SceneSegment[], suffixSegments?: readonly SceneSegment[],
  ) {
    this.messageId = messageId;
    this.line = line;
    this.text = text;
    this.displayText = displayText;
    this.railColor = railColor;
    this.gutterCols = gutterCols;
    this.softWrap = softWrap;
    this.noSelect = noSelect;
    this.sourceText = sourceText;
    this.sourceStart = sourceStart;
    this.sourceEnd = sourceEnd;
    this.segments = segments;
    if (sourceBlock) this.sourceBlock = sourceBlock;
    if (bg) this.bg = bg;
    if (prefixSegments) this.prefixSegments = prefixSegments;
    if (suffixSegments) this.suffixSegments = suffixSegments;
    const drawn = mdLine.fence ?? (mdLine.hoverKey === undefined ? undefined : 'table');
    if (drawn) this.drawn = drawn;
    this.#mdLine = mdLine;
  }
  get sourceCells(): readonly SourceCell[] {
    return this.#mdLine.cells;
  }
  withPatch(patch: Partial<SceneRow>): SceneRow {
    const copy = new MarkdownSceneRow(
      this.messageId, this.line, this.text, this.displayText, this.railColor,
      this.gutterCols, this.softWrap, this.noSelect, this.sourceText,
      this.sourceStart, this.sourceEnd, this.segments, this.#mdLine,
      this.sourceBlock, this.bg, this.prefixSegments, this.suffixSegments,
    );
    return Object.assign(copy, this, patch) as unknown as SceneRow;
  }
}

/** `surfaceColor` is the owner of the surface being drawn (Logox on the timeline, the actor in its own window); rail ownership and hover highlights use it. */
export function createBuilder(width: number, hoveredFoldId: string | null, roles: ActorStyles = cast, surfaceColor: string = palette.accent): RowBuilder {
  const rows: SceneRow[] = [];
  const baseGutterCols = width >= 6 ? 2 : 0;
  const contentWidth = Math.max(1, width - baseGutterCols);
  const topFrame = (): FrameWrap => ({leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: contentWidth, surfaceColor});
  // One rail-colour rule: any row inside a nested inline timeline or framed card keeps the hosting timeline's surface colour on the outer rail.
  const effectiveRail = (railColor: string, frame?: FrameWrap): string => {
    if (frame && (frame.nested || frame.leftCols > 0 || (frame.depth ?? 0) > 0)) return surfaceColor;
    return railColor || surfaceColor;
  };
  const inlineTimeline: RowBuilder['inlineTimeline'] = (ownerId, parent, bg) => {
    const base = parent ?? topFrame();
    const ownerClr = timelineOwnerColor(ownerId, roles);
    const frameBg = bg ?? base.bg;
    const left = Math.min(2, Math.max(0, base.innerWidth - 1));
    const gutterText = left > 0 ? nestRail().slice(0, Math.min(2, left)) : '';
    return {
      leftSegments: gutterText ? [...base.leftSegments, {text: gutterText, color: quietRail(ownerClr), ...(frameBg ? {bg: frameBg} : {})}] : base.leftSegments,
      rightSegments: base.rightSegments,
      leftCols: base.leftCols + left,
      rightCols: base.rightCols,
      innerWidth: Math.max(1, base.innerWidth - left),
      ...(frameBg ? {bg: frameBg} : {}),
      surfaceColor: ownerClr,
      depth: base.depth ?? 1,
      nested: true,
    };
  };

  const pushBlank = (railColor = '', frame?: FrameWrap, action?: SceneAction) => {
    const f = frame ?? topFrame();
    const rail = railColor || frame ? effectiveRail(railColor, frame) : '';
    rows.push({
      messageId: 'spacer-' + rows.length, line: 0, text: '', railColor: rail,
      gutterCols: rail ? baseGutterCols + f.leftCols : 0,
      softWrap: false, noSelect: true, tone: 'spacer',
      ...(f.bg ? {bg: f.bg} : {}),
      ...(f.bg || f.leftCols || f.rightCols ? {segments: [
        ...f.leftSegments, {text: ' '.repeat(f.innerWidth), ...(f.bg ? {bg: f.bg} : {})}, ...f.rightSegments,
      ]} : {}),
      ...(action ? {action} : {}),
    });
  };

  const pushFramedLine: RowBuilder['pushFramedLine'] = (id, railColor, innerSegments, frame, action, lineBg) => {
    const rail = effectiveRail(railColor, frame);
    const bg = lineBg ?? frame.bg;
    const wrapped = wrapSegments(innerSegments, frame.innerWidth);
    const leftSegs = frame.leftSegments;
    const rightSegs = frame.rightSegments;
    const leftCount = leftSegs.length;
    const rightCount = rightSegs.length;
    let leftText = '';
    for (let i = 0; i < leftCount; i++) leftText += leftSegs[i]!.text;
    let rightText = '';
    for (let i = 0; i < rightCount; i++) rightText += rightSegs[i]!.text;
    const gutterCols = baseGutterCols + frame.leftCols;
    let offset = 0;
    for (let index = 0; index < wrapped.length; index++) {
      const inner = wrapped[index]!;
      const innerCount = inner.length;
      let used = 0;
      let text = '';
      const baseOffset = offset;
      for (let i = 0; i < innerCount; i++) {
        const t = inner[i]!.text;
        used += stringWidth(t);
        text += t;
        offset += t.length;
      }
      const padLen = Math.max(0, frame.innerWidth - used);
      const padStr = padLen > 0 ? ' '.repeat(padLen) : '';
      const segments: SceneSegment[] = new Array(leftCount + innerCount + 1 + rightCount);
      let k = 0;
      for (let i = 0; i < leftCount; i++) segments[k++] = leftSegs[i]!;
      for (let i = 0; i < innerCount; i++) {
        const s = inner[i]!;
        segments[k++] = bg && !s.bg ? {...s, bg} : s;
      }
      segments[k++] = bg ? {text: padStr, bg} : {text: padStr};
      for (let i = 0; i < rightCount; i++) segments[k++] = rightSegs[i]!;
      const displayText = leftText + text + padStr + rightText;
      const spec: FramedCellSpec = {id, lineIndex: index, leftCount, innerCount, baseOffset, segments};
      rows.push(new FramedSceneRow(
        id, index, text, displayText, rail, gutterCols, index < wrapped.length - 1, segments, spec, bg, action,
      ) as unknown as SceneRow);
    }
  };

  const pushTurnHeader: RowBuilder['pushTurnHeader'] = (id, who, origin = '', clock = '', activity, userTurn = false) => {
    const isHuman = who === 'user';
    const isSystem = who === 'system';
    // A round's rail belongs to the hosting timeline surface; an incoming turn (the person's words, the Director's assignment in an actor window) is its speaker's block, rail included.
    const railColor = isHuman ? palette.user : isSystem ? palette.system : userTurn ? timelineOwnerColor(who, roles) : resolveRailColor(surfaceColor, 'surface', false);
    const nameColor = isHuman ? palette.user : isSystem ? palette.system : timelineOwnerColor(who, roles);
    const pieces: SceneSegment[] = [{text: whoName(who, roles), color: nameColor, bold: true, selectionKey: id + ':name', selectionOffset: 0}];
    if (origin) pieces.push({text: ' · ' + origin, color: palette.muted, selectionKey: id + ':origin'});
    if (activity?.label) {
      // `Name · <stage>`: quiet text, no spinner and no clock (folded actor cards and running rows animate). The stage is clipped to the room left on the header row.
      const used = pieces.reduce((sum, p) => sum + stringWidth(p.text), 0);
      const room = contentWidth - used - SEPARATOR.length;
      const label = room >= 4 ? clipLine(activity.label, room) : '';
      if (label) {
        pieces.push({text: SEPARATOR, color: faintColor(), separator: true, selectionKey: id + ':activity_sep', selectionOffset: 0});
        pieces.push({text: label, color: palette.muted, selectionKey: id + ':activity', selectionOffset: 0});
      }
    }
    const used = pieces.reduce((sum, s) => sum + stringWidth(s.text), 0);
    let turnMargin: SceneSegment[] | undefined;
    const spare = contentWidth - used;
    // Keep the person's local time outside the selectable speaker text.
    if (isHuman && userTurn && clock) {
      const gap = spare - stringWidth(clock);
      if (gap >= 2) turnMargin = [{text: ' '.repeat(gap) + clock, color: palette.muted}];
    } else if (clock && stringWidth(clock) + 2 <= spare) {
      pieces.push({text: ' '.repeat(spare - stringWidth(clock)) + clock, color: palette.muted});
    }
    const first = rows.length;
    const frame = topFrame();
    pushFramedLine(id, railColor, pieces, turnMargin ? {...frame, innerWidth: used} : frame);
    rows[first] = patchRow(rows[first]!, {railGlyph: whoGlyph(who, roles), ...(userTurn ? {turnStart: true} : {}), ...(turnMargin ? {turnMargin} : {})});
  };

  const pushProse: RowBuilder['pushProse'] = (id, text, railColor, tone = 'body', frame, action, color) => {
    const f = frame ?? topFrame();
    const rail = effectiveRail(railColor, frame);
    let line = 0;
    let sourceStart = 0;
    // HT moves the terminal cursor without painting skipped cells. Expand before measuring, wrapping and selecting.
    const plain = safeText(text).replaceAll('\t', '    ');
    const body = text.trim() ? trimTrailingBlankLines(plain) : plain; // an explicit empty line stays one
    const leftText = f.leftCols ? f.leftSegments.map(s => s.text).join('') : '';
    const rightText = f.rightCols ? f.rightSegments.map(s => s.text).join('') : '';
    const needSuffix = Boolean(f.bg || f.rightCols);
    const gutterCols = baseGutterCols + f.leftCols;
    for (const paragraph of body.split('\n')) {
      const wrapped = !paragraph.includes('\x1b') && stringWidth(paragraph) <= f.innerWidth
        ? [paragraph]
        : wrapWords(paragraph, f.innerWidth);
      for (let index = 0; index < wrapped.length; index++) {
        const value = wrapped[index]!;
        const padTail = needSuffix ? Math.max(0, f.innerWidth - stringWidth(value)) : 0;
        const padStr = padTail > 0 ? ' '.repeat(padTail) : '';
        rows.push({
          messageId: id, line: line++, text: value, displayText: leftText + value + (needSuffix ? padStr + rightText : ''), railColor: rail, gutterCols,
          softWrap: index < wrapped.length - 1, noSelect: false, tone,
          sourceStart, sourceEnd: sourceStart + value.length,
          ...(color ? {color} : {}),
          ...(f.bg ? {bg: f.bg} : {}),
          ...(f.leftCols ? {prefixSegments: f.leftSegments} : {}),
          ...(needSuffix ? {suffixSegments: [
            {text: padStr, ...(f.bg ? {bg: f.bg} : {})}, ...f.rightSegments,
          ]} : {}),
          ...(action ? {action} : {}),
        });
        sourceStart += value.length;
      }
      sourceStart++;
    }
  };

  const pushMarkdown: RowBuilder['pushMarkdown'] = (id, text, railColor, frame, accent = railColor, bodyColor = palette.fg) => {
    const f = frame ?? topFrame();
    const rail = effectiveRail(railColor, frame);
    text = trimTrailingBlankLines(text.replace(/^(?:[ \t]*\r?\n)+/, '')); // leading and trailing blank lines are never content
    if (!text.trim()) return;
    const leftText = f.leftCols ? f.leftSegments.map(s => s.text).join('') : '';
    const rightText = f.rightCols ? f.rightSegments.map(s => s.text).join('') : '';
    const needPad = Boolean(f.bg || f.rightCols);
    const gutterCols = baseGutterCols + f.leftCols;
    const prefixSegments = f.leftCols ? f.leftSegments : undefined;
    const lines = layoutMarkdown(text, f.innerWidth, true);
    for (let line = 0; line < lines.length; line++) {
      const value = lines[line]!;
      const padStr = needPad ? ' '.repeat(Math.max(0, f.innerWidth - stringWidth(value.text))) : '';
      const suffixSegments = needPad ? [f.bg ? {text: padStr, bg: f.bg} : {text: padStr}, ...f.rightSegments] : undefined;
      // The copy icon stays fixed. Only its hint borrows border cells; the source and selection never change.
      const copyKey = value.copy?.key ?? value.hoverKey, copyId = copyKey !== undefined ? copyTargetId(id, copyKey) : undefined, copyHovered = copyId !== undefined && hoveredFoldId === copyId;
      const pieces = value.copy && copyHovered ? borderWithCopy(value) : value.pieces;
      const segments: SceneSegment[] = new Array(f.leftSegments.length + pieces.length + (needPad ? 1 + f.rightSegments.length : 0));
      let k = 0;
      for (let i = 0; i < f.leftSegments.length; i++) segments[k++] = f.leftSegments[i]!;
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]!;
        const color = piece.muted ? palette.muted : piece.code ? accent : bodyColor;
        if (piece.button) {segments[k++] = {text: piece.text, color: copyHovered ? accent : palette.fg, ...(copyHovered ? {bold: true} : {})}; continue;}
        segments[k++] = piece.bold
          ? (piece.italic ? {text: piece.text, bold: true, italic: true, color} : {text: piece.text, bold: true, color})
          : (piece.italic ? {text: piece.text, italic: true, color} : {text: piece.text, color});
      }
      if (needPad) {
        segments[k++] = {text: padStr};
        for (let i = 0; i < f.rightSegments.length; i++) segments[k++] = f.rightSegments[i]!;
      }
      const row = new MarkdownSceneRow(
        id, line, value.text, leftText + value.text + (needPad ? padStr + rightText : ''), rail, gutterCols,
        value.softWrap, Boolean(value.noSelect), text, value.start, value.end, segments, value,
        value.sourceBlock, f.bg, prefixSegments, suffixSegments,
      ) as unknown as SceneRow;
      if (value.hoverKey !== undefined && copyId) {
        const hover = {foldId: copyId, startCol: gutterCols, endCol: gutterCols + stringWidth(value.text)};
        if (value.copy) {
          const startCol = gutterCols + value.copy.startCol, endCol = gutterCols + value.copy.endCol;
          rows.push(patchRow(row, {hover, hits: [{startCol, endCol, action: {kind: 'copy_text', value: value.copy.text, label: value.copy.label}}], ownHover: true}));
        } else rows.push(patchRow(row, {hover, ownHover: true}));
      } else if (value.copy && copyId) {
        const startCol = gutterCols + value.copy.startCol, endCol = gutterCols + value.copy.endCol;
        const action: SceneAction = {kind: 'copy_text', value: value.copy.text, label: value.copy.label};
        rows.push(patchRow(row, {hover: {foldId: copyId, startCol, endCol}, hits: [{startCol, endCol, action}], ownHover: true}));
      } else rows.push(row);
    }
  };

  const pushCardCap: RowBuilder['pushCardCap'] = (id, edge, cardBg, railColor, parentFrame, action) => {
    const pf = parentFrame ?? topFrame();
    // Top ▄ (U+2584, upper half transparent + lower half card color) mirrors bottom ▀ (U+2580, upper half card color + lower half transparent): 0.5 row of padding each side, so the card is exactly 2 rows tall
    const glyph = edge === 'top' ? '▄' : '▀';
    const segment: SceneSegment = !cardBg ? {text: ' '.repeat(pf.innerWidth)} : {text: glyph.repeat(pf.innerWidth), color: cardBg};
    pushFramedLine(id, railColor, [segment], pf, action);
  };

  const pushCardHeader: RowBuilder['pushCardHeader'] = (id, label, title, status, frame, railColor, action, statusTint = palette.muted, textTint = palette.fg, textBold = false, titleTail = [], mark, stop) => {
    label = label.map((segment, index) => ({...segment, selectionKey: segment.selectionKey ?? (id + ':label:' + index), selectionOffset: 0}));
    const titleSegment = {text: title, color: textTint, bold: textBold, selectionKey: id + ':title', selectionOffset: 0};
    const stopLabelText = stop ? stop.state.disabled ? STOPPING_LABEL : STOP_LABEL : '';
    const stopSep = stop && status ? SEPARATOR : '';
    const statusW = stringWidth(status) + stringWidth(stopSep) + stringWidth(stopLabelText);
    // The status ends in the `■ Stop` control; `dockWidth` is the row width the status is right-aligned in (the whole frame, or just itself when it has a row of its own),
    // and the control's hit region comes from that same number.
    const statusSegments = (dockWidth: number): {segments: SceneSegment[]; regionOf(rowIndex: number): void} => {
      const body: SceneSegment[] = [{text: status, color: statusTint, selectionKey: id + ':status', selectionOffset: 0}];
      if (!stop) return {segments: body, regionOf: () => undefined};
      const control = stopControl(stop.state, stop.windowColor, id + ':stop', {gutterCols: baseGutterCols + frame.leftCols, innerWidth: dockWidth});
      if (stopSep) body.push({text: stopSep, color: statusTint, selectionKey: id + ':status_sep', selectionOffset: 0});
      body.push(control.segment);
      return {segments: body, regionOf: rowIndex => {
        rows[rowIndex] = patchRow(rows[rowIndex]!, {controls: [{...control.region, action: stop.action, disabled: stop.state.disabled}]});
      }};
    };
    const labelW = label.reduce((sum, s) => sum + stringWidth(s.text), 0);
    const markW = mark ? stringWidth(mark.text) : 0;
    const titleW = stringWidth(title) + titleTail.reduce((sum, piece) => sum + stringWidth(piece.text), 0);
    const separator = title ? ' · ' : '';
    const used = labelW + stringWidth(separator) + titleW + markW;
    // The header answers from its label to the end of its fold mark (`contentSpan`); the right-docked status and `■ Stop` are not part of it.
    const spanTo = (at: number, cols: number) => {rows[at] = patchRow(rows[at]!, {hover: {foldId: id, ...contentSpan(rows[at]!, cols)}});};
    if (used + statusW + (status ? 1 : 0) <= frame.innerWidth) {
      const tail = statusSegments(frame.innerWidth), at = rows.length;
      pushFramedLine(id, railColor, [
        ...label,
        {text: separator, color: palette.muted, selectionKey: id + ':task_sep', selectionOffset: 0},
        titleSegment,
        ...titleTail,
        ...(mark ? [title ? mark : {...mark, selectionKey: id + ':header_fold', selectionOffset: 0}] : []),
        {text: ' '.repeat(Math.max(0, frame.innerWidth - used - statusW))},
        ...tail.segments,
      ], frame, action);
      tail.regionOf(at);
      spanTo(at, used);
      return;
    }
    // Keep identity and status visible; the complete task gets its own wrapped rows.
    const header = [...label];
    // Narrow: the mark follows the label on the header row; the wrapped title rows stay pure text (copied as written).
    const markOnHeader = mark ? [{...mark, selectionKey: id + ':header_fold', selectionOffset: 0}] : [];
    if (labelW + markW * markOnHeader.length + statusW + 1 <= frame.innerWidth) {
      const tail = statusSegments(frame.innerWidth), at = rows.length;
      header.push(...markOnHeader, {text: ' '.repeat(frame.innerWidth - labelW - markW * markOnHeader.length - statusW)}, ...tail.segments);
      pushFramedLine(id, railColor, header, frame, action);
      tail.regionOf(at);
      spanTo(at, labelW + markW * markOnHeader.length);
    } else {
      pushFramedLine(id, railColor, [...header, ...markOnHeader], frame, action);
      spanTo(rows.length - 1, labelW + markW * markOnHeader.length);
      if (status || stop) {
        const tail = statusSegments(statusW), at = rows.length;
        pushFramedLine(cardRowId(id, 'status'), railColor, tail.segments, frame, action);
        tail.regionOf(at);
      }
    }
    if (title) pushFramedLine(cardRowId(id, 'task'), railColor, [titleSegment, ...titleTail], frame, action);
  };

  let lead: ((frame: FrameWrap) => void) | undefined;
  const leadCorner: RowBuilder['leadCorner'] = draw => {lead = draw;};
  const takeLeadCorner: RowBuilder['takeLeadCorner'] = () => {const taken = lead; lead = undefined; return taken;};
  const pushOrdinaryCard: RowBuilder['pushOrdinaryCard'] = opts => {
    const pf = opts.parentFrame ?? topFrame();
    const firstRow = rows.length;
    let subFrom = -1, subTo = -1, ownFrom = -1, ownTo = -1, leadFrom = -1, leadTo = -1, deferred: ((frame: FrameWrap) => void) | undefined;
    let headerCols = -1, headerEnd = firstRow + 1;
    const bright = opts.open || hoveredFoldId === opts.id;
    const simple = opts.kind === 'Thinking' || opts.kind === 'Tool' || opts.kind === 'Task';
    // Background color only ever means "expanded": the surface owner's color stepped by nesting depth (a child never matches its parent). Folded rows never carry one.
    const depth = (pf.depth ?? 0) + 1;
    const tinted = opts.open && simple;
    const cardBg = tinted ? expandedTint(pf.surfaceColor ?? palette.accent, depth) : pf.bg;
    // Simple cards start right after the rail (header flush, body indented under the title, full width); other cards keep their inset frame.
    const frame = simple ? (cardBg && cardBg !== pf.bg ? {...pf, bg: cardBg, ...(tinted ? {depth} : {})} : pf) : insetFrame(pf, cardBg);
    const bodyFrame = insetFrame(tinted ? frame : pf, cardBg, 2, 2);
    const action: SceneAction = {kind: 'toggle_fold', foldId: opts.id, expanded: opts.open};
    // Hover highlights belong to the surface that hosts the row (the card owner), never to the card's sender or tool owner.
    const highlightColor = pf.surfaceColor ?? palette.accent;
    const labelColor = opts.toneColor ?? (bright ? highlightColor : palette.muted);
    const titleColor = opts.toneColor ?? (simple ? hoveredFoldId === opts.id ? highlightColor : opts.open ? palette.fg : palette.muted : bright ? highlightColor : palette.fg);
    if (simple) {
      const thinking = opts.kind === 'Thinking';
      const terminal = opts.step && ['completed', 'failed', 'cancelled'].includes(opts.step.state);
      const title = thinking ? terminal ? 'Thought for' : 'Thinking' : opts.title;
      const status = thinking
        ? (opts.step ? thinkingDuration(opts.step, Date.now()) : '')
        : opts.step
          ? (opts.step.briefCheck || (terminal && stepElapsed(opts.step, Date.now()) < 1000) ? '' : stepStatus(opts.step, Date.now()))
          : opts.status ?? '';
      const live = opts.step?.state === 'running';
      // The leading icon is a status, never the fold state: the live thinking glyph, or `▮` (red on a failure, muted on a cancel; `markColor`). The fold mark closes the row (`timeline/fold-mark.ts`).
      const icon = thinking && opts.step ? terminal ? thoughtMark() : stepIcon(opts.step, Date.now(), false) : opts.mark ?? (opts.step ? callMark(opts.step) : toolMark());
      const collateral = opts.step?.disposition === 'skipped' || opts.step?.state === 'cancelled';
      const fault = collateral ? '' : opts.step?.disposition === 'denied' ? 'Denied' : opts.step?.disposition === 'timeout' ? 'Timed out' : opts.step?.disposition === 'error' || opts.step?.state === 'failed' ? 'Error' : '';
      const isTool = !thinking;
      // A running slot keeps its seven cells so the live clock never moves the row.
      const statusText = isTool && status ? live ? status.trim().padEnd(7) : status.trim() : status;
      const statusSepText = status ? thinking && terminal ? ' ' : ' · ' : '';
      const isHovered = hoveredFoldId === opts.id;
      const italic = Boolean(opts.titleSegments?.[0]?.italic); // an italic title row carries its separator and elapsed time in italic too
      const italicProp = italic ? {italic: true} : {};
      // Hover recolors the mark, every ` · ` and the title with the surface owner's color.
      const separator = (text: string, key: string): SceneSegment => ({text, color: isHovered ? highlightColor : palette.muted, ...italicProp, separator: true, selectionKey: key, selectionOffset: 0});
      // Every ` · ` inside a title becomes its own muted segment so the separator never takes the color of its neighbours.
      const splitSeparators = (s: SceneSegment): SceneSegment[] => {
        if (!s.text.includes(SEPARATOR)) return [s];
        const parts = s.text.split(SEPARATOR);
        let consumed = 0;
        return parts.flatMap((text, index): SceneSegment[] => {
          const at = consumed;
          consumed += text.length + SEPARATOR.length;
          const offset = (position: number) => s.selectionOffset === undefined ? {} : {selectionOffset: s.selectionOffset + position};
          const sep: SceneSegment[] = index > 0 ? [{...s, text: SEPARATOR, color: isHovered ? highlightColor : palette.muted, separator: true, ...offset(at - SEPARATOR.length)}] : [];
          return text ? [...sep, {...s, text, ...offset(at)}] : sep;
        });
      };
      const titleSource: readonly SceneSegment[] = opts.titleSegments && opts.titleSegments.length > 0
        ? opts.titleSegments
        : [{text: title, color: titleColor, selectionKey: opts.id + ':title', selectionOffset: 0}];
      const titlePieces: SceneSegment[] = titleSource.flatMap(splitSeparators).map(s => {
        if (s.text === SEPARATOR) return {...s, color: isHovered ? highlightColor : palette.muted};
        const recolor = isHovered && (!s.color || s.color === palette.muted || s.color === titleColor || (opts.expandable && s.color === palette.fg));
        return recolor ? {...s, ...hoverStyle(true, highlightColor)} : s;
      });
      const tokenText = (opts.tokens ?? 0) > 0 ? opts.tokens + ' Tokens' : '';
      const waitingText = opts.step?.state === 'waiting' ? opts.step.waiting ?? 'Waiting' : '';
      // Quiet text is `palette.muted` or its faint mix (`faintColor()`: summary words such as `added 51`, the elapsed time); both take the hover color. Semantic colors (error red) stay.
      const quiet = (color: string | undefined) => !color || color === palette.muted || color === faintColor();
      const hoverMuted = (color: string) => isHovered && quiet(color) ? highlightColor : color;
      // One reason per card: folded shows the short reason; expanded replaces it with the fault word only (`expandedSummarySegments`) so the full reason appears once in the body.
      const faultText = opts.faultLabel ?? fault;
      const activeSummary = opts.open && opts.expandedSummarySegments !== undefined ? opts.expandedSummarySegments : opts.summarySegments;
      const hasLeadingFault = (segments: readonly SceneSegment[] | undefined, word: string) => Boolean(segments?.[0]?.text.trim().toLowerCase().startsWith(word.toLowerCase()));
      // A denial keeps its distinct word in front of the reason when folded (unless the caller already led with it); expanded carries `Denied` alone.
      const taggedSummary = fault === 'Denied' && hasLeadingFault(activeSummary, 'Denied') && activeSummary?.[0]
        ? [{...activeSummary[0], bold: true, selectionKey: opts.id + ':fault', selectionOffset: 0}, ...activeSummary.slice(1)]
        : activeSummary;
      const denial: SceneSegment[] = fault === 'Denied' && opts.faultLabel === undefined && !hasLeadingFault(activeSummary, 'Denied')
        ? [{text: 'Denied', color: palette.error, bold: true, selectionKey: opts.id + ':fault', selectionOffset: 0}] : [];
      const summarySource: readonly SceneSegment[] = taggedSummary?.length
        ? [...denial, ...(denial.length ? [{text: SEPARATOR, color: palette.muted, separator: true as const}] : []), ...taggedSummary]
        : faultText ? [{text: faultText, color: palette.error}] : [];
      // Tool summary: its own muted separator, then the caller's colored pieces (hover brightens the muted ones).
      const summaryPieces: SceneSegment[] = summarySource.length ? [separator(SEPARATOR, opts.id + ':summary_sep'),
        ...summarySource.flatMap(splitSeparators).map((s, index) => ({...s, ...(isHovered && quiet(s.color) ? {color: highlightColor} : {}),
          selectionKey: s.selectionKey ?? opts.id + ':summary:' + index, selectionOffset: s.selectionOffset ?? 0}))] : [];
      const lead: SceneSegment[] = opts.expandable && !opts.group ? [] : [{text: icon + ' ', color: opts.markColor ?? (fault ? palette.error : isHovered ? highlightColor : thinking && opts.step && !terminal ? highlightColor : !thinking && opts.step && !terminal && callMarkColor(opts.step, highlightColor) || palette.muted), selectionKey: opts.id + ':icon', selectionOffset: 0}];
      // The elapsed time always follows the content inline and faint; the far right is reserved for run state (`■ Stop`).
      let tail: SceneSegment[] = [
        ...summaryPieces,
        ...(statusSepText ? [separator(statusSepText, opts.id + ':status_sep')] : []),
        ...(statusText ? [{text: statusText, color: hoverMuted(thinking ? palette.muted : faintColor()), ...italicProp, selectionKey: opts.id + ':status', selectionOffset: 0}] : []),
        ...(thinking && tokenText ? [separator(SEPARATOR, opts.id + ':tokens_sep'), {text: tokenText, color: hoverMuted(palette.muted), selectionKey: opts.id + ':tokens', selectionOffset: 0}] : []),
        ...(thinking && waitingText ? [separator(SEPARATOR, opts.id + ':waiting_sep'), {text: waitingText, color: hoverMuted(palette.muted), selectionKey: opts.id + ':waiting', selectionOffset: 0}] : []),
      ];
      const stop = opts.stop && live ? stopControl(opts.stop, highlightColor, opts.id + ':stop', {gutterCols: baseGutterCols + frame.leftCols, innerWidth: frame.innerWidth}) : undefined;
      const cells = (parts: readonly SceneSegment[]) => parts.reduce((sum, piece) => sum + stringWidth(piece.text), 0);
      // The fold mark closes the content (its cells are always reserved) and sits before the right-docked `■ Stop`; a card that cannot fold (`fixed`) has none.
      const markPieces: SceneSegment[] = opts.fixed ? [] : [{...foldMark(opts.open, isHovered, highlightColor), selectionKey: opts.id + ':fold', selectionOffset: 0}];
      const room = frame.innerWidth - (stop ? stop.width + 1 : 0);
      // A result outranks elapsed time. Reserve enough of the title to identify the call even in a nested card.
      const titleAndResult = room - cells(lead) - cells(markPieces);
      if (isTool && terminal && summaryPieces.length && (fault || opts.step?.facts || opts.step?.script?.some(child => child.facts?.file) || /^(?:ShellJob|Write|Edit|Shell)$/i.test(opts.step?.call?.name ?? ''))
          && titleAndResult < cells(tail) + Math.min(12, cells(titlePieces))) {
        tail = clipSegments(summaryPieces, Math.max(0, titleAndResult - Math.min(6, cells(titlePieces))));
      }
      let left: SceneSegment[] = [...lead, ...titlePieces, ...tail];
      if (opts.wrapTitle && opts.open && cells(left) + cells(markPieces) > room) {
        // Keep the statistics and fold mark intact on the last line. Never repeat a clipped heading in the body.
        const lines = wrapSegments(titlePieces, Math.max(1, titleAndResult), true);
        if (lead.length) lines.forEach((line, i) => line.unshift(...(i ? [{text: ' '.repeat(cells(lead))}] : lead)));
        const last = lines.at(-1)!;
        if (cells(last) + cells(tail) <= room - cells(markPieces)) last.push(...tail);
        else if (tail.length) lines.push(tail[0]?.separator ? tail.slice(1) : tail);
        left = lines.pop()!;
        for (const line of lines) {
          pushFramedLine(opts.id, opts.railColor, line, frame, action);
          rows[rows.length - 1] = patchRow(rows.at(-1)!, {softWrap: true});
        }
        headerEnd = rows.length + 1;
      } else if (cells(left) + cells(markPieces) > room) {
        // Long titles clip with `…` inside the row; the icon, the summary, the elapsed time and the fold mark keep their place.
        const titleRoom = room - cells(lead) - cells(tail) - cells(markPieces);
        left = titleRoom >= 6 ? [...lead, ...clipSegments(titlePieces, titleRoom), ...tail] : clipSegments(left, Math.max(1, room - cells(markPieces)));
      }
      left = [...left, ...markPieces];
      headerCols = markPieces.length ? cells(left) : stringWidth(left.map(piece => piece.text).join('').trimEnd());
      const pieces: SceneSegment[] = [...left];
      const docked = stop !== undefined && cells(left) + 1 + stop.width <= frame.innerWidth;
      if (stop && docked) pieces.push({text: ' '.repeat(frame.innerWidth - cells(left) - stop.width)}, stop.segment);
      pushFramedLine(opts.id, opts.railColor, pieces, frame, opts.fixed ? undefined : action);
      if (stop && docked) rows[firstRow] = patchRow(rows[firstRow]!, {controls: [{...stop.region, action: opts.stop!.action, disabled: opts.stop!.disabled}]});
      if (opts.step) for (let index = firstRow; index < rows.length; index++) {
        const row = rows[index]!;
        const role = thinking && opts.ownerId ? ownerStyle(opts.ownerId, roles) : undefined;
        rows[index] = patchRow(row, {animation: {step: opts.step, thinking, highlighted: hoveredFoldId === opts.id, actorColor: highlightColor, frames: opts.ownerId ? customActivityFrames(opts.ownerId, role) : undefined, ...(opts.step.briefCheck ? {clockStart: opts.step.briefCheck.startedAt} : {})}});
      }
      // Open, the lead corner closes the card under its body (below); folded, it hangs under the header.
      const taken = takeLeadCorner();
      deferred = opts.open ? taken : undefined;
      const leading = opts.open ? undefined : taken;
      if (opts.afterHeader || leading) {
        ownFrom = rows.length;
        leading?.(frame);
        opts.afterHeader?.(frame);
        ownTo = rows.length;
      }
      if (!opts.open && opts.renderAfterHeader) {
        subFrom = rows.length;
        opts.renderAfterHeader(frame);
        subTo = rows.length;
      }
    } else pushCardHeader(opts.id, [{text: opts.kind, color: labelColor}],
      opts.title, opts.status ?? '', frame, opts.railColor, action,
      statusColor(opts.status ?? '', highlightColor), titleColor, false);
    if (opts.open) {
      // Interior blank lines are content (command output); the trailing ones are formatting.
      let bodyEnd = opts.bodyLines.length;
      while (bodyEnd > 0 && !opts.bodyLines[bodyEnd - 1]!.trim()) bodyEnd--;
      const inner = simple ? bodyFrame : frame;
      opts.bodyLines.slice(0, bodyEnd).forEach((text, index) => pushProse(opts.id + '-body-' + index, text, opts.railColor, opts.kind === 'Tool' ? 'direction' : 'body', inner, undefined, opts.toneColor));
      opts.renderBody?.(inner);
      if (deferred) {leadFrom = rows.length; deferred(frame); leadTo = rows.length;}
    }
    for (let index = firstRow; index < rows.length && !opts.fixed; index++) {
      const row = rows[index]!;
      if ((index >= ownFrom && index < ownTo) || (index >= leadFrom && index < leadTo)) continue;
      if (index >= subFrom && index < subTo) {
        rows[index] = patchRow(row, {hits: (row.hits ?? []).map(hit => ({...hit, action})), ...(row.hover ? {hover: {...row.hover, foldId: opts.id}} : {})});
        continue;
      }
      // A folded result opens with its header. An open card takes clicks across its tint, behind any child actions.
      const header = index < headerEnd;
      const ownHits = row.hits ?? (row.action && row.action !== action ? [{...contentSpan(row), action: row.action}] : []);
      const tint = opts.open ? tintHits(baseGutterCols + pf.leftCols, width - pf.rightCols, action) : [];
      if (opts.open && !header) {rows[index] = patchRow(row, {hits: [...ownHits, ...tint]}); continue;}
      const span = header && headerCols >= 0 ? contentSpan(row, index === headerEnd - 1 ? headerCols : undefined) : row.hover?.foldId === opts.id ? {startCol: row.hover.startCol, endCol: row.hover.endCol} : contentSpan(row);
      rows[index] = patchRow(row, {hits: [...ownHits, {...span, action}, ...tint],
        ...(row.hoverColor ? {} : {hoverColor: highlightColor}), hover: {foldId: opts.id, ...span}});
    }
  };

  return {rows, width, baseGutterCols, contentWidth, surfaceColor, hoveredFoldId, inlineTimeline, pushBlank, pushTurnHeader, pushProse, pushMarkdown, pushFramedLine, pushCardCap, leadCorner, takeLeadCorner, pushCardHeader, pushOrdinaryCard};
}

function markHover(rows: SceneRow[], start: number, foldId: string, startCol: number, endCol: number) {
  for (let index = start; index < rows.length; index++) {
    rows[index] = patchRow(rows[index]!, {hover: {foldId, startCol, endCol}});
  }
}

export function actionAt(row: SceneRow | undefined, x: number): SceneAction | undefined {
  const control = row?.controls?.find(item => x >= item.startCol && x < item.endCol);
  if (control) return control.disabled ? undefined : control.action;
  if (row?.hits) return row.hits.find(hit => x >= hit.startCol && x < hit.endCol)?.action;
  if (!row?.action) return undefined;
  const span = contentSpan(row);
  return x >= span.startCol && x < span.endCol ? row.action : undefined;
}

/** Last in hit order, after inner cards and controls. Only a non-drag release clicks; reading never lights the header. */
export function tintHits(from: number, to: number, action: SceneAction): NonNullable<SceneRow['hits']> {
  return to > from ? [{startCol: from, endCol: to, action, clickOnly: true}] : [];
}

/** The fold a timeline toggle answers for; other actions that carry a fold id (`■ Stop`) never light a card. */
const FOLD_KINDS: ReadonlySet<SceneAction['kind']> = new Set(['toggle_fold', 'actor_summary', 'actor_body']);

/**
 * The cells a timeline control answers in: from the row's first content cell to the end of its text, or `cols` cells (a header up to its fold mark, whose blank
 * cells count). Open cards also have a click-only fallback across their tint.
 * Menus and lists (approval and question options, pickers) take the whole row instead.
 */
export function contentSpan(row: Pick<SceneRow, 'gutterCols' | 'text'>, cols?: number): {startCol: number; endCol: number} {
  return {startCol: row.gutterCols, endCol: row.gutterCols + (cols ?? stringWidth(row.text.trimEnd()))};
}

export function hoveredCardAt(row: SceneRow | undefined, x: number): string | null {
  const link = row?.hits?.find(hit => hit.action.imageNumber !== undefined && x >= hit.startCol && x < hit.endCol);
  if (link) return link.action.foldId ?? null;
  if (row?.hover && x >= row.hover.startCol && x < row.hover.endCol) return row.hover.foldId;
  const hit = row?.controls?.some(item => x >= item.startCol && x < item.endCol) ? undefined : row?.hits?.find(item => x >= item.startCol && x < item.endCol);
  return hit && !hit.clickOnly && FOLD_KINDS.has(hit.action.kind) && hit.action.foldId ? hit.action.foldId : null;
}

/**
 * The live parts after `Name · <main title>` on a folded actor card: `· <label> · <running now>` plus a fixed-width clock slot. The running part is drawn like the
 * card's own running row (italic while thinking, the shimmer on its first word), so the folded header and the open card say it the same way.
 * A narrow card clips the label first (and drops it when almost nothing is left), then the running text; the main title is never clipped here.
 * `room` is the width left for the whole title and clock; the slot is only reserved when something is timed.
 */
function actorSubtitle(task: string, subtitle: {readonly label?: string | undefined; readonly activity?: string | undefined; readonly clockStart?: number | undefined} | undefined, room: number): {label?: string; activity?: string; clock: string} {
  if (!subtitle || (!subtitle.label && !subtitle.activity)) return {clock: ''};
  const clock = subtitle.activity && subtitle.clockStart !== undefined ? subtitleClock(Date.now() - subtitle.clockStart) : '';
  const sep = ' · ';
  const used = (parts: readonly (string | undefined)[]) => { const kept = parts.filter((part): part is string => Boolean(part)); return kept.reduce((sum, part) => sum + stringWidth(part), 0) + stringWidth(sep) * Math.max(0, kept.length - 1); };
  const fit = (text: string, others: readonly (string | undefined)[]): string | undefined => {
    const left = room - stringWidth(clock) - used(others) - (others.some(Boolean) ? stringWidth(sep) : 0);
    if (stringWidth(text) <= left) return text;
    return left >= LABEL_MIN_COLUMNS ? clipLine(text, left - 1).trimEnd() + '…' : undefined;
  };
  let label = subtitle.label, activity = subtitle.activity;
  if (label) label = fit(label, [task, activity]);
  if (activity) activity = fit(activity, [task, label]) ?? activity;
  return {...(label ? {label} : {}), ...(activity ? {activity} : {}), clock};
}
/** A clipped label keeps at least this many columns, otherwise it is left out. */
const LABEL_MIN_COLUMNS = 8;

export function appendActorCard(
  builder: RowBuilder,
  opts: {
    id: string;
    owner: string;
    roles?: ActorStyles;
    task: string;
    status: string;
    open: boolean;
    railColor?: string;
    /** Optional hosting frame when nesting an actor card inside another inline timeline (depth 2+). */
    parentFrame?: FrameWrap;
    active?: boolean;
    /** The card only folds and unfolds (its owner has no window to switch to). */
    foldOnly?: boolean;
    /** Folded cards clip the summary or fallback label before the running activity and clock. */
    subtitle?: {readonly label?: string | undefined; readonly activity?: string | undefined; readonly clockStart?: number | undefined; readonly thinking?: true | undefined};
    /** Continuation label drawn after the title and live subtitle. */
    tag?: string;
    stop?: {readonly disabled: boolean; readonly focused: boolean; readonly hovered: boolean};
    activityId?: string;
    /** `frame` is the nested inline timeline frame (depth + 1, with its non-copyable 2-col owner gutter produced by the component). */
    renderBody(frame: FrameWrap, actorColor: string, bodyAction: SceneAction, outer: FrameWrap): void;
    /** The last row(s) of the card, folded or open (the `⎿ Done · …` result row of a folded ended actor card). `headFrame` is the header's frame: the corner hangs from the header, outside the inline timeline's rail. */
    renderFooter?(headFrame: FrameWrap): void;
    /** Independent controls below the result, outside the parent card's hit and hover regions. */
    renderCorners?(headFrame: FrameWrap): void;
    /** An ended card's result. Folded, `renderFooter` draws the `⎿` corner under the header; open, `text` (`97 tool uses · 16m56s`) replaces the status word in the header's right side
     *  (error colour when `error`), and `corner` (a failed reason) closes the card under its body: the `⎿` corner is always where the rail ends. */
    result?: {readonly text: string; readonly error?: boolean; corner?(headFrame: FrameWrap): void};
  },
) {
  const roles: ActorStyles = opts.roles ?? cast;
  const role: ActorStyle = ownerStyle(opts.owner, roles) ?? {symbol: '◇', name: opts.owner, title: opts.owner, color: palette.accent};
  const ownerClr = timelineOwnerColor(opts.owner, roles);
  const frames = customActivityFrames(opts.owner, role);
  const shortStatus = opts.status.split(' · ')[0]!.replace('Awaiting approval', 'Approval?').replace('Awaiting answer', 'Answer?');
  const firstRow = builder.rows.length;
  const isHovered = builder.hoveredFoldId === opts.id;
  const bright = opts.open || isHovered;
  const baseFrame: FrameWrap = opts.parentFrame ?? {leftSegments: [], rightSegments: [], leftCols: 0, rightCols: 0, innerWidth: builder.contentWidth, surfaceColor: builder.surfaceColor};
  const cardDepth = (baseFrame.depth ?? 0) + 1;
  const cardBg = opts.open ? expandedTint(ownerClr, cardDepth) : baseFrame.bg;
  // The card starts right after the hosting rail: the actor symbol sits in the first content column and its nested inline timeline runs beneath it.
  const headFrame: FrameWrap = {
    ...baseFrame,
    ...(cardBg ? {bg: cardBg} : {}),
    surfaceColor: ownerClr,
    depth: cardDepth,
  };
  const inlineFrame = builder.inlineTimeline(opts.owner, headFrame, cardBg);
  // The hosting timeline owns the outer rail colour.
  const hostRail = builder.surfaceColor;
  // A card whose owner has no window of its own (Anamnesis) only folds; a double click has nowhere to go.
  const action: SceneAction = opts.foldOnly ? {kind: 'toggle_fold', foldId: opts.id} : {kind: 'actor_summary', foldId: opts.id, owner: opts.owner, ...(opts.activityId ? {value: opts.activityId} : {})};
  const resultText = opts.open ? opts.result : undefined;
  const statusBase = resultText?.text ?? shortStatus;
  const stopLabel = opts.stop ? opts.stop.disabled ? STOPPING_LABEL : STOP_LABEL : '';
  const statusText = statusBase + (stopLabel ? ' · ' + stopLabel : '');
  const tagText = opts.tag ? ' · ' + opts.tag : '';
  const live = actorSubtitle(opts.task, opts.subtitle, headFrame.innerWidth - stringWidth(role.symbol + ' ' + role.name) - stringWidth(statusText) - stringWidth(tagText) - FOLD_MARK_COLS - 4);
  builder.pushCardHeader(
    opts.id,
    [
      {text: role.symbol, color: ownerClr, bold: true, selectionKey: opts.id + ':icon'},
      {text: ' ' + role.name, color: ownerClr, bold: true, selectionKey: opts.id + ':name'},
    ],
    opts.task,
    resultText?.text ?? shortStatus,
    headFrame,
    hostRail,
    action,
    resultText?.error ? palette.error : statusColor(shortStatus, ownerClr),
    bright ? ownerClr : palette.fg,
    isHovered || Boolean(opts.active),
    [...live.label ? [{text: ' · ', color: palette.muted}, {text: live.label, color: bright ? ownerClr : palette.muted, selectionKey: opts.id + ':label', selectionOffset: 0}] : [],
      ...live.activity ? [{text: ' · ', color: palette.muted}, {text: live.activity, color: bright ? ownerClr : palette.fg, ...(opts.subtitle?.thinking ? {italic: true} : {}), selectionKey: opts.id + ':live', selectionOffset: 0}] : [],
      ...live.clock ? [{text: live.clock, color: bright ? ownerClr : palette.muted, selectionKey: opts.id + ':subtitle_time', selectionOffset: 0}] : [],
      ...tagText ? [{text: tagText, color: palette.muted, selectionKey: opts.id + ':tag', selectionOffset: 0}] : []],
    {...foldMark(opts.open, isHovered, ownerClr), selectionKey: opts.id + ':fold', selectionOffset: 0},
    opts.stop ? {state: opts.stop, windowColor: ownerClr, action: {kind: 'stop_actor', foldId: opts.activityId ?? opts.id, owner: opts.owner}} : undefined,
  );
  if (opts.open) {
    opts.renderBody(inlineFrame, ownerClr, action, headFrame);
    // Open, a failure reason closes the card under its body; folded, it hangs right under the header. The corner is indented the same either way.
    resultText?.corner?.(headFrame);
  }
  opts.renderFooter?.(headFrame);
  const queueStart = builder.rows.length;
  for (let index = firstRow; index < builder.rows.length; index++) {
    const row = builder.rows[index]!;
    const isCardOuter = row.messageId === opts.id || row.messageId === cardRowId(opts.id, 'top') || row.messageId === cardRowId(opts.id, 'bottom');
    // The card's own header (name, title, status, arrow, stop) highlights in the actor's color, not the hosting surface's.
    const isHeader = isCardOuter || row.messageId === cardRowId(opts.id, 'status') || row.messageId === cardRowId(opts.id, 'task');
    const ownHits = row.hits ?? (row.action && row.action !== action ? [{...contentSpan(row), action: row.action}] : []);
    // The open tint is a click-only fallback. Folded result corners answer with the header.
    const answers = isHeader || (!opts.open && index < queueStart);
    const span = row.hover?.foldId === opts.id ? {startCol: row.hover.startCol, endCol: row.hover.endCol} : contentSpan(row);
    builder.rows[index] = patchRow(row, {
      ...(isHeader ? {hoverColor: ownerClr, hover: {foldId: opts.id, ...span}} : {}),
      hits: [...ownHits, ...answers ? [{...span, action}] : [], ...opts.open ? tintHits(builder.baseGutterCols + baseFrame.leftCols, builder.width - baseFrame.rightCols, action) : []],
      animation: {
        ...row.animation,
        ...(isCardOuter && cardBg ? {actorBg: cardBg} : {}),
        actorColor: ownerClr,
        active: isCardOuter ? (opts.active ?? false) : (row.animation?.active ?? false),
        ...(isHeader && live.clock && opts.subtitle?.clockStart !== undefined ? {clockStart: opts.subtitle.clockStart} : {}),
        ...(isHeader && live.activity ? {live: true} : {}),
        open: opts.open,
        ...(isCardOuter && {highlighted: isHovered}),
        frames,
      },
    });
  }
  if (!opts.open) for (let index = firstRow; index < queueStart; index++) {
    // The closing failure corner is an expander of its own: it keeps its hover.
    const hover = builder.rows[index]!.hover;
    if (hover && isFaultFold(hover.foldId)) continue;
    // Every row that lights up with the folded card (the result corner `⎿ Done · …` included) lights up in the actor's colour, like its header, over its content.
    const row = builder.rows[index]!, span = row.hover?.foldId === opts.id ? row.hover : contentSpan(row);
    builder.rows[index] = patchRow(row, {hover: {foldId: opts.id, startCol: span.startCol, endCol: span.endCol}, hoverColor: ownerClr});
  }
  opts.renderCorners?.(headFrame);
}

/** Summarize the learned sections only. Recaps, removals, refusals and compaction notes stay readable. */
export function harvestLines(detail: string, width: number, tone = palette.muted): ToolLine[] {
  const lines: ToolLine[] = [];
  const memory = new Map<string, string>(), skills = new Map<string, string>();
  let section: 'project' | 'user' | 'skills' | undefined;
  for (const raw of detail.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "Remembered in this project's memory") {section = 'project'; continue;}
    if (line === 'Remembered in your memory (all projects)') {section = 'user'; continue;}
    if (line === 'Learned skills') {section = 'skills'; continue;}
    if (section === 'skills' && line.startsWith('They appear in prompts after /reload')) {section = undefined; continue;}
    const name = section && /^•\s+([a-z0-9][a-z0-9_-]{0,63})\b/i.exec(line)?.[1];
    if (name) {
      if (section === 'skills') skills.set(name.toLowerCase(), name);
      else memory.set(section + '/' + name.toLowerCase(), name);
      continue;
    }
    section = undefined;
    if (line) lines.push({prose: raw, color: tone});
  }
  const learned = (items: Map<string, string>, tab: 'memory' | 'skills') => {
    if (!items.size) return;
    const noun = tab === 'skills' ? items.size === 1 ? 'skill' : 'skills' : items.size === 1 ? 'memory' : 'memories';
    let segments: SceneSegment[] = [{text: `Learned ${items.size} ${noun}`, color: tone}];
    let links: NonNullable<ToolLine['links']>[number][] = [];
    let used = stringWidth(segments[0]!.text);
    const flush = () => {lines.push({segments, links}); segments = []; links = []; used = 0;};
    for (const [id, name] of items) {
      if (used && used + 3 + stringWidth(name) > width) flush();
      if (used) {segments.push({text: SEPARATOR, color: tone}); used += 3;}
      const start = used;
      segments.push({text: name, color: palette.link, underline: true});
      used += stringWidth(name);
      links.push({start, end: Math.min(used, width), action: {kind: 'notice_action', noticeAction: {kind: 'open-anamnesis', tab, items: [id]}}});
    }
    flush();
  };
  learned(memory, 'memory');
  learned(skills, 'skills');
  return lines;
}

/** Standalone harvests and actor corners use the same item links. */
export function appendAnamnesisCard(builder: RowBuilder, opts: {id: string; title: string; status: string; bodyLines: readonly string[]; open: boolean; railColor?: string; toneColor?: string; suggestedTitle?: Activity['suggestedTitle']}) {
  appendActorCard(builder, {id: opts.id, owner: 'anamnesis', task: opts.title, status: opts.status, open: opts.open, foldOnly: true,
    renderBody(tree) {
      const lines = harvestLines(opts.bodyLines.join('\n'), tree.innerWidth, opts.toneColor ?? palette.fg);
      lines.forEach((line, index) => pushToolLine(builder, opts.id + (line.links?.length ? '-link-' : '-body-') + index, builder.surfaceColor, tree, line));
      const suggestion = opts.suggestedTitle;
      if (!suggestion) return;
      const label = suggestion.applied ? '✓ Applied' : '[Apply]';
      const title = wrapCells('Suggested title: ' + suggestion.text, tree.innerWidth, {trim: true});
      if (stringWidth(title.at(-1)! + ' ' + label) > tree.innerWidth) title.push('');
      const last = title.pop()!, prefix = last ? last + ' ' : '';
      title.forEach((text, i) => pushToolLine(builder, opts.id + '-title-' + i, builder.surfaceColor, tree, {segments: [{text}]}));
      const id = opts.id + '-apply-title';
      const action: SceneAction = {kind: 'apply_title', foldId: id, value: opts.id};
      const start = stringWidth(prefix);
      pushToolLine(builder, id, builder.surfaceColor, tree, {
        segments: [{text: prefix}, {text: label, color: suggestion.applied ? palette.success : palette.link, underline: !suggestion.applied}],
        ...(!suggestion.applied ? {links: [{start, end: start + stringWidth(label), action}]} : {}),
      });
      if (!suggestion.applied) {
        // Ctrl+N / Ctrl+O use the row action. Mouse hits stay confined to the button.
        const row = builder.rows.length - 1;
        builder.rows[row] = patchRow(builder.rows[row]!, {action});
      }
    }});
}
