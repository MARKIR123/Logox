// The keyboard router: one `useInput` subscription that maps every key to the composer, command menu, question and approval
// drafts, card focus, window switching, scrolling, steering and the two-level Esc stop. It reads `App` state through the
// per-render `ShellContext` and calls back into `App`'s setters; the branch order below is the original priority order.
import {messageFrame} from '../../runtime/message-frame.js';
import {RowDocument} from '../timeline/row-document.js';
import {demoActorFoldId, demoQuestionFoldId, demoSampleFoldIds, isFoldRow} from '../timeline/fold-id.js';
import {perf} from '../../runtime/perf.js';
import {useState, useRef} from 'react';
import {useInput} from 'ink';
import {DIRECTOR_ID, isDirector} from '../../runtime/director-id.js';
import {inputKind} from '../../runtime/provenance.js';
import {ESC_STOP_WINDOW_MS, actorsStoppedNotice, canRecallInput, actorsWorkingNotice, logoxStoppedNotice, roundScope, workingNames} from '../../runtime/round-scope.js';
import {defaultSceneFoldOpen, isFoldOpen} from '../../demo/scene.js';
import type {ActorId} from '../../actors/ensemble.js';
import {uiSettings} from '../../config/ui-settings.js';
import {approvalModel, optionIndex} from '../interactions/approval-view.js';
import {moveApproval} from '../interactions/answer-actions.js';
import {approvalSheet} from '../interactions/approval-shell.js';
import {questionDockTabsShown} from '../interactions/question-dock.js';
import {questionTabNavigation} from '../interactions/tab-bar.js';
import {reduceResponse} from '../interactions/response-draft.js';
import {completionQuery} from '../commands/completion.js';
import {copyToClipboard, pasteClipboard} from '../terminal/clipboard.js';
import type {SceneRow} from '../timeline/scene.js';
import {stageFoldAt, stageFoldOpen} from '../timeline/stage.js';
import {imagePathAt} from '../timeline/image-thumb.js';
import {activateImage, applyTitle, inspectTool} from '../timeline/timeline-click.js';
import {draftSelection, emptyDraft, erase, insert, move, moveToLineEdge, moveVertical, moveWord, navigateDraft, removeDraftSelection, selectedText} from './editor.js';
import type {ShellContext} from './shell-context.js';
import {scrolledUp} from '../timeline/timeline-overlay.js';


const foldableDemoCards: readonly {id: string; owner?: ActorId}[] = [
  {id: demoSampleFoldIds.thinking},
  {id: demoSampleFoldIds.tool},
  {id: demoActorFoldId('aletheia'), owner: 'aletheia'},
  {id: demoSampleFoldIds.aletheiaReads},
  {id: demoActorFoldId('techne'), owner: 'techne'},
  {id: demoActorFoldId('kalon'), owner: 'kalon'},
  {id: demoSampleFoldIds.memory},
];

/**
 * Returns true while the docked form's tab bar owns the keyboard: its renderer draws the `❯ ` cursor on the active tab
 * from it. `barFocus` holds the request id the bar belongs to, so a new request never inherits a stale focus.
 */
export function useQuestionNav(owner: string | undefined, focused: boolean) {
  const barFocus = useRef('');
  const [barOwner, setBarOwner] = useState('');
  const focusBar = (requestId: string) => {if (barFocus.current === requestId) return; barFocus.current = requestId; setBarOwner(requestId);};
  return {barFocus, focusBar, tabFocused: !!barOwner && barOwner === owner && focused, blurTabs: () => focusBar('')};
}

export function useKeyboard(ctx: ShellContext, {barFocus, focusBar}: ReturnType<typeof useQuestionNav>) {
  useInput((input, key) => {
    if (perf.active) perf.recordRender('input_key', 0);
    const {query, focus, close, scroll, activeDraft, activities, activity, actorNameOf, cancelledInputs, cardCursor, changeResponse, choosePermission, clearSelection,
      closing, commitAnswer, complete, composerExpanded, confirmScenePermission, confirmSceneStyle, currentView, demoScene, detailMax,
      draft, latestDrafts, edit, editableComposer, editingCustom, escArmedUntil, exitDeadline, flash, focusedStop, foldActivityId, freeAnswer,
      historyFor, inlineRequest, inputColumns, inputLayout, interrupt, loginFolded, loginState, menuHeight, messageRows, moveSuggestion,
      notice, onCancel, pending, plane, questionPanel, request, response, roles, scene, selection, sendSceneInput, sessionId, setAnchor,
      setCardCursor, setCompletion, setDetailOffset, setDraft, setEditingCustom, setExpanded, setFocus, setFocusedStop, setNotice,
      setScene, setSelectedActivityId, setSelectedRequestId, snapshot, stage, steerInput, stopActor, store, suggestionIndex,
      suggestions, surface, switchView, timelineHeight, theater, planSidebar, anchors, composerBlurred, setComposerBlurred, keepTimeline,
      width, questionHeight} = ctx;
    plane?.noteInput();
    // A docked tab bar owns the keyboard only while its own form is the focused one.
    if (barFocus.current && (focus !== 'question' || questionPanel?.requestId !== barFocus.current)) focusBar('');
    if (key.eventType === 'release' || ctx.echoes?.active) return;
    if (ctx.messageActions?.key(ctx, input, key)) return;
    if (closing) {
      if (key.ctrl && input === 'c' && key.eventType !== 'repeat') interrupt();
      return;
    }
    if (key.escape && theater.cancelDrag()) {
      ctx.setHoveredStageActor(null);
      ctx.presentReading();
      return;
    }
    if (!key.escape) escArmedUntil.current = 0; // Any other key ends the second-Esc window.
    // A blurred composer wakes on Esc, on a printable key, Backspace/Delete, or Enter with a draft (the key itself still does its normal work).
    if (composerBlurred && (key.escape || input.length > 0 && !key.ctrl && !key.meta && !key.return && !key.tab && !key.escape || key.backspace || key.delete || key.return && draft.text)) setComposerBlurred(false);
    if (composerExpanded) {
      if (!(key.ctrl && input === 'c')) exitDeadline.current = 0;
      return;
    }
    if (surface?.kind === 'result') {
      if (key.ctrl && input === 'd') close();
      return;
    }
    if (key.ctrl && input === 'c') {interrupt(); return;}
    if (key.ctrl && input === 'd') {close(); return;}
    exitDeadline.current = 0; if (notice) setNotice('');
    if (loginState && (!loginFolded || key.ctrl && input === 'k' || key.escape)) return;
    if (surface) return;
    if (ctx.echoes?.available && (key.ctrl || key.meta) && input === 'f') {ctx.echoes.open(); return;}
    if (ctx.echoes?.canQuote && key.meta && input === 'q') {ctx.echoes.quote(); return;}
    if (stage && !demoScene && key.ctrl && input === 'r') {
      if (ctx.openWorkspaceBrowser) void ctx.openWorkspaceBrowser().catch(error => flash(String(error), 2500, 'error'));
      else sendSceneInput('/resume');
      return;
    }
    if (key.ctrl && input === 'y' && theater.canToggle) {theater.setFull(!theater.full); return;}
    if (key.escape && theater.full && theater.rows) {theater.setFull(false); return;}
    // Ctrl+B: the plan sidebar (show and focus; again to hide). While it has the keyboard it takes arrows, Enter, Esc and paging first.
    if (key.ctrl && input === 'b') {planSidebar.shortcut(); return;}
    if (planSidebar.keyboardOwner && planSidebar.handleKey(input, key)) return;
    if (ctx.handleInboxKey(key)) return;
    if (key.ctrl && input === 't') {steerInput(); return;}
    if (key.meta && input === 't' && !draft.text) {ctx.toggleNewestPending(); return;}
    if (editableComposer && key.ctrl && input === 'a') {edit(current => ({...move(current, Infinity), anchor: 0})); return;}
    // Ctrl+V / Alt+V reads the clipboard itself: a screenshot becomes an `[Image #N]` tag that sends the image with the message, copied files
    // insert their paths. (Windows Terminal keeps Ctrl+V for its own paste, so Alt+V is the sure key there.)
    if (editableComposer && input === 'v' && (key.ctrl || key.meta) && !key.shift) {
      pasteClipboard(ctx.imageDir, (text, attachments) => edit(current => insert(current, text, attachments)), (text, tone) => flash(text, 2500, tone));
      return;
    }
    if (editableComposer && key.ctrl && input === 'x') {
      const text = selectedText(activeDraft);
      if (text && copyToClipboard(ctx, text)) edit(removeDraftSelection);
      return;
    }
    if (editableComposer && key.ctrl && ['u', 'k', 'w'].includes(input)) {
      edit(current => {
        if (draftSelection(current)) return removeDraftSelection(current);
        const edge = input === 'w' ? moveWord(current, -1).cursor : moveToLineEdge(current, input === 'k', inputColumns).cursor;
        return removeDraftSelection({...current, anchor: edge});
      }); return;
    }
    if (key.escape && editableComposer && draftSelection(activeDraft)) {edit(current => move(current, 0)); return;}
    if (menuHeight && !key.ctrl && !key.meta && !key.shift) {
      if (key.upArrow || key.downArrow) {
        moveSuggestion(key.upArrow ? -1 : 1);
        return;
      }
      if (key.escape) {setCompletion({query, selected: suggestionIndex, dismissed: true}); return;}
      if (key.tab || key.return) {
        const selected = suggestions[suggestionIndex];
        if (selected) complete(selected, key.return);
        return;
      }
    }
    if (key.tab) {
      if (!demoScene && !key.shift && focus === 'question' && request?.kind === 'permission' && !ctx.approvalExplicit) {
        ctx.focusRequest(request);
        return;
      }
      if (stage) {
        const liveRows = messageRows instanceof RowDocument
          ? messageRows.blocks.flatMap((block, index) => block.live ? messageRows.blockRows(index) : [])
          : messageRows;
        const stops = [...new Set(liveRows.flatMap(row => (row as SceneRow).controls?.filter(item => !item.disabled).flatMap(item => item.action.foldId ? [item.action.foldId] : []) ?? []))];
        const targets = ['input', ...pending.map(item => 'question:' + item.requestId), ...stops.map(id => 'stop:' + id), ...(pending.length || stops.length ? [] : ['timeline']), ...(planSidebar.docked ? ['plan'] : [])];
        const current = focus === 'stop' ? 'stop:' + focusedStop : focus === 'question' ? 'question:' + request?.requestId : focus === 'plan' ? 'plan' : composerBlurred ? 'timeline' : 'input';
        const selected = targets[(Math.max(0, targets.indexOf(current)) + targets.length + (key.shift ? -1 : 1)) % targets.length]!;
        if (selected === 'input') {if (focus === 'question' && request?.kind === 'permission') ctx.deferApproval(); setComposerBlurred(false); setFocus('input'); return;}
        if (selected === 'timeline') {keepTimeline.current = focus !== 'input'; setComposerBlurred(true); setFocus('input'); return;}
        if (selected === 'plan') {setFocus('plan'); return;}
        const kind = selected.startsWith('stop:') ? 'stop' : 'question', id = selected.slice(kind.length + 1);
        if (kind === 'stop') {
          setFocus(kind);
          setFocusedStop(id);
          const index = messageRows.findIndex(row => (row as SceneRow).controls?.some(item => item.action.foldId === id));
          if (index >= 0) setAnchor({messageId: '__top__', line: Math.max(0, index - 1)});
        } else {
          const target = pending.find(item => item.requestId === id);
          if (target) ctx.focusRequest(target);
          else {setFocus('question'); setSelectedRequestId(id);}
        }
        return;
      }
      if (stage && request) {
        if (focus === 'question') {setFocus('input'); return;}
        setFocus('question');
        setScene(prev => ({...prev, folds: {...prev.folds, [request.activityId]: true, [request.requestId]: true}}));
        const index = messageRows.findIndex(row => row.messageId === request.requestId);
        if (index >= 0) setAnchor({messageId: '__top__', line: Math.max(0, index - 1)});
        return;
      }
      if (demoScene && request) {
        setEditingCustom(false);
        if (focus === 'question') {setFocus('input'); return;}
        setFocus('question');
        if (inlineRequest) {
          const id = isDirector(currentView) ? demoActorFoldId(request.ownerId) : demoQuestionFoldId(request.ownerId);
          setScene(prev => ({...prev, folds: {...prev.folds, [id]: true}}));
          const index = messageRows.findIndex(row => isFoldRow(row.messageId, id));
          if (index >= 0) setAnchor({messageId: '__top__', line: Math.max(0, index - 1)});
        }
        return;
      }
      if (request) {
        if (focus === 'question') {if (request.kind === 'permission') ctx.deferApproval(); setFocus('input');}
        else ctx.focusRequest(request);
        return;
      }
    }
    if (key.ctrl && input === 'p' && pending.length) {
      const next = pending[(pending.findIndex(item => item.requestId === request?.requestId) + 1) % pending.length];
      if (next) ctx.focusRequest(next);
      return;
    }
    if (stage && key.meta && input === 'g' && focus === 'input' && !editingCustom) {
      inspectTool(ctx, stageFoldAt(messageRows, ctx.selectedFold.current, cardCursor));
      return;
    }
    if (stage && key.ctrl && (input === 'n' || input === 'o')) {
      const id = stageFoldAt(messageRows, ctx.selectedFold.current, cardCursor, input === 'n');
      if (input === 'n') {
        setComposerBlurred(true);
        ctx.selectedFold.current = id;
        setSelectedActivityId(foldActivityId(id));
      } else {
        if (!id) return;
        const block = messageRows instanceof RowDocument ? messageRows.blockFor(id) : undefined;
        const rows = messageRows instanceof RowDocument ? block === undefined ? [] : messageRows.blockRows(block) : messageRows as readonly SceneRow[];
        const image = imagePathAt(rows, id);
        const action = rows.find(row => row.action?.foldId === id)?.action;
        if (image) activateImage(ctx, image);
        else if (action?.kind === 'apply_title' && action.value) applyTitle(ctx, action.value);
        else if (action?.kind === 'open_plan_task' && action.value) ctx.surfaces?.openPlanTask(action.value);
        else setScene(prev => ({...prev, folds: {...prev.folds, [id]: !stageFoldOpen(snapshot, id, prev.folds, action?.expanded)}}));
      }
      return;
    }
    if (key.ctrl && input === 'n') {
      setComposerBlurred(true);
      if (demoScene) {
        setCardCursor(c => (c + 1) % foldableDemoCards.length);
        return;
      }
      if (activities.length) {
        const next = activities[(activities.findIndex(item => item.activityId === activity?.activityId) + 1) % activities.length];
        if (next) setSelectedActivityId(next.activityId);
      }
      return;
    }
    if (key.ctrl && input === 'o') {
      if (demoScene) {
        const id = foldableDemoCards[cardCursor]!.id;
        setScene(prev => {
          const defaultOpen = defaultSceneFoldOpen(scene, id);
          return {...prev, folds: {...prev.folds, [id]: !isFoldOpen(prev, id, defaultOpen)}};
        });
        return;
      }
      setExpanded(value => !value);
      return;
    }
    if (key.ctrl && input === 'g') {
      if (stage) {const order = Object.keys(roles); switchView(order[(order.indexOf(currentView) + 1) % order.length] ?? DIRECTOR_ID); return;}
      if (demoScene) {
        const order: ActorId[] = ['logox', 'aletheia', 'techne', 'kalon'];
        const next = order[(order.indexOf(scene.view) + 1) % order.length]!;
        switchView(next);
        return;
      }
      const target = activity && Object.hasOwn(roles, activity.ownerId) && !isDirector(activity.ownerId)
        ? activity.ownerId as ActorId
        : isDirector(currentView) ? 'kalon' : DIRECTOR_ID;
      switchView(target);
      return;
    }
    if (!demoScene && focus === 'question' && request?.kind === 'permission' && response) {
      if (key.eventType === 'repeat' && key.return) return;
      if (response.noting) {
        if (key.escape) {changeResponse(current => ({...current, noting: false, error: ''})); return;}
        if (key.return && !key.shift && !key.meta) {choosePermission(request, 'deny', response.text); return;}
      } else {
        const pendingPermissions = pending.filter(item => item.kind === 'permission');
        if ((key.leftArrow || key.rightArrow) && pendingPermissions.length > 1) {
          const at = Math.max(0, pendingPermissions.findIndex(item => item.requestId === request.requestId));
          const next = pendingPermissions[(at + (key.leftArrow ? -1 : 1) + pendingPermissions.length) % pendingPermissions.length]!;
          ctx.focusRequest(next);
          return;
        }
        if (ctx.approvalExplicit && !key.ctrl && !key.meta && input.length === 1) {
          const at = optionIndex(approvalModel(request, actorNameOf(request)), input.toLowerCase());
          const option = approvalModel(request, actorNameOf(request)).options[at];
          if (option) {if (key.eventType !== 'repeat') choosePermission(request, option.id); return;}
        }
      }
    }
    if (key.ctrl && input === 'x' && focus === 'question' && request) {
      store.interactions.cancel(request.requestId); setFocus('input'); return;
    }
    if (key.escape) {
      if (!demoScene && focus === 'question' && request?.kind === 'permission') {
        ctx.deferApproval();
        if (stage && approvalSheet()) setScene(prev => ({...prev, folds: {...prev.folds, [request.requestId]: false}}));
        setFocus('input');
        return;
      }
      if (stage && focus === 'question' && request) {setScene(prev => ({...prev, folds: {...prev.folds, [request.activityId]: false, [request.requestId]: false}})); setFocus('input'); return;}
      if (editingCustom) { setEditingCustom(false); setFocus('input'); return; }
      if (demoScene && focus === 'question') {
        setScene(prev => ({
          ...prev,
          folds: {
            ...prev.folds,
            ...(request?.kind === 'permission' ? {[demoActorFoldId('techne')]: false, [demoQuestionFoldId('techne')]: false} : {[demoActorFoldId('kalon')]: false, [demoQuestionFoldId('kalon')]: false}),
          },
        }));
        setFocus('input');
        return;
      }
      if (focus === 'question') { setFocus('input'); return; }
      if (!isDirector(currentView)) { switchView(DIRECTOR_ID); return; }
      if (focus === 'stop') {setFocus('input'); return;}
      if (selection) { clearSelection(); return; }
      const scope = roundScope(snapshot.activities, sessionId);
      const nameOf = (ownerId: string) => roles[ownerId]?.name ?? ownerId;
      const running = scope.director && !cancelledInputs.current.has(scope.director.activityId) ? scope.director : undefined;
      const others = scope.actors.filter(item => !cancelledInputs.current.has(item.activityId));
      const names = workingNames(others, nameOf);
      const armed = escArmedUntil.current > Date.now();
      escArmedUntil.current = 0;
      if (running) {
        // First Esc: only the Logox round. Its companions keep going; the notice says so and arms the second Esc.
        const messages = messageFrame(snapshot).forActivity(running.activityId);
        const original = messages.findLast(message => message.sessionId === sessionId && message.activityId === running.activityId &&
          message.role === 'user' && inputKind(message) === 'human' && message.source !== 'steered');
        // Check the updater's draft, not the render's: typing and Esc can be batched.
        // Bumping the revision also protects it from a pending submission acknowledgment.
        const recall = original !== undefined && canRecallInput(messages, original, Date.now());
        const currentDraftText = (latestDrafts.current[currentView] ?? draft).text;
        const willRecall = recall && !currentDraftText;
        cancelledInputs.current.add(running.activityId);
        onCancel(running.activityId, willRecall ? {recall: true} : undefined);
        if (others.length) escArmedUntil.current = Date.now() + ESC_STOP_WINDOW_MS;
        setDraft(current => recall && !current.text ? insert(emptyDraft, original!.text, original!.attachments) : current);
        if (others.length) flash(logoxStoppedNotice(names), ESC_STOP_WINDOW_MS, 'warning');
        else if (recall && currentDraftText) flash('■ Logox stopped · your current draft was kept; use Up for earlier input', 3500, 'warning');
        else flash(logoxStoppedNotice([]), 2000, 'warning');
        if (recall) setCompletion({query: '', selected: 0, dismissed: true});
      } else if (others.length && armed) {
        // Second Esc inside the window: everything Logox's work still has running or queued, with the user reason.
        for (const item of others) {cancelledInputs.current.add(item.activityId); onCancel(item.activityId);}
        flash(actorsStoppedNotice(names), 3500, 'warning');
      } else if (others.length) {
        escArmedUntil.current = Date.now() + ESC_STOP_WINDOW_MS;
        flash(actorsWorkingNotice(names), ESC_STOP_WINDOW_MS, 'warning');
      }
      return;
    }
    if (key.ctrl && (key.upArrow || key.downArrow) && request) {
      setDetailOffset(value => Math.max(0, Math.min(detailMax, value + (key.upArrow ? -2 : 2)))); return;
    }
    if (key.pageUp || key.pageDown) { scroll((key.pageUp ? -1 : 1) * Math.max(1, timelineHeight - 1)); return; }
    if (key.ctrl && input === 'e') { setAnchor(null); return; }
    if (ctx.startKeys && editableComposer && focus === 'input' && !editingCustom && !menuHeight && !draft.text && !key.ctrl && !key.shift && !key.meta && (key.upArrow || key.downArrow || key.return)) {
      if (!key.return) ctx.startKeys.move(key.upArrow ? -1 : 1);
      else if (key.eventType !== 'repeat') ctx.startKeys.open();
      return;
    }
    // The timeline is the focused region: arrows and Home/End move the reading position (typing, paste and a click on the composer wake the composer instead).
    if (composerBlurred && focus === 'input' && !editingCustom && !menuHeight && !key.ctrl && !key.meta && !key.shift && (key.upArrow || key.downArrow || key.home || key.end)) {
      if (key.upArrow || key.downArrow) scroll(key.upArrow ? -1 : 1);
      else setAnchor(key.home ? {messageId: '__top__', line: 0} : null);
      return;
    }
    // Scrolled up with nothing typed: End or Enter (the jump pill's keys) return to the latest output; with a draft both stay the composer's.
    if (editableComposer && focus === 'input' && !editingCustom && !menuHeight && !draft.text && (key.end && !key.ctrl && !key.shift || key.return && !key.ctrl && !key.shift && !key.meta)
      && scrolledUp(messageRows, timelineHeight, anchors.current[currentView] ?? null)) { setAnchor(null); return; }
    if ((key.upArrow || key.downArrow) && editableComposer) {
      const direction = key.upArrow ? -1 : 1;
      const atEdge = direction < 0 ? inputLayout.cursorRow === 0 : inputLayout.cursorRow === inputLayout.lines.length - 1;
      if (!editingCustom && focus === 'input' && !key.shift && !key.ctrl && !key.meta && atEdge) {
        const next = historyFor(currentView).browse(draft, direction);
        edit(() => next);
        const nextQuery = completionQuery(next, currentView);
        setCompletion({query: nextQuery, selected: 0, dismissed: true});
        return;
      }
      const next = navigateDraft(activeDraft, current => moveVertical(current, direction, inputColumns), Boolean(key.shift));
      if (!freeAnswer || next.cursor !== activeDraft.cursor) { edit(() => next); return; }
    }
    if (demoScene && inlineRequest && focus === 'question' && (key.upArrow || key.downArrow)) {
      if (request?.kind === 'permission') {
        setScene(prev => ({...prev, permissionChoice: prev.permissionChoice === 'allow' ? 'deny' : 'allow'}));
        setFocus('question');
        return;
      }
      if (request?.kind === 'question') {
        const order: Array<'minimal' | 'editorial' | 'custom'> = ['minimal', 'editorial', 'custom'];
        const next = order[(order.indexOf(scene.choice) + (key.upArrow ? 2 : 1)) % 3]!;
        setScene(prev => ({...prev, choice: next, customError: false}));
        setEditingCustom(next === 'custom');
        setFocus('question');
        return;
      }
    }
    // The docked form's tab bar is a focus stop only while the box is tall enough to draw it: ↑ on the question's first
    // row reaches it, ↓ or Enter returns to the content, and ← / → change question (or the review page) only there. Any
    // other key leaves it, so typing, Tab, Enter and Esc keep their meaning and ← / → never step pages mid-edit.
    if (questionPanel && response && focus === 'question') {
      const barShown = ctx.questionTabsShown ?? questionDockTabsShown(questionPanel, response, width, questionHeight);
      const step = barShown ? questionTabNavigation(key, barFocus.current === questionPanel.requestId, response.selected === 0) : undefined;
      if (step === 'tabs') {focusBar(questionPanel.requestId); return;}
      if (step === 'body') {focusBar(''); return;}
      if (step === 'stay') return;
      if (step === 'prev') {
        if (response.review || response.questionIndex > 0) changeResponse(current => reduceResponse(questionPanel, current, {kind: 'back'}));
        return;
      }
      if (step === 'next') {
        // The bar's last tab is Submit: stepping past the last question opens the review page.
        if (response.review) return;
        const index = response.questionIndex + 1;
        changeResponse(current => reduceResponse(questionPanel, current, {kind: 'jump', index}));
        return;
      }
      if (barFocus.current === questionPanel.requestId) focusBar('');
      // Only a typed answer has a caret: on an option row (or the review page) ← / → move nothing, so they never
      // pull the selection onto the input row either.
      if ((key.leftArrow || key.rightArrow) && !freeAnswer) return;
    }
    if ((!inlineRequest || stage) && focus === 'question' && request && response && (key.upArrow || key.downArrow)) {
      const delta = key.upArrow ? -1 : 1;
      if (request.kind === 'permission') moveApproval(ctx, request, delta);
      else changeResponse(current => reduceResponse(request, current, {kind: 'move', delta}));
      return;
    }
    if (questionPanel && focus === 'question' && response && input === ' ' && !key.ctrl && !key.meta
      && questionPanel.questions[response.questionIndex]?.multiSelect) {
      changeResponse(current => reduceResponse(questionPanel, current, {kind: 'select', index: current.selected}));
      return;
    }
    // `Enter key: newline` (settings): Enter inserts a newline in the composer; Ctrl+Enter (terminals that report it) or Ctrl+S sends.
    const newlineMode = uiSettings().enterKey === 'newline' && stage && !demoScene && focus === 'input' && !editingCustom;
    if (newlineMode && key.ctrl && input === 's') {if (draft.text.trim()) sendSceneInput(); return;}
    if (key.ctrl && input === 'j') { edit(current => insert(current, '\n')); return; }
    if (key.return) {
      if (focus === 'stop') {stopActor(focusedStop); setFocus('input'); return;}
      if (key.shift || key.meta) { edit(current => insert(current, '\n')); return; }
      if (newlineMode) {
        if (!key.ctrl) edit(current => insert(current, '\n'));
        else if (draft.text.trim()) sendSceneInput();
        return;
      }
      if (demoScene && key.ctrl) {
        const owner = foldableDemoCards[cardCursor]?.owner;
        if (owner) switchView(owner);
        return;
      }
      if (demoScene) {
        if (editingCustom || focus === 'question') {
          if (inlineRequest && request?.kind === 'permission') confirmScenePermission();
          else if (inlineRequest && request?.kind === 'question') confirmSceneStyle();
          else commitAnswer();
          return;
        }
        if (draft.text.trim()) {
          sendSceneInput();
          return;
        }
        if (inlineRequest && request?.kind === 'permission') {confirmScenePermission(); return;}
        if (inlineRequest && request?.kind === 'question') {confirmSceneStyle(); return;}
        return;
      }
      if (stage && key.ctrl) {
        const targetId = foldActivityId(stageFoldAt(messageRows, ctx.selectedFold.current, cardCursor));
        const selected = activities.find(item => item.activityId === targetId);
        if (selected && Object.hasOwn(roles, selected.ownerId) && !isDirector(selected.ownerId)) switchView(selected.ownerId as ActorId);
        return;
      }
      if (key.ctrl && activity && Object.hasOwn(roles, activity.ownerId) && !isDirector(activity.ownerId)) {
        switchView(activity.ownerId as ActorId);
        return;
      }
      if (stage && focus === 'input') {sendSceneInput(); return;}
      if (focus === 'question') commitAnswer();
      else if (draft.text.trim()) sendSceneInput();
      return;
    }
    if (key.backspace) { edit(current => erase(current, true)); return; }
    if (key.delete) { edit(current => erase(current, false)); return; }
    if (key.leftArrow || key.rightArrow) {
      const direction = key.leftArrow ? -1 : 1;
      edit(current => navigateDraft(current, value => {
        const range = draftSelection(value);
        if (!key.shift && range) return move(value, (direction < 0 ? range.start : range.end) - value.cursor);
        return key.ctrl || key.meta ? moveWord(value, direction) : move(value, direction);
      }, Boolean(key.shift))); return;
    }
    if (key.home || key.end) { edit(current => navigateDraft(current, value => key.ctrl ? move(value, key.home ? -Infinity : Infinity) : moveToLineEdge(value, Boolean(key.end), inputColumns), Boolean(key.shift))); return; }
    if (!key.ctrl && !key.meta && input) edit(current => insert(current, input));
  });
}
