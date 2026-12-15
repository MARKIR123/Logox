import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import {useSyncExternalStore} from 'react';
import type {createApplication} from '../application.js';
import {InputRejected} from '../runtime/input-rejected.js';
import {App, type SessionViewState} from './app.js';

// A closed or rewound session gets a new store and cannot inherit old drafts.
const views = new WeakMap<object, SessionViewState>();

/** Ignore only the command currently being submitted, never drafts in other windows. */
function hasTerminalDraft(store: object, submitting?: {owner: string; text: string}): boolean {
  return Object.entries(views.get(store)?.drafts ?? {}).some(([owner, draft]) =>
    draft.text.length > 0 && !(submitting?.owner === owner && submitting.text === draft.text));
}

type Terminal = Awaited<ReturnType<typeof createApplication>>;

/** Only the interactive host can replace a process. Ordinary resource reloads keep their existing path. */
export function withBuildReload(app: Terminal, version: () => string | undefined, replace: () => void): Terminal {
  const boot = version();
  const wrapped: Terminal = Object.create(app);
  let replacing = false, submitting = 0;
  wrapped.submit = async (raw, source, delivery) => {
    if (replacing) throw new InputRejected('Reload in progress.');
    if (raw.trim() === '/reload') {
      const current = version();
      if (!current) throw new InputRejected('Build incomplete. Finish the build before reloading.');
      if (boot !== current) {
        if (delivery?.mode === 'steer') throw new InputRejected('Submit /reload with Enter.');
        const draft = {owner: source ?? DIRECTOR_ID, text: raw};
        if (submitting || !app.canRestart(store => hasTerminalDraft(store, store === app.store ? draft : undefined))) {
          throw new InputRejected('New build pending. Finish tasks, jobs, approvals and unsent drafts in all sessions before reloading.');
        }
        replace();
        replacing = true;
        return;
      }
    }
    submitting++;
    try {await app.submit(raw, source, delivery);} finally {submitting--;}
  };
  return wrapped;
}

export function ApplicationStage({application, registerInterrupt}: {application: Terminal; registerInterrupt?: (handler: () => void) => () => void}) {
  const session = useSyncExternalStore(application.subscribeSession, application.getSessionSnapshot);
  useSyncExternalStore(application.subscribeStatus, application.getStatusSnapshot);
  const waiting = useSyncExternalStore(application.subscribeAttention, application.getBackgroundWaiting);
  const active = application.activeSession();
  let view = views.get(active.store);
  if (application.terminal && !view) {view = {}; views.set(active.store, view);}
  return <App key={session.revision} store={active.store} plans={active.plans} sessionId={session.sessionId} stage
    {...(view ? {savedView: view, backgroundBusy: application.backgroundBusy, backgroundWaiting: waiting} : {})}
    authentication={active.authentication} surfaces={active.surfaces} notices={active.notices} getCommandContext={application.commandContext}
    getActors={() => active.actors.list()}
    getStatus={active.status} getQueuedCount={owner => active.getInputQueue(isDirector(owner) ? undefined : owner).queued.length} statusbar={active.statusbar} shellJobs={active.shellJobs} {...(registerInterrupt ? {registerInterrupt} : {})}
    onSubmit={async (text, owner, delivery) => {
      if (session !== application.getSessionSnapshot()) throw new InputRejected('The session view changed. Submit again.');
      await application.submit(text, owner, delivery);
    }} onSendPending={active.sendPendingNow} mailbox={active.mailbox} onDiscardPending={active.discardPending} onDraft={active.noteDraft} onCancel={active.cancel} onCancelTool={active.cancelTool} onClose={application.close}/>;
}
