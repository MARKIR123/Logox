import {isDirector} from '../runtime/director-id.js';
import {useSyncExternalStore} from 'react';
import type {createApplication} from '../application.js';
import {App} from './app.js';

export function ApplicationStage({application, registerInterrupt}: {application: Awaited<ReturnType<typeof createApplication>>; registerInterrupt?: (handler: () => void) => () => void}) {
  const session = useSyncExternalStore(application.subscribeSession, application.getSessionSnapshot);
  useSyncExternalStore(application.subscribeStatus, application.getStatusSnapshot);
  return <App key={session.revision} store={application.store} plans={application.plans} sessionId={session.sessionId} stage
    authentication={application.authentication} surfaces={application.surfaces} notices={application.notices} getCommandContext={application.commandContext}
    getActors={() => application.actors.list()}
    getStatus={application.status} getQueuedCount={owner => application.getInputQueue(isDirector(owner) ? undefined : owner).queued.length} statusbar={application.statusbar} shellJobs={application.shellJobs} {...(registerInterrupt ? {registerInterrupt} : {})}
    onSubmit={application.submit} onSendPending={application.sendPendingNow} mailbox={application.mailbox} onDiscardPending={application.discardPending} onDraft={application.noteDraft} onCancel={application.cancel} onCancelTool={application.cancelTool} onClose={application.close}/>;
}
