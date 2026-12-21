/**
 * Delivery of human input to the ensemble: starting a task, dispatching a prompt (joining the open plan's root), and the
 * pending list of messages that wait for a busy owner. The oldest pending message of an owner is delivered once its round
 * has ended and no earlier human task waits; `Send now` steers one into the running round; discarding returns its text.
 * It owns the settle latch and nothing else; the pending list itself lives in the runtime store.
 */
import type {ImageAttachment} from '../context/images.js';
import {InputRejected} from '../runtime/input-rejected.js';
import {isWorking} from '../runtime/activity-status.js';
import {isDirector} from '../runtime/director-id.js';
import type {DynamicEnsemble} from '../actors/ensemble.js';
import type {RuntimeStore} from '../runtime/store.js';
import type {SystemHistory} from '../store/system-history.js';
import type {Notice, SessionState} from './state.js';

export interface InputDeps {
  session: string; state: SessionState; store: RuntimeStore; ensemble: DynamicEnsemble; /** The root of the open plan, if any (`PlanBoard.openPlanRoot()`): a human message joins it. */ openPlanRoot(): string | undefined; systems: SystemHistory;
  notice: Notice; beforeTask(): Promise<void>;
}

export function createInput(deps: InputDeps) {
  const {session, state, store, ensemble, openPlanRoot, systems, notice, beforeTask} = deps;
  const beginTask = async () => {await beforeTask(); await systems.flush();};
  const dispatchInput = async (owner: string, prompt: string, source: string, attachments?: readonly ImageAttachment[], commandKey?: string) => {
    // A human message joins the open plan (its root, with the authority to continue); with no plan open it starts a new root.
    const rootActivityId = openPlanRoot();
    return ensemble.dispatch(owner, prompt, source, {inputKind: 'human', ...(commandKey ? {commandKey} : {}), ...(attachments?.length ? {attachments} : {}), ...(rootActivityId ? {rootActivityId, grantExecution: true} : {})});
  };
  const ownerIsBusy = (owner: string) => store.getSnapshot().activities.some(item => item.sessionId === session && item.ownerId === owner && isWorking(item.status));
  /** The oldest pending message of an owner is delivered once its round has ended and no earlier human task waits; the rest stay pending until then. */
  let settling = false;
  const settlePending = () => {
    if (settling || state.closed) return;
    const snapshot = store.getSnapshot();
    const next = snapshot.pending.find(item => item.sessionId === session && !item.restored && !ownerIsBusy(item.ownerId) &&
      !snapshot.activities.some(activity => activity.sessionId === session && activity.ownerId === item.ownerId && activity.status === 'queued' && activity.inputKind === 'human'));
    if (!next) return;
    settling = true;
    queueMicrotask(() => {
      settling = false;
      if (state.closed || !store.takePending(next.id)) return;
      dispatchInput(next.ownerId, next.text, isDirector(next.ownerId) ? next.windowId : 'direct', next.attachments, next.commandKey)
        .catch(error => {notice(error instanceof Error ? error.message : String(error), 'command_error', next.windowId);});
    });
  };
  const stopPending = store.subscribeTo(['pending', 'activities'], settlePending);
  settlePending();
  const sendPendingNow = async (pendingId: string): Promise<void> => {
    const item = store.getSnapshot().pending.find(entry => entry.id === pendingId);
    if (!item || state.closed) return;
    const active = ensemble.getActiveTask(item.ownerId);
    if (!active) {
      if (!item.restored) settlePending();
      else if (store.takePending(pendingId)) await dispatchInput(item.ownerId, item.text, isDirector(item.ownerId) ? item.windowId : 'direct', item.attachments, item.commandKey);
      return;
    }
    if (item.commandKey) throw new InputRejected('Commands must start a new turn. Leave this command queued.');
    store.takePending(pendingId);
    if (!await ensemble.injectTaskMessage(item.ownerId, item.text, 'steered', undefined, 'queue',
      {activityId: active.activityId, inputKind: 'human', kind: 'human_steer', attachments: item.attachments})) {
      await dispatchInput(item.ownerId, item.text, isDirector(item.ownerId) ? item.windowId : 'direct', item.attachments);
    }
  };
  /** Takes a pending message back (cancel or edit) and returns its text. */
  const discardPending = (pendingId: string): string | undefined => store.takePending(pendingId)?.text;
  return {beginTask, dispatchInput, ownerIsBusy, sendPendingNow, discardPending, stopPending};
}
export type InputDelivery = ReturnType<typeof createInput>;
