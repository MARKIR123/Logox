import {isDirector} from '../runtime/director-id.js';
import {useSyncExternalStore} from 'react';
import type {createApplication} from '../application.js';
import {InputRejected} from '../runtime/input-rejected.js';
import {App, type SessionViewState} from './app.js';

// A closed or rewound session gets a new store and cannot inherit old drafts.
const views = new WeakMap<object, SessionViewState>();

export function ApplicationStage({application, registerInterrupt}: {application: Awaited<ReturnType<typeof createApplication>>; registerInterrupt?: (handler: () => void) => () => void}) {
  const session = useSyncExternalStore(application.subscribeSession, application.getSessionSnapshot);
  useSyncExternalStore(application.subscribeStatus, application.getStatusSnapshot);
  const waiting = useSyncExternalStore(application.subscribeAttention, application.getBackgroundWaiting);
  const active = application.activeSession();
  let view = views.get(active.store);
  if (application.terminal && !view) {view = {}; views.set(active.store, view);}
  return <App key={session.revision} store={active.store} plans={active.plans} sessionId={session.sessionId} stage
    {...(view ? {savedView: view, backgroundBusy: application.backgroundBusy, backgroundWaiting: waiting} : {})}
    authentication={active.authentication} surfaces={active.surfaces} notices={active.notices} getCommandContext={active.commandContext}
    getActors={() => active.actors.list()}
    getStatus={active.status} getQueuedCount={owner => active.getInputQueue(isDirector(owner) ? undefined : owner).queued.length} statusbar={active.statusbar} shellJobs={active.shellJobs} {...(registerInterrupt ? {registerInterrupt} : {})}
    onSubmit={async (text, owner, delivery) => {
      if (session !== application.getSessionSnapshot()) throw new InputRejected('The session view changed. Submit again.');
      await application.submit(text, owner, delivery);
    }} onSendPending={active.sendPendingNow} mailbox={active.mailbox} onDiscardPending={active.discardPending} onDraft={active.noteDraft} onCancel={active.cancel} onCancelTool={active.cancelTool} onClose={application.close}/>;
}
