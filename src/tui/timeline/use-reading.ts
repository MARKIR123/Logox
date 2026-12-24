// The reading surface: how the timeline rectangle reaches the terminal plane (or a re-render when there is none), the
// pre-paint transfer of the visible rows, scrolling by anchor, and copying the selection with row decoration applied.
// `presentReading` is called from event handlers that may run between renders, so it recomputes the viewport itself.
import {useInsertionEffect, useRef, useState, type MutableRefObject} from 'react';
import type {Message} from '../../runtime/contracts.js';
import type {CommandSurface} from '../../runtime/command-surface.js';
import type {StatusbarSnapshot} from '../../config/statusbar-preferences.js';
import type {PlaneBand, PlanePane, PlanePerch, PlaneScroller, PlaneSide, TerminalPlane} from '../terminal/terminal-plane.js';
import type {PlaneLight} from '../terminal/plane-light.js';
import {rowAt, RowDocument, sliceRows, type RowSource} from './row-document.js';
import {decorateRow} from './row-presentation.js';
import type {SceneRow} from './scene.js';
import type {ScrollerIndex} from './scroller-geometry.js';
import type {ScrollerHoverState} from './scroller-lens.js';
import {createPlaneScroller} from './scroller.js';
import {selectionRange, selectionInViewport, type ContentSelection} from './selection.js';
import {extractSelection, normalizeSelection, viewport, type Anchor, type Row} from './viewport.js';
import {timelineView, type OverlaidView} from './timeline-overlay.js';

export interface ReadingInput {
  plane: TerminalPlane | null;
  messageRows: RowSource;
  timelineHeight: number;
  anchors: MutableRefObject<Record<string, Anchor | null>>;
  currentView: string;
  composerExpanded: boolean;
  /** What covers the conversation is glass: it goes on behind it. */
  glassCover?: boolean;
  /** Rows of the whole window. */
  screenRows?: number;
  surface: CommandSurface | null;
  welcome: Message | undefined;
  welcomeRows?: readonly Row[] | undefined;
  width: number;
  layout: StatusbarSnapshot | null;
  contentSelection: MutableRefObject<ContentSelection | null>;
  hoveredFoldIdRef: MutableRefObject<string | null>;
  view: OverlaidView;
  decorateView?: ((view: OverlaidView) => OverlaidView) | undefined;
  updateJump?: ((unseen: number | undefined) => void) | undefined;
  /** Per window: the row count when the person left the bottom (the jump pill's "new" count). */
  baselines: MutableRefObject<Record<string, number>>;
  selection: ReturnType<typeof selectionInViewport>;
  setAnchor(next: Anchor | null): void;
  /** The plan sidebar docked beside the timeline, painted by the plane in the same frame. */
  side?: PlaneSide | undefined;
  band?: PlaneBand | undefined;
  perch?: PlanePerch | undefined;
  pane?: PlanePane | undefined;
  /** The way back to the newest message, floating over the conversation while nothing else does. Read after `updateJump`: it carries the live count. */
  jumpPane?: (() => PlanePane | undefined) | undefined;
  tray?: PlanePane | undefined;
  startSurface?: import('./start-shell.js').StartSurface | undefined;
  /** Light over the conversation (`retro/light.ts`). */
  light?: PlaneLight | undefined;
  /** Columns between the conversation and the edge of the screen. */
  bleed?: number | undefined;
  /** The narrow-terminal plan overlay covers the screen like the other takeover pages. */
  planOverlay?: boolean;
  /** The timeline is the focused region (see `input/focus-regions.ts`). */
  focused?: boolean;
  /** Reserved right-edge scroller width (0 hidden, 2 narrow, 4 normal). */
  scrollerWidth?: number;
  /** Vertical extent of the scroller in rows (<= timelineHeight; stops above any active theater perch). */
  scrollerHeight?: number;
  /** Live pointer hover + magnifier lens state on the scroller (ref so hover moves repaint the plane with zero React commits). */
  scrollerHoverRef?: MutableRefObject<ScrollerHoverState>;
  /** O(rounds) scroller index resolver for the current rows. */
  scrollerIndex?: (rows: RowSource) => ScrollerIndex;
  /** The window colour: the scroller takes it. */
  windowColor?: string | undefined;
}

export function copySelectedRows(rows: RowSource, selection: ContentSelection | null, time: number, motion: boolean) {
  const range = selectionRange(rows, selection);
  if (!range) return '';
  const {start, end} = normalizeSelection(range);
  const firstY = Math.max(0, start.y);
  const lastY = Math.min(rows.length - 1, end.y);
  if (firstY > lastY) return '';
  const decoratedRows = sliceRows(rows, firstY, lastY - firstY + 1).map(row =>
    // Carry live clocks, not a transient spinner, into copied text.
    decorateRow(row, time, motion && !(row as SceneRow).animation?.active && !(row as SceneRow).animation?.thinking));
  return extractSelection(decoratedRows, selectionInViewport(range, firstY));
}

export function useReading({plane, messageRows, timelineHeight, anchors, currentView, composerExpanded, glassCover = false, screenRows = 0, surface, welcome, width, layout, contentSelection,
  hoveredFoldIdRef, view, decorateView, updateJump, baselines, selection, setAnchor, side, band, perch, pane: sheet, jumpPane, tray, startSurface, light, bleed, welcomeRows, planOverlay = false, focused = false,
  scrollerWidth = 0, scrollerHeight = timelineHeight, scrollerHoverRef, scrollerIndex, windowColor}: ReadingInput) {
  const [, refreshReading] = useState(0);
  const rowsRef = useRef<RowSource>(messageRows);
  rowsRef.current = messageRows;
  const renderedAnchor = anchors.current[currentView];
  const covered = () => composerExpanded || planOverlay || !!surface && surface.kind !== 'picker' || welcome && !welcomeRows;
  const welcomePlane = welcomeRows ? {rows: welcomeRows, selection: null, side: undefined, scroller: undefined} : {};
  const makeScroller = (rows: RowSource, start: number): PlaneScroller | undefined => {
    const effectiveHeight = Math.max(0, Math.min(timelineHeight, scrollerHeight));
    if (scrollerWidth <= 0 || effectiveHeight <= 0 || welcomeRows || !scrollerIndex) return undefined;
    const hover = scrollerHoverRef?.current ?? {hovered: false, y: null};
    const hoverY = hover.y !== null && hover.y >= 0 && hover.y < effectiveHeight ? hover.y : null;
    return createPlaneScroller({
      index: scrollerIndex(rows),
      start,
      height: effectiveHeight,
      viewportHeight: timelineHeight,
      scrollerX: width,
      width: scrollerWidth,
      hovered: hover.hovered && hoverY !== null,
      hoverY,
      lens: hover.lens,
      prevLens: hover.prevLens,
      lastLens: hover.lastLens,
      windowColor,
    });
  };
  const lastPresentedRef = useRef<{
    plane: TerminalPlane;
    covered: boolean;
    lent: boolean;
    view: ReturnType<typeof viewport>;
    width: number;
    height: number;
    selection: ReturnType<typeof selectionInViewport>;
    motion: boolean;
    hoveredFoldId: string | null;
    side: PlaneSide | undefined;
    scrollerWidth: number;
    scrollerHeight: number;
    scrollerHovered: boolean;
    scrollerHoverKey: string | undefined;
    windowColor: string | undefined;
    band: PlaneBand | undefined;
    perch: PlanePerch | undefined;
    pane: PlanePane | undefined;
    tray: PlanePane | undefined;
    startSurface: import('./start-shell.js').StartSurface | undefined;
    light: PlaneLight | undefined;
    focused: boolean;
    welcomeRows: readonly Row[] | undefined;
  } | null>(null);
  // React and direct text updates share the same last paint. Manual scroll
  // and pointer events still force a transfer, even between React commits.
  const transfer = (rows: RowSource, current: ReadingInput['view'], range: ReadingInput['selection'], source: 'commit' | 'stream' | 'manual') => {
    if (!plane) {
      lastPresentedRef.current = null;
      if (source !== 'commit') refreshReading(value => value + 1);
      return;
    }
    if (surface?.kind === 'picker' && surface.layout === 'sessions') {
      lastPresentedRef.current = null;
      return;
    }
    const isCovered = Boolean(covered()), lent = isCovered && glassCover && !welcome && !surface && !planOverlay, pane = sheet ?? jumpPane?.();
    const motion = layout?.motion ?? true;
    const hovered = hoveredFoldIdRef.current;
    const scrollerHovered = Boolean(scrollerHoverRef?.current.hovered);
    const prev = lastPresentedRef.current;
    // Only a live magnifier can change scroller geometry on an unchanged view.
    const activeScroller = !isCovered && scrollerHovered ? makeScroller(rows, current.start) : undefined;
    const scrollerHoverKey = activeScroller?.hoverKey;
    if (source === 'commit' && prev && prev.plane === plane && prev.covered === isCovered && prev.lent === lent &&
        (isCovered && !lent || lent && prev.view === current && prev.width === width && prev.height === timelineHeight || (!lent && plane.hasFrame && prev.view === current && prev.width === width && prev.height === timelineHeight &&
          prev.selection === range && prev.motion === motion && prev.hoveredFoldId === hovered &&
          prev.side === side && prev.scrollerWidth === scrollerWidth && prev.scrollerHeight === scrollerHeight &&
          prev.scrollerHovered === scrollerHovered && prev.scrollerHoverKey === scrollerHoverKey && prev.windowColor === windowColor &&
          prev.band === band && prev.perch === perch && prev.pane === pane && prev.tray === tray && prev.startSurface === startSurface && prev.light === light &&
          prev.focused === focused && prev.welcomeRows === welcomeRows))) {
      return;
    }
    lastPresentedRef.current = {
      plane, covered: isCovered, lent, view: current, width, height: timelineHeight,
      selection: range, motion, hoveredFoldId: hovered, side, scrollerWidth, scrollerHeight, scrollerHovered, scrollerHoverKey,
      windowColor, band, perch, pane, tray, startSurface, light, focused, welcomeRows,
    };
    // The draft can grow while it is written and take rows from the view. What lies behind the page keeps its place all the same.
    if (lent) plane.lend({rows: height => sliceRows(rows, current.start + timelineHeight >= rows.length ? Math.max(0, rows.length - height) : current.start, height), source: current, width, height: timelineHeight, light, screenRows});
    else if (isCovered) plane.hide(glassCover && !surface);
    else plane.present({
      ...current,
      ...(rows instanceof RowDocument && {totalRows: rows.length}),
      bleed,
      below: count => sliceRows(rows, current.start + timelineHeight, count),
      width,
      height: timelineHeight,
      selection: range,
      motion,
      hoveredFoldId: hovered,
      side,
      scroller: scrollerHovered ? activeScroller : makeScroller(rows, current.start),
      band,
      perch, pane, tray, startSurface, light,
      focus: focused,
      ...(source === 'stream' ? {streaming: true} : {}),
      ...welcomePlane,
    }, source === 'manual');
  };
  const position = useRef<{rows: RowSource; revision: number; anchor: Anchor | null; height: number; start: number} | null>(null);
  const remember = (rows: RowSource, current: OverlaidView) => {
    position.current = {rows, revision: rows instanceof RowDocument ? rows.revision : 0,
      anchor: anchors.current[currentView] ?? null, height: timelineHeight, start: current.start};
  };
  const presentRows = (rows: RowSource, streaming = false) => {
    const current = timelineView(rows, timelineHeight, width, anchors.current[currentView] ?? null, baselines, currentView, windowColor);
    remember(rows, current);
    updateJump?.(current.overlay.unseen);
    transfer(rows, decorateView?.(current) ?? current, selectionInViewport(selectionRange(rows, contentSelection.current), current.start), streaming ? 'stream' : 'manual');
    return current;
  };
  const presentReading = () => {presentRows(rowsRef.current);};
  const pushStreamRows = (nextRows: RowSource) => {
    rowsRef.current = nextRows;
    return presentRows(nextRows, true);
  };
  // Transfer the rectangle before Ink's resetAfterCommit paints the surrounding UI.
  useInsertionEffect(() => {
    // App already synced the rule during render. A stream or scroll since then
    // has transferred a newer viewport and count, so don't replay this one.
    if (rowsRef.current !== messageRows || anchors.current[currentView] !== renderedAnchor) return;
    remember(messageRows, view);
    transfer(messageRows, view, selection, 'commit');
  });
  const copySelection = () => copySelectedRows(rowsRef.current, contentSelection.current, plane?.time ?? Date.now(), layout?.motion ?? true);
  const readingRows = () => {
    if (plane && plane.rows.length) return plane.rows;
    return view.rows;
  };
  const scroll = (amount: number, height = timelineHeight) => {
    const rows = rowsRef.current;
    const anchor = anchors.current[currentView] ?? null;
    const last = position.current;
    const current = last?.rows === rows && last.height === height && last.anchor === anchor &&
      (!(rows instanceof RowDocument) || last.revision === rows.revision) ? last : viewport(rows, height, anchor);
    const maxStart = Math.max(0, rows.length - height);
    const start = Math.max(0, Math.min(maxStart, current.start + amount));
    if (start === current.start && !(amount > 0 && start === maxStart && anchors.current[currentView] !== null)) return;
    let readableIndex = start;
    while (readableIndex < start + height && rowAt(rows, readableIndex)?.noSelect) readableIndex++;
    const readable = rowAt(rows, readableIndex);
    setAnchor(start >= maxStart ? null : readable ? {messageId: readable.messageId, line: readable.line,
      screenOffset: readableIndex - start,
      ...(readable.sourceStart !== undefined ? {sourceOffset: readable.sourceStart} : {})} : {messageId: '__top__', line: start});
  };
  return {presentReading, pushStreamRows, copySelection, readingRows, scroll};
}
