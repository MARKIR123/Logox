// A completed click (press and release without a drag) on a timeline row: folds, card selection, answer options, demo-scene
// choices and the double-click that opens an actor window. Pure routing over the per-render `ShellContext`.
import {defaultSceneFoldOpen, isFoldOpen} from '../../demo/scene.js';
import {approvalModel} from '../interactions/approval-view.js';
import {initialResponse, reduceResponse} from '../interactions/response-draft.js';
import type {ShellContext} from '../input/shell-context.js';
import {runNoticeAction} from '../input/notice-actions.js';
import type {SgrMouseEvent} from '../terminal/mouse.js';
import type {SceneAction, SceneRow} from './scene.js';
import {stageFoldOpen} from './stage.js';
import {scriptChildAt} from './fold-id.js';
import {previewState, retryImage} from '../terminal/image-source.js';
import {pastedImageFile} from '../../context/images.js';
import {copyToClipboard} from '../terminal/clipboard.js';

/** A click or Ctrl+O on an image preview: a decoded image opens in the lightbox, a failed one is tried again, a loading one waits. */
export function activateImage(ctx: Pick<ShellContext, 'surfaces'>, path: string): void {
  const state = previewState(path);
  if (state.status === 'failed') {retryImage(path); return;}
  if (state.status !== 'ready') return;
  try {ctx.surfaces?.openImage(path);} catch {/* another surface is open */}
}

export function applyTitle(ctx: Pick<ShellContext, 'surfaces' | 'flash'>, runId: string) {
  void ctx.surfaces?.applyTitle?.(runId).catch(error => ctx.flash(error instanceof Error ? error.message : 'Could not rename session', 3500, 'error'));
}

export function inspectTool(ctx: Pick<ShellContext, 'surfaces' | 'flash'>, id?: string): void {
  const child = id && scriptChildAt(id);
  const unavailable = () => ctx.flash('Select an individual tool call to see growth', 2500, 'warning');
  if (!id || !ctx.surfaces?.inspectTool) {unavailable(); return;}
  void ctx.surfaces.inspectTool(child ? child.messageId : id, child ? child.index : undefined)
    .then(opened => {if (!opened) unavailable();}, () => ctx.flash('Could not open tool statistics', 2500, 'error'));
}

export function clickTimeline(ctx: ShellContext, act: SceneAction, clickedRow: SceneRow | undefined, event: SgrMouseEvent): void {
  const {actorNameOf, choosePermission, commitAnswer, confirmScenePermission, confirmSceneStyle, demoScene, foldActivityId,
      foldTimerRef, lastClickRef, pending, request, scene, setEditingCustom, setFocus, setResponses, setScene,
      setSelectedActivityId, setSelectedRequestId, snapshot, stage, stopActor, switchView} = ctx;
  // The composer rule and sticky header: back to the latest output, or to the top of the user message pinned above the viewport.
  if (act.kind === 'jump_bottom') {ctx.setAnchor(null); return;}
  if (act.kind === 'jump_message' && act.value) {ctx.setAnchor({messageId: act.value, line: 0, screenOffset: 0}); return;}
  if (act.kind === 'open_image' && act.imageNumber !== undefined) {
    const path = pastedImageFile(ctx.imageDir, act.imageNumber);
    if (!path) ctx.flash('Image unavailable', 2500, 'error');
    else try {ctx.surfaces?.openImage(path);} catch {/* another surface is open */}
    return;
  }
  if (!clickedRow) return;
  if (stage && act.foldId && act.kind !== 'stop_actor') {
    // Remember the stable control id. A mouse click must never enumerate offscreen cards.
    ctx.selectedFold.current = act.foldId;
    setSelectedActivityId(foldActivityId(act.foldId));
  }
  if (act.kind === 'stop_actor' && act.foldId) {stopActor(act.foldId); return;}
  const now = Date.now();
  if (stage && act.kind === 'select_answer' && act.requestId) {
    const clicked = pending.find(item => item.requestId === act.requestId);
    if (clicked) {setSelectedRequestId(clicked.requestId); setResponses(prev => {
      const current = prev[clicked.requestId] ?? initialResponse(clicked);
      return {...prev, [clicked.requestId]: clicked.kind === 'permission'
        ? {...current, selected: Number(act.value), error: ''}
        : reduceResponse(clicked, current, {kind: 'select', index: Number(act.value)})};
    }); setFocus('question');
    if (clicked.kind === 'permission') ctx.setApprovalExplicit(true);
    // A click on an approval option is deliberate: it answers (Deny opens the note first).
    const option = clicked.kind === 'permission' ? approvalModel(clicked, actorNameOf(clicked)).options[Number(act.value)] : undefined;
    if (option) choosePermission(clicked, option.id);}
    return;
  }
  if (stage && act.kind === 'focus_interaction' && act.requestId) {
    const clicked = pending.find(item => item.requestId === act.requestId);
    if (clicked) ctx.focusRequest(clicked);
    return;
  }
  if (stage && act.kind === 'cycle_approval') {
    const approvals = pending.filter(item => item.kind === 'permission');
    if (approvals.length > 1) {
      const currentIndex = Math.max(0, approvals.findIndex(item => item.requestId === (act.requestId ?? request?.requestId)));
      const delta = Number(act.value) < 0 ? -1 : 1;
      ctx.focusRequest(approvals[(currentIndex + delta + approvals.length) % approvals.length]!);
    }
    return;
  }
  if (stage && act.kind === 'confirm_answer' && act.requestId) {
    if (request?.requestId === act.requestId) commitAnswer(); else {setSelectedRequestId(act.requestId); setFocus('question');}
    return;
  }
  if (act.kind === 'copy_text' && act.value) {
    if (copyToClipboard(ctx, act.value)) ctx.flash('Copied ' + (act.label && /^(?:table|math|mermaid)$/.test(act.label) ? act.label : 'code') + ' to clipboard', 3500, 'success');
    return;
  }
  if (act.kind === 'open_image' && act.value) {activateImage(ctx, act.value); return;}
  if (act.kind === 'apply_title' && act.value) {applyTitle(ctx, act.value); return;}
  if (act.kind === 'open_plan_task' && act.value) {ctx.surfaces?.openPlanTask(act.value); return;}
  if (act.kind === 'open_command' && act.value) {
    void ctx.onSubmit(act.value, ctx.currentView, {mode: 'queue'}).catch(error => ctx.flash(error instanceof Error ? error.message : String(error), 3500, 'error'));
    return;
  }
  if (act.kind === 'notice_action' && act.noticeAction) {
    runNoticeAction(ctx, act.noticeAction, event.ctrl);
    return;
  }
  if (act.kind === 'toggle_fold' && act.foldId) {
    const id = act.foldId;
    const cardApproval = stage ? pending.find(item => item.kind === 'permission' && (item.requestId === id || item.activityId === id)) : undefined;
    if (cardApproval) {ctx.focusRequest(cardApproval); return;}
    if (stage && event.ctrl) {inspectTool(ctx, id); return;}
    setScene(prev => ({...prev, folds: {...prev.folds, [id]: !(stage ? stageFoldOpen(snapshot, id, prev.folds, act.expanded) : isFoldOpen(prev, id, false))}}));
    return;
  }
  if ((act.kind === 'actor_summary' || act.kind === 'actor_body') && act.foldId && act.owner) {
    const id = act.foldId;
    const owner = act.owner;
    const cardApproval = stage ? pending.find(item => item.kind === 'permission' && (item.activityId === id || item.activityId === act.value || item.ownerId === owner)) : undefined;
    if (cardApproval) {
      if (now - lastClickRef.current.time < 320 && lastClickRef.current.key === `actor:${owner}`) {
        if (foldTimerRef.current) { clearTimeout(foldTimerRef.current); foldTimerRef.current = null; }
        lastClickRef.current = {time: 0, key: ''};
        switchView(owner);
      } else {
        lastClickRef.current = {time: now, key: `actor:${owner}`};
        if (foldTimerRef.current) { clearTimeout(foldTimerRef.current); foldTimerRef.current = null; }
        ctx.focusRequest(cardApproval);
      }
      return;
    }
    if (now - lastClickRef.current.time < 320 && lastClickRef.current.key === `actor:${owner}`) {
      if (foldTimerRef.current) { clearTimeout(foldTimerRef.current); foldTimerRef.current = null; }
      lastClickRef.current = {time: 0, key: ''};
      switchView(owner);
    } else {
      lastClickRef.current = {time: now, key: `actor:${owner}`};
      if (foldTimerRef.current) clearTimeout(foldTimerRef.current);
      foldTimerRef.current = setTimeout(() => {
        setScene(prev => {
          const defaultOpen = demoScene ? defaultSceneFoldOpen(scene, id) : stageFoldOpen(snapshot, id, {});
          return {...prev, folds: {...prev.folds, [id]: !isFoldOpen(prev, id, defaultOpen)}};
        });
      }, 180);
    }
    return;
  }
  if (act.kind === 'actor_body' && act.owner) {
    const owner = act.owner;
    if (now - lastClickRef.current.time < 320 && lastClickRef.current.key === `actor:${owner}`) {
      lastClickRef.current = {time: 0, key: ''};
      switchView(owner);
      return;
    }
    lastClickRef.current = {time: now, key: `actor:${owner}`};
  }
  if (act.kind === 'select_permission' && (act.value === 'allow' || act.value === 'deny')) {
    const val = act.value;
    setScene(prev => ({...prev, permissionChoice: val}));
    setFocus('question');
    return;
  }
  if (act.kind === 'later' && act.foldId) {
    const id = act.foldId;
    setScene(prev => ({...prev, folds: {...prev.folds, [id]: false}}));
    setEditingCustom(false); setFocus('input');
    return;
  }
  if (act.kind === 'confirm_permission') {
    if (event.x >= clickedRow.gutterCols + 12 && act.foldId) {
      const id = act.foldId;
      setScene(prev => ({...prev, folds: {...prev.folds, [id]: false}}));
      setFocus('input');
    } else {
      confirmScenePermission();
    }
    return;
  }
  if (act.kind === 'select_style' && (act.value === 'minimal' || act.value === 'editorial' || act.value === 'custom')) {
    const val = act.value;
    setScene(prev => ({...prev, choice: val, customError: false}));
    setEditingCustom(val === 'custom');
    setFocus('question');
    return;
  }
  if (act.kind === 'focus_custom') {
    setScene(prev => ({...prev, choice: 'custom', customError: false}));
    setEditingCustom(true);
    setFocus('question');
    return;
  }
  if (act.kind === 'confirm_style') {
    if (event.x >= clickedRow.gutterCols + 12 && act.foldId) {
      const id = act.foldId;
      setScene(prev => ({...prev, folds: {...prev.folds, [id]: false}}));
      setEditingCustom(false);
      setFocus('input');
    } else {
      confirmSceneStyle();
    }
    return;
  }
}
