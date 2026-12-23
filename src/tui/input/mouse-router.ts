// The mouse router: wheel scrolling, hover tracking, footer/pill/widget clicks, composer caret and drag, pending-row controls,
// timeline text selection with edge auto-scroll, and the press/release gesture that becomes a timeline click. One handler is
// built per render from the `ShellContext` and installed in `App`'s `mouseHandlerRef`.
import {rowAt} from '../timeline/row-document.js';
import {DIRECTOR_ID, isDirector} from '../../runtime/director-id.js';
import type {ActorId} from '../../actors/ensemble.js';
import {findLatestActorRowIndex} from '../timeline/actor-location.js';
import {actionAt, hoveredCardAt, type SceneRow} from '../timeline/scene.js';
import {SCROLLER_GAP, thumbYToStart, trackYToStart} from '../timeline/scroller-geometry.js';
import {scrollerHitAt, stepScrollerLens, wheelScrollerLens} from '../timeline/scroller-lens.js';
import {scrollerPreviewAt} from '../timeline/scroller-preview.js';
import {clickTimeline} from '../timeline/timeline-click.js';
import {contentPoint} from '../timeline/selection.js';
import {viewport} from '../timeline/viewport.js';
import {extractStatusBarSlice} from '../status/statusbar.js';
import {widgetCommand} from '../status/notification-line.js';
import {regionAt} from '../status/notice-line.js';
import {JOBS_PILL_ID} from '../status/actor-pills.js';
import {clickNoticeRegion, runNoticeAction} from './notice-actions.js';
import {JUMP_ID} from '../timeline/timeline-overlay.js';
import {copyToClipboard} from '../terminal/clipboard.js';
import type {SgrMouseEvent} from '../terminal/mouse.js';
import {cursorAt, imageLinkAt} from './editor.js';
import {pastedImageFile} from '../../context/images.js';
import type {ShellContext} from './shell-context.js';

/**
 * Scrolls the timeline to the latest card of an actor and highlights it: what a single click on an actor pill does, and what a click on an owner's name in the
 * plan sidebar does. From an actor's own window it first returns to the Director window. False when the actor has no card yet.
 */
export function locateActor(ctx: ShellContext, ownerId: string): boolean {
  const {currentView, hoveredFoldIdRef, messageRows, presentReading, setAnchor, setHoveredFoldId, switchView} = ctx;
  if (!isDirector(currentView)) switchView(DIRECTOR_ID);
  const targetIndex = findLatestActorRowIndex(messageRows, ownerId);
  if (targetIndex < 0) return false;
  const targetRow = rowAt(messageRows, targetIndex)!;
  setAnchor({
    messageId: targetRow.messageId,
    line: targetRow.line,
    screenOffset: 0,
    ...(targetRow.sourceStart !== undefined ? {sourceOffset: targetRow.sourceStart} : {}),
  });
  const highlightId = (targetRow as SceneRow).action?.foldId ?? targetRow.messageId;
  setHoveredFoldId(highlightId);
  hoveredFoldIdRef.current = highlightId;
  presentReading();
  return true;
}

export function createMouseHandler(ctx: ShellContext): (event: SgrMouseEvent) => void {
  const {sessionId, surfaces, activeDraft, close, focus, scroll, expanded, activePills, activity, activityHeight, anchors, atExpandButton, clearSelection, composerExpanded, contentSelection, copySelection,
      currentView, demoScene, edgePointer, edgeTimer, edit, editableComposer, exitDeadline, flash, footerHeight, footerLayout,
      footerStatusText, footerStatusY, gesture, hoveredFoldIdRef, hoveredPillRef, hoveredStopRef, hoveredWidgetRef, inputColumns,
      inputDrag, inputHeight, inputKey, inputLayout, inputView, inputY, lastClickRef, lastHoverRef, loginFolded, loginState, menuHeight,
      messageRows, mouseListeners, noticeInline, onSubmit, pendingAt, presentReading, promptWidth, readingRows, roles,
      screenRows, sendPending, setAnchor, setComposerMode, setEditingCustom, setExpandHovered, setExpanded, setFocus, setHoveredFoldId,
      setHoveredPill, setHoveredStop, setHoveredWidget, setHoveredNotice, hoveredNoticeRef, noticeRow, setNotice, setPendingHover, stage, statusSelectionRef, stopEdgeScroll,
      surface, switchView, takePendingBack, timelineHeight, theater, setHoveredStageActor, width, planSidebar, setComposerBlurred,
      scrollerReserve, scrollerX, scrollerHeight: fallbackScrollerHeight, scrollerHoverRef, scrollerDragRef, scrollerIndex} = ctx;
    // Use the real scroller height computed by TerminalPlane directly above active perch sprites (no fixed offset).
    const scrollerHeight = ctx.plane && ctx.plane.scrollerHeight > 0 ? ctx.plane.scrollerHeight : fallbackScrollerHeight;
  const readingHeight = timelineHeight + theater.rows;
  const clearScrollerHover = () => {
    const prev = scrollerHoverRef.current;
    if (prev.hovered || prev.y !== null) {
      const lastLens = prev.lens ?? prev.lastLens;
      scrollerHoverRef.current = {hovered: false, y: null, ...(lastLens ? {lastLens} : {})};
      presentReading();
    }
  };
  const updateScrollerHover = (y: number) => {
    const prev = scrollerHoverRef.current;
    const nextLens = stepScrollerLens(prev.lens, scrollerIndex(messageRows), scrollerHeight, y);
    const slid = Boolean(
      prev.lens && nextLens &&
      (prev.lens.lensTop !== nextLens.lensTop || prev.lens.lensFirstRound !== nextLens.lensFirstRound),
    );
    const prevLens = slid ? prev.lens : prev.prevLens;
    scrollerHoverRef.current = {
      hovered: true,
      y,
      ...(nextLens ? {lens: nextLens} : {}),
      ...(prevLens && nextLens ? {prevLens} : {}),
      ...(nextLens ? {lastLens: nextLens} : {}),
    };
  };
  const scrollToStart = (targetStart: number) => {
    const maxStart = Math.max(0, messageRows.length - timelineHeight);
    const clamped = Math.max(0, Math.min(maxStart, targetStart));
    setAnchor(clamped >= maxStart ? null : {messageId: '__top__', line: clamped});
  };
  const updateDrag = (x: number, y: number) => {
    const current = viewport(messageRows, timelineHeight, anchors.current[currentView] ?? null);
    const selected = contentSelection.current;
    if (!selected || !gesture.current) return;
    const rowIndex = current.start + Math.max(0, Math.min(timelineHeight - 1, y));
    contentSelection.current = {...selected, focus: contentPoint(messageRows, rowIndex, x)};
    presentReading();
  };
  const dragAt = (x: number, y: number) => {
    if (!gesture.current) return;
    if (x !== gesture.current.x || y !== gesture.current.y) gesture.current.dragged = true;
    if (gesture.current.lastDragX === x && gesture.current.lastDragY === y) return;
    gesture.current.lastDragX = x;
    gesture.current.lastDragY = y;
    updateDrag(x, y);
    edgePointer.current = {x, y};
    if (gesture.current.dragged && (y <= 0 || y >= timelineHeight - 1) && !edgeTimer.current) {
      edgeTimer.current = setInterval(() => {
        const point = edgePointer.current;
        if (!point || !gesture.current?.dragged) {stopEdgeScroll(); return;}
        scroll(point.y <= 0 ? -1 : 1);
        updateDrag(point.x, point.y);
      }, 40);
    } else if (y > 0 && y < timelineHeight - 1) stopEdgeScroll();
  };
  return (event: SgrMouseEvent) => {
    if (ctx.echoes?.active) {
      for (const listener of mouseListeners.current) listener(event);
      return;
    }
    const panel = ctx.questionPane;
    const overPanel = panel && !gesture.current && !inputDrag.current && !scrollerDragRef.current && !theater.pointerCaptured() &&
      event.x >= panel.x && event.x < panel.x + panel.width && event.y >= panel.y && event.y < panel.y + panel.height;
    if (panel && event.action === 'move') ctx.hoverQuestion?.(overPanel ? event.x - panel.x : -1, overPanel ? event.y - panel.y : -1);
    if (overPanel) {
      for (const listener of mouseListeners.current) listener(event);
      clearScrollerHover();
      return;
    }
    if (ctx.floatingMenu && !gesture.current && !inputDrag.current && !statusSelectionRef.current?.active &&
        !scrollerDragRef.current && !theater.pointerCaptured() && ctx.floatingMenu(event)) {
      clearScrollerHover();
      if (event.action === 'move') {
        setHoveredStageActor(null);
        setPendingHover(null);
        setExpandHovered(false);
        ctx.setImageHover(undefined);
        if (hoveredFoldIdRef.current !== null) {hoveredFoldIdRef.current = null; setHoveredFoldId(null);}
      }
      return;
    }
    // An open Inbox lies over the last rows of the conversation: nothing under it answers.
    const overTray = event.y < timelineHeight && Boolean(pendingAt(event));
    if (ctx.messageActions?.mouse(ctx, overTray ? {...event, x: -1, y: -1} : event)) return;
    if (theater.pointerCaptured()) {
      if (event.action === 'wheel_up' || event.action === 'wheel_down') {
        scroll(event.action === 'wheel_up' ? -3 : 3, readingHeight);
      } else if (event.action === 'drag' || event.action === 'move') {
        if (theater.moveCritter(event)) presentReading();
      } else if (event.action === 'release' && event.button === 0) {
        const opened = theater.releaseCritter(event);
        setHoveredStageActor(null);
        if (opened) {
          if (theater.full) theater.setFull(false);
          switchView(opened);
        } else presentReading();
      }
      return;
    }
    // A critter standing over a docked menu or list takes the pointer: the cells under it see the pointer leave, and no click reaches them.
    const composerBorder = ctx.jumpY, pill = ctx.jumpPill?.();
    const onPill = Boolean(pill && event.y === composerBorder && event.x >= pill.x && event.x < pill.x + pill.width);
    // A floating pill is the topmost sheet: a critter behind it is not under the pointer.
    const theaterHit = onPill && ctx.jumpFloats ? undefined : theater.hit(event.x, event.y);
    const underCritter = theaterHit?.kind === 'actor';
    const echoes = ctx.echoes?.control;
    const overEchoes = echoes && event.y === ctx.echoesY && event.x >= echoes.x && event.x < echoes.x + echoes.width;
    const overJump = onPill && !theaterHit;
    if (!underCritter && event.action === 'press' && event.button === 0 && ctx.clickRecent?.(event.x, event.y)) return;
    if (!underCritter) for (const listener of mouseListeners.current) listener(event);
    else if (event.action === 'move' || event.action === 'drag') for (const listener of mouseListeners.current) listener({...event, x: -1, y: -1});
    if (composerExpanded || loginState && !loginFolded || surface) {inputDrag.current = null; scrollerDragRef.current = null; return;}
    // Active scroller thumb/track drag captures pointer until release, even outside the scroller columns.
    if (scrollerDragRef.current) {
      const drag = scrollerDragRef.current;
      if (event.action === 'wheel_up' || event.action === 'wheel_down') {
        scroll(event.action === 'wheel_up' ? -3 : 3);
        return;
      }
      if (event.action === 'drag' || event.action === 'move') {
        if (event.y !== drag.startY) drag.dragged = true;
        if (drag.dragged && scrollerHeight > 0 && timelineHeight > 0) {
          const clampedY = Math.max(0, Math.min(scrollerHeight - 1, event.y));
          scrollerHoverRef.current = {hovered: true, y: clampedY};
          const targetStart = drag.onThumb
            ? thumbYToStart(clampedY - drag.thumbOffset, messageRows.length, scrollerHeight, timelineHeight)
            : trackYToStart(clampedY, messageRows.length, scrollerHeight, timelineHeight);
          scrollToStart(targetStart);
        }
        return;
      }
      if (event.action === 'release') {
        scrollerDragRef.current = null;
        if (!drag.dragged) {
          if (drag.targetRound) {
            const r = drag.targetRound;
            if (r.headerMessageId) setAnchor({messageId: r.headerMessageId, line: 0, screenOffset: 0});
            else scrollToStart(r.startRow);
          } else {
            scrollToStart(trackYToStart(drag.startY, messageRows.length, scrollerHeight, timelineHeight));
          }
        }
        return;
      }
      return;
    }
    if (event.action === 'move' || event.action === 'drag') {
      const next = theaterHit?.kind === 'actor' ? {id: theaterHit.id} : null;
      setHoveredStageActor(previous => previous?.id === next?.id ? previous : next);
    }
    if (theater.full && theater.rows && !theaterHit && event.action === 'press' && event.button === 0) theater.setFull(false);
    // The plan sidebar (docked, or the overlay of a narrow terminal) takes every event inside it; a timeline or composer gesture in progress keeps its drags.
    if (planSidebar.handleMouse(event, Boolean(gesture.current || inputDrag.current || statusSelectionRef.current?.active))) {
      if (event.action === 'move') {
        clearScrollerHover();
        if (hoveredFoldIdRef.current !== null) {hoveredFoldIdRef.current = null; presentReading(); setHoveredFoldId(null);}
      }
      if (event.action === 'press' && event.button === 0) setComposerBlurred(true);
      return;
    }
    const scrollerActive = scrollerReserve > 0 && scrollerHeight > 0 && timelineHeight > 0 && !gesture.current && !inputDrag.current && !statusSelectionRef.current?.active;
    const overScroller = scrollerActive && !overTray &&
      event.y >= 0 && event.y < scrollerHeight && event.x >= scrollerX + SCROLLER_GAP && event.x < scrollerX + scrollerReserve;
    if (overScroller) {
      if (event.action === 'wheel_up' || event.action === 'wheel_down') {
        const delta: -1 | 1 = event.action === 'wheel_up' ? -1 : 1;
        const prev = scrollerHoverRef.current;
        const nextLens = wheelScrollerLens(prev.lens, scrollerIndex(messageRows), scrollerHeight, event.y, delta);
        if (nextLens) {
          const slid = Boolean(
            prev.lens &&
            (prev.lens.lensTop !== nextLens.lensTop || prev.lens.lensFirstRound !== nextLens.lensFirstRound),
          );
          const prevLens = slid ? prev.lens : prev.prevLens;
          scrollerHoverRef.current = {
            hovered: true,
            y: nextLens.focusY,
            lens: nextLens,
            ...(prevLens ? {prevLens} : {}),
            lastLens: nextLens,
          };
          presentReading();
          return;
        }
        scroll(event.action === 'wheel_up' ? -3 : 3);
        return;
      }
      if (event.action === 'move') {
        if (hoveredFoldIdRef.current !== null) {hoveredFoldIdRef.current = null; setHoveredFoldId(null);}
        if (!scrollerHoverRef.current.hovered || scrollerHoverRef.current.y !== event.y) {
          updateScrollerHover(event.y);
          presentReading();
        }
        return;
      }
      if (event.action === 'press' && event.button === 0) {
        stopEdgeScroll();
        clearSelection();
        setComposerBlurred(true);
        if (focus === 'plan') setFocus('input');
        const current = viewport(messageRows, timelineHeight, anchors.current[currentView] ?? null);
        if (!scrollerHoverRef.current.hovered || scrollerHoverRef.current.y !== event.y) {
          updateScrollerHover(event.y);
        }
        const hitY = scrollerHoverRef.current.lens?.focusY ?? event.y;
        const hit = scrollerHitAt(scrollerIndex(messageRows), current.start, scrollerHeight, hitY, timelineHeight, scrollerHoverRef.current.lens);
        scrollerDragRef.current = {
          startY: event.y,
          onThumb: hit.onThumb,
          thumbOffset: hit.thumbOffset,
          dragged: false,
          ...(hit.round ? {targetRound: hit.round} : {}),
        };
        presentReading();
        return;
      }
      if (event.action === 'drag' || event.action === 'release') return;
    } else if (scrollerActive && scrollerHoverRef.current.hovered && scrollerHoverRef.current.y !== null) {
      // Keep the preview card open while moving across the 1-col gap or hovering the card; clicking anywhere on the card jumps to that round.
      const current = viewport(messageRows, timelineHeight, anchors.current[currentView] ?? null);
      const preview = scrollerPreviewAt({
        index: scrollerIndex(messageRows),
        start: current.start,
        height: scrollerHeight,
        viewportHeight: timelineHeight,
        scrollerX,
        hoverY: scrollerHoverRef.current.y,
        lens: scrollerHoverRef.current.lens,
      });
      if (preview) {
        const {overlay, round} = preview;
        const inCardY = event.y >= overlay.y && event.y < overlay.y + overlay.lines.length;
        const inCard = inCardY && event.x >= overlay.x && event.x < overlay.x + overlay.width;
        const inBridge = inCardY && event.x >= overlay.x + overlay.width && event.x < scrollerX + SCROLLER_GAP;
        if (inCard) {
          if (event.action === 'wheel_up' || event.action === 'wheel_down') {
            scroll(event.action === 'wheel_up' ? -3 : 3);
            return;
          }
          if (event.action === 'move') {
            if (hoveredFoldIdRef.current !== null) {hoveredFoldIdRef.current = null; setHoveredFoldId(null);}
            return;
          }
          if (event.action === 'press' && event.button === 0) {
            stopEdgeScroll();
            clearSelection();
            setComposerBlurred(true);
            if (focus === 'plan') setFocus('input');
            scrollerHoverRef.current = {hovered: false, y: null};
            if (round.headerMessageId) setAnchor({messageId: round.headerMessageId, line: 0, screenOffset: 0});
            else scrollToStart(round.startRow);
            return;
          }
          if (event.action === 'drag' || event.action === 'release') return;
        }
        if (inBridge && event.action === 'move') return;
      }
      if (event.action === 'move') clearScrollerHover();
    } else if (event.action === 'move') {
      clearScrollerHover();
    }
    if (inputDrag.current && (event.action === 'drag' || event.action === 'release')) {
      const drag = inputDrag.current;
      if (drag.key === inputKey && editableComposer) {
        const row = Math.max(0, Math.min(inputLayout.lines.length - 1, inputView.start + event.y - inputY));
        const cursor = cursorAt(inputLayout, row, Math.max(0, Math.min(inputColumns, event.x - promptWidth)));
        edit(current => ({...current, cursor, anchor: drag.anchor}));
      }
      if (event.action === 'release') inputDrag.current = null;
      return;
    }
    if (event.action === 'wheel_up' || event.action === 'wheel_down') {
      if (theaterHit && theater.full) theater.setFull(false);
      else if (!underCritter && ctx.scrollPending(event, event.action === 'wheel_up' ? 3 : -3)) return;
      else if (theaterHit || event.y < timelineHeight) scroll(event.action === 'wheel_up' ? -3 : 3);
      return;
    }
    if (event.action === 'move') {
      ctx.setImageHover(event.y >= inputY && event.y < inputY + inputHeight ? imageLinkAt(inputLayout, inputView.start + event.y - inputY, event.x - promptWidth) : undefined);
      const nextExpandHover = atExpandButton(event);
      setExpandHovered(previous => previous === nextExpandHover ? previous : nextExpandHover);
      const overPending = underCritter ? undefined : pendingAt(event);
      const nextPending = overPending?.control ? {id: overPending.id, control: overPending.control} : null;
      setPendingHover(previous => previous?.id === nextPending?.id && previous?.control === nextPending?.control ? previous : nextPending);
      const overStatus = footerHeight > 0 && event.y === footerStatusY;
      const hoveredPillItem = overStatus ? activePills.find(pill => event.x >= pill.startX && event.x < pill.endX) : undefined;
      const nextHoveredPill = hoveredPillItem ? hoveredPillItem.ownerId : null;
      const hoveredRegion = overStatus && !hoveredPillItem && !noticeInline ? footerLayout.regions.find(region => event.x >= region.startX && event.x < region.endX) : undefined;
      const nextHoveredWidget = hoveredRegion ? hoveredRegion.id : null;
      if (hoveredPillRef.current !== nextHoveredPill) {
        hoveredPillRef.current = nextHoveredPill;
        setHoveredPill(nextHoveredPill);
      }
      if (hoveredWidgetRef.current !== nextHoveredWidget) {
        hoveredWidgetRef.current = nextHoveredWidget;
        setHoveredWidget(nextHoveredWidget);
      }
      // Row 2 shows a persistent notice: its parts, `×` and `+N` are hit cells.
      const nextHoveredNotice = noticeRow && footerHeight > 1 && event.y === footerStatusY + 1 ? regionAt(noticeRow.regions, event.x)?.id ?? null : null;
      if (hoveredNoticeRef.current !== nextHoveredNotice) {
        hoveredNoticeRef.current = nextHoveredNotice;
        setHoveredNotice(nextHoveredNotice);
      }
      if (lastHoverRef.current.x === event.x && lastHoverRef.current.y === event.y) return;
      lastHoverRef.current = {x: event.x, y: event.y};
      if (ctx.splashActive && ctx.setSplashPointer) {
        const overSplash = !underCritter && event.y >= 0 && event.y < timelineHeight && event.x >= 0 && event.x < ctx.timelineWidth;
        ctx.setSplashPointer(overSplash ? {x: event.x, y: event.y} : null);
      }
      const rows = readingRows();
      const row = event.y < timelineHeight && !overTray && theaterHit?.kind !== 'actor' ? (rows[event.y] as SceneRow | undefined) : undefined;
      const control = row?.controls?.find(item => event.x >= item.startCol && event.x < item.endCol && !item.disabled);
      const nextStop = control?.action.foldId ?? '';
      if (hoveredStopRef.current !== nextStop) {
        hoveredStopRef.current = nextStop;
        setHoveredStop(nextStop);
      }
      const target = overEchoes ? '__echoes__' : overJump ? JUMP_ID : (demoScene || stage) && event.y < timelineHeight
        ? hoveredCardAt(row, event.x)
        : !underCritter && !demoScene && activity && !expanded && event.y >= readingHeight && event.y < readingHeight + activityHeight && event.x < width
          ? activity.activityId : null;
      if (hoveredFoldIdRef.current !== target) {
        hoveredFoldIdRef.current = target;
        presentReading();
        setHoveredFoldId(target);
      }
      return;
    }
    if (event.button !== 0) return;

    if (event.action === 'press') {
      if (theaterHit) {
        inputDrag.current = null;
        clearSelection();
        if (theaterHit.kind === 'actor') {
          theater.pressCritter(theaterHit.id, event);
          presentReading();
        }
        else theater.setFull(!theater.full);
        return;
      }
      if (overEchoes) {
        hoveredFoldIdRef.current = null;
        setHoveredFoldId(null);
        ctx.echoes?.activate();
        return;
      }
      if (overJump) {
        hoveredFoldIdRef.current = null;
        setHoveredFoldId(null);
        clickTimeline(ctx, {kind: 'jump_bottom'}, undefined, event);
        return;
      }
      const menuY = ctx.menuY;
      // The shared menu handles its own item coordinates through MouseContext.
      // Keep presses on its title/footer away from the timeline/composer handlers.
      if (!ctx.floatingMenu && menuHeight && event.y >= menuY && event.y < menuY + menuHeight) return;
      // Footer click: row 2 is passive except for the parts of a persistent notice.
      if (footerHeight > 1 && event.y > footerStatusY) {
        const region = noticeRow && event.y === footerStatusY + 1 ? regionAt(noticeRow.regions, event.x) : undefined;
        if (region) {clearSelection(); clickNoticeRegion(ctx, region.id);}
        return;
      }
      if (event.y >= screenRows - footerHeight) {
        const clickedPill = activePills.find(pill => event.x >= pill.startX && event.x < pill.endX);
        const clickedRegion = clickedPill || noticeInline ? undefined : footerLayout.regions.find(region => event.x >= region.startX && event.x < region.endX);
        const command = clickedRegion ? widgetCommand(clickedRegion.id) : undefined;
        if (command) {
          clearSelection();
          void onSubmit(command, currentView, {mode: 'queue'}).catch(error => flash(error instanceof Error ? error.message : String(error), 3500, 'error'));
          return;
        }
        if (clickedPill?.ownerId === JOBS_PILL_ID) {
          clearSelection();
          void onSubmit('/jobs', currentView, {mode: 'queue'}).catch(error => flash(error instanceof Error ? error.message : String(error), 3500, 'error'));
          return;
        }
        if (clickedPill) {
          if (clickedPill.state === 'approval' || clickedPill.state === 'question') {
            const kind = clickedPill.state === 'approval' ? 'permission' : 'question';
            const target = ctx.snapshot.interactions.find(item => item.sessionId === sessionId && item.status === 'pending' && item.ownerId === clickedPill.ownerId && item.kind === kind);
            if (target) {
              clearSelection();
              runNoticeAction(ctx, {kind: 'jump-request', requestId: target.requestId, ownerId: target.ownerId});
              return;
            }
          }
          const now = Date.now();
          if (now - lastClickRef.current.time < 350 && lastClickRef.current.key === 'pill:' + clickedPill.ownerId) {
            switchView(clickedPill.ownerId);
            lastClickRef.current = {time: 0, key: ''};
          } else {
            locateActor(ctx, clickedPill.ownerId);
            lastClickRef.current = {time: now, key: 'pill:' + clickedPill.ownerId};
          }
          return;
        }
        if (!isDirector(currentView)) {
          switchView(DIRECTOR_ID);
          return;
        }
        clearSelection();
        statusSelectionRef.current = {startX: event.x, currentX: event.x, active: true, text: footerStatusText};
        return;
      }
      const pressedPending = pendingAt(event);
      if (pressedPending) {
        if (pressedPending.control) ctx.pressPending({id: pressedPending.id, control: pressedPending.control});
        return;
      }
      if (atExpandButton(event)) {
        clearSelection(); setNotice(''); exitDeadline.current = 0;
        setComposerMode({sessionId, ownerId: currentView, scrollOffset: null}); return;
      }
      // Composer input click focuses input
      if (event.y >= inputY && event.y < inputY + inputHeight) {
        setComposerBlurred(false);
        if (focus === 'question' && ctx.request?.kind === 'permission') ctx.deferApproval();
        if (editableComposer) {
          if (focus === 'plan') setFocus('input');
          const cursor = cursorAt(inputLayout, inputView.start + event.y - inputY, Math.max(0, event.x - promptWidth));
          // A click on an `[Image #N]` attachment opens its preview in the lightbox.
          const tag = imageLinkAt(inputLayout, inputView.start + event.y - inputY, event.x - promptWidth), image = tag === undefined ? undefined : pastedImageFile(ctx.imageDir, tag);
          if (image) {clearSelection(); try {surfaces?.openImage(image);} catch {/* another surface is open */} return;}
          inputDrag.current = {key: inputKey, anchor: cursor};
          edit(current => ({...current, cursor, anchor: cursor}));
        } else { setEditingCustom(false); setFocus('input'); }
        clearSelection();
        return;
      }
      if (event.y < timelineHeight) {
        stopEdgeScroll();
        setComposerBlurred(true);
        if (focus === 'plan') setFocus('input');
        const clickedRow = readingRows()[event.y] as SceneRow | undefined;
        const act = actionAt(clickedRow, event.x);
        const current = viewport(messageRows, timelineHeight, anchors.current[currentView] ?? null);
        const point = contentPoint(messageRows, current.start + event.y, event.x);
        ctx.echoes?.selected(false);
        contentSelection.current = {anchor: point, focus: point};
        gesture.current = {x: event.x, y: event.y, dragged: false, ...(event.ctrl ? {ctrl: true} : {}), ...(act ? {action: act} : {}), ...(clickedRow ? {row: clickedRow} : {})};
        presentReading();
        return;
      }
      clearSelection();
      if (!demoScene && activity && event.y >= readingHeight && event.y < readingHeight + activityHeight) {
        const now = Date.now();
        if (now - lastClickRef.current.time < 350 && Object.hasOwn(roles, activity.ownerId) && !isDirector(activity.ownerId)) {
          switchView(activity.ownerId as ActorId);
          lastClickRef.current = {time: 0, key: ''};
        } else {
          setExpanded(value => !value);
          lastClickRef.current = {time: now, key: activity.activityId};
        }
      }
      return;
    }
    if (event.action === 'drag') {
      if (statusSelectionRef.current?.active) {
        statusSelectionRef.current.currentX = event.x;
        return;
      }
      dragAt(event.x, event.y);
      return;
    }
    if (event.action === 'release') {
      if (statusSelectionRef.current?.active) {
        const {startX, currentX, text} = statusSelectionRef.current;
        statusSelectionRef.current = null;
        if (Math.abs(startX - currentX) > 0) {
          const rawText = text;
          const copied = extractStatusBarSlice(rawText, startX, currentX);
          if (copied) {
            exitDeadline.current = 0;
            if (copyToClipboard(ctx, copied)) flash('Copied statusbar content', 3500, 'success');
          }
        }
        return;
      }
      const pressed = gesture.current;
      if (!pressed) return;
      dragAt(event.x, event.y); stopEdgeScroll();
      gesture.current = null;
      if (!pressed.dragged) {
        contentSelection.current = null; presentReading();
        if (pressed.action && pressed.row) clickTimeline(ctx, pressed.action, pressed.row, pressed.ctrl ? {...event, ctrl: true} : event);
        return;
      }
      const copied = copySelection();
      ctx.echoes?.selected(Boolean(copied));
      if (copied) {exitDeadline.current = 0; if (copyToClipboard(ctx, copied)) flash(ctx.echoes?.available ? 'Copied selection · Alt+Q to quote' : 'Copied selection (excluding rail)', 3500, 'success');}
    }
  };
}
