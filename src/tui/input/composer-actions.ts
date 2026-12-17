import type {PendingControl} from './pending-list.js';
// What the composer does with its draft: submit it (queue or steer), complete a slash command, route an edit to the right
// draft (custom answer, approval note, question answer or the composer itself), and the pending-message controls (Send now,
// the `×` take-back, Ctrl+T steering). Closures over `App` state, rebuilt every render exactly as the inline versions were.
import {useRef} from 'react';
import {localCommand} from '../../runtime/session-query.js';
import {isDirector} from '../../runtime/director-id.js';
import {leadingActorMention} from '../../runtime/actor-mention.js';
import type {Activity, Interaction, PendingInput} from '../../runtime/contracts.js';
import type {SubmitDelivery} from '../../application.js';
import type {DemoSceneUi} from '../../demo/scene.js';
import {applyCommandSuggestion, completionQuery, type CommandSuggestion} from '../commands/completion.js';
import {reduceResponse, type ResponseDraft} from '../interactions/response-draft.js';
import type {NoticeTone} from '../status/notification-line.js';
import {emptyDraft, insert, type Draft, type InputHistory} from './editor.js';
import type {FocusTarget, Setter} from './shell-context.js';

type MutableRef<T> = {current: T};
export interface ComposerDeps {
  draft: Draft;
  activities: readonly Activity[];
  currentView: string;
  stage: boolean;
  demoScene: boolean;
  switchWindow(owner: string): void;
  onSubmit(text: string, source?: string, delivery?: SubmitDelivery): Promise<void>;
  onDraft: (() => void) | undefined;
  onSendPending: ((id: string) => Promise<void> | void) | undefined;
  onDiscardPending: ((id: string) => string | undefined) | undefined;
  setComposerMode: Setter<{sessionId: string; ownerId: string; scrollOffset: number | null} | null>;
  setNotice(text: string, tone?: NoticeTone): void;
  flash(text: string, duration?: number, tone?: NoticeTone): void;
  draftRevisions: MutableRef<Map<string, number>>;
  historyFor(ownerId: string): InputHistory;
  setDrafts: Setter<Record<string, Draft>>;
  resetAnchor(view: string): void;
  setDraft(fn: (current: Draft) => Draft): void;
  setCompletion: Setter<{query: string; selected: number; dismissed: boolean}>;
  completion: {query: string; selected: number; dismissed: boolean};
  editingCustom: boolean;
  setCustomDraft: Setter<Draft>;
  setScene: Setter<DemoSceneUi>;
  focus: FocusTarget;
  setFocus: Setter<FocusTarget>;
  request: Interaction | undefined;
  response: ResponseDraft | undefined;
  changeResponse(update: (current: ResponseDraft) => ResponseDraft): void;
  deferApproval(requestId?: string): void;
  inlineRequest: unknown;
  setPendingHover: Setter<{id: string; control: PendingControl} | null>;
  pendingAll: readonly PendingInput[];
  steerTarget: Activity | undefined;
  selectedActivityId: string;
}

export function useComposerActions({draft, activities, currentView, stage, demoScene, switchWindow, onSubmit, onDraft, onSendPending, onDiscardPending, setComposerMode, setNotice, flash,
  draftRevisions, historyFor, setDrafts, resetAnchor, setDraft, setCompletion, completion, editingCustom, setCustomDraft, setScene, focus, setFocus, request, response,
  changeResponse, deferApproval, inlineRequest, setPendingHover, pendingAll, steerTarget, selectedActivityId}: ComposerDeps) {
  const submitting = useRef(new Set<string>());
  const sendSceneInput = (input: Draft | string = draft, delivery: SubmitDelivery = {mode: 'queue'}) => {
    const {text, attachments} = typeof input === 'string' ? {text: input, attachments: undefined} : input;
    const origin = currentView;
    // A long operation (e.g. /compact) owns its submission, not the entire window.
    const local = localCommand(text);
    const slot = JSON.stringify([origin, local?.kind === 'query' ? local.query : local?.kind]);
    if (!text.trim() || submitting.current.has(slot)) return;
    submitting.current.add(slot);
    setComposerMode(null);
    setNotice('');
    const source = delivery.mode === 'steer' ? activities.find(item => item.activityId === delivery.activityId)?.ownerId ?? origin : origin;
    const payload = delivery.mode === 'queue' && !stage && !demoScene && !isDirector(source) && !/^[@/]/.test(text) ? `@${source} ${text}` : text;
    const revision = draftRevisions.current.get(origin) ?? 0;
    const history = historyFor(origin);
    const routed = attachments?.map(a => ({...a, start: a.start + payload.length - text.length}));
    void onSubmit(payload, source, routed?.length ? {...delivery, attachments: routed} : delivery).then(() => {
      history.record(text, attachments);
      setDrafts(prev => ({...prev, [origin]: prev[origin]?.text === text && (draftRevisions.current.get(origin) ?? 0) === revision ? emptyDraft : prev[origin] ?? emptyDraft}));
      const trimmed = text.trim();
      const mention = leadingActorMention(trimmed);
      if (demoScene && mention) switchWindow(mention.owner);
      if (!trimmed.startsWith('/') && (!mention || mention.body)) resetAnchor(mention?.owner ?? origin);
    }, error => {flash(error instanceof Error ? error.message : String(error), 3500, 'error');}).finally(() => {submitting.current.delete(slot);});
  };

  const complete = (suggestion: CommandSuggestion, execute: boolean) => {
    if (execute && suggestion.start === 0 && suggestion.label.startsWith('@') && draft.text.toLowerCase() === suggestion.label) {
      setCompletion({query: '', selected: 0, dismissed: false});
      sendSceneInput();
      return;
    }
    const next = applyCommandSuggestion(draft, suggestion);
    setDraft(() => next);
    onDraft?.();
    setCompletion({query: completionQuery(next, currentView), selected: 0,
      dismissed: suggestion.kind === 'argument' || !next.text.endsWith(' ')});
    if (execute && suggestion.execute) sendSceneInput(next);
  };

  const edit = (fn: (current: Draft) => Draft) => {
    if (editingCustom) {
      setCustomDraft(prev => {
        const next = fn(prev);
        setScene(s => ({...s, choice: 'custom', custom: next.text.slice(0, 500), customError: false}));
        return next;
      });
      return;
    }
    if (!demoScene && focus === 'question' && request?.kind === 'permission' && response?.noting) {
      changeResponse(current => {
        const editor = fn(current.editor);
        return {...current, editor, text: editor.text.replace(/[\r\n]+/g, ' ').slice(0, 500)};
      });
    } else if ((!inlineRequest || stage) && focus === 'question' && request?.kind === 'question' && response) {
      changeResponse(current => {
        const editor = fn(current.editor);
        return reduceResponse(request, {...current, editor, text: editor.text}, {kind: 'text', text: editor.text});
      });
    } else {
      if (focus === 'question' && request?.kind === 'permission') deferApproval();
      setFocus('input');
      if (completion.query) setCompletion({query: '', selected: 0, dismissed: false});
      setDraft(fn);
      onDraft?.();
    }
  };
  const sendPending = (id: string) => {
    setPendingHover(null);
    void Promise.resolve(onSendPending?.(id)).catch(error => flash(error instanceof Error ? error.message : String(error), 3500, 'error'));
  };
  /** Withdraw only into an empty composer. Never paste into a question, or concatenate unrelated prompts. */
  const takePendingBack = (id: string) => {
    setPendingHover(null);
    const item = pendingAll.find(entry => entry.id === id);
    if (!item) return;
    if (draft.text) {flash('Clear the draft before editing a queued message.', 3500, 'warning'); return;}
    if (editingCustom || focus === 'question') {flash('Return to the composer to edit a queued message.', 3500, 'warning'); return;}
    const text = onDiscardPending?.(id);
    if (text === undefined) return;
    const prefix = item.ownerId === currentView && !/^[@/]/.test(text.trim()) ? '' : '@' + item.ownerId + ' ';
    edit(() => insert(insert(emptyDraft, prefix), text, item.attachments));
  };
  const steerInput = () => {
    if (focus !== 'input' || editingCustom) return;
    if (!draft.text.trim()) {
      // Nothing typed: Ctrl+T sends the newest pending message of this window now.
      const newest = pendingAll[pendingAll.length - 1];
      if (newest) sendPending(newest.id);
      return;
    }
    if (/^[@/]/.test(draft.text.trim())) {flash('Steering cannot execute commands or actor-routing syntax. Use Queue instead.', 3500, 'warning'); return;}
    if (!steerTarget) {flash(selectedActivityId ? 'The selected task is no longer active. The draft was retained.' : 'Select an active task with Ctrl+N before steering.'); return;}
    sendSceneInput(draft, {mode: 'steer', activityId: steerTarget.activityId});
  };
  return {sendSceneInput, complete, edit, sendPending, takePendingBack, steerInput};
}
