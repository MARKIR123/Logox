import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import {useContext, useEffect, useSyncExternalStore} from 'react';
import {useStdout} from 'ink';
import {TerminalPlaneContext} from './terminal/terminal.js';
import {setTerminalTitle} from './terminal/title.js';
import type {createApplication} from '../application.js';
import {InputRejected} from '../runtime/input-rejected.js';
import {App, type SessionViewState} from './app.js';
import {graphemes} from './input/editor.js';

type Terminal = Awaited<ReturnType<typeof createApplication>>;
type Submission = {owner: string; text: string};
const viewKey = (key: string, id: string) => key + '\0' + id;

/** Keep full views bounded. Even when all 32 views have drafts, never discard user input. */
export class SessionViews {
  private readonly views = new Map<string, SessionViewState>();
  private readonly overflow = new Map<string, NonNullable<SessionViewState['drafts']>>();
  get(key: string, id: string) {
    const token = viewKey(key, id);
    const view: SessionViewState = this.views.get(token) ?? (this.overflow.has(token) ? {drafts: this.overflow.get(token)!} : {});
    this.forget(key, id);
    this.views.set(token, view);
    if (this.views.size > 32) {
      const [old, state] = this.views.entries().next().value!;
      if (state.drafts && Object.values(state.drafts).some(d => d.text)) this.overflow.set(old, state.drafts);
      this.views.delete(old);
    }
    return view;
  }
  reset = (key: string, id: string) => {
    const token = viewKey(key, id), view = this.views.get(token);
    if (view) this.views.set(token, view.drafts ? {drafts: view.drafts} : {});
  };
  forget = (key: string, id: string) => {
    const token = viewKey(key, id);
    this.views.delete(token); this.overflow.delete(token);
  };
  hasDraft = (key: string, id: string, submitting?: Submission) => {
    const token = viewKey(key, id);
    return Object.entries(this.views.get(token)?.drafts ?? this.overflow.get(token) ?? {}).some(([owner, draft]) =>
      draft.text.length > 0 && !(submitting?.owner === owner && submitting.text === draft.text));
  };
}

// Wrappers share the terminal's lifetime and its stable subscription function.
const terminals = new WeakMap<Terminal['subscribeSession'], SessionViews>();
function viewsFor(app: Terminal) {
  let views = terminals.get(app.subscribeSession);
  if (!views) {
    views = new SessionViews();
    terminals.set(app.subscribeSession, views);
    app.bindViews(views.hasDraft, views.forget, views.reset);
  }
  return views;
}

/** Only the interactive host can replace a process. Ordinary resource reloads keep their existing path. */
export function withBuildReload(app: Terminal, version: () => string | undefined, replace: () => void, build = version): Terminal {
  const boot = version(), bootBuild = build === version ? boot : build();
  const wrapped: Terminal = Object.create(app);
  let replacing = false, submitting = 0;
  const restart = (draft?: {owner: string; text: string}) => {
    const focus = app.getSessionSnapshot(), views = viewsFor(app);
    const reason = submitting ? 'input submission in progress' : app.restartBlocker((key, id) => views.hasDraft(key, id,
      key === focus.workspaceKey && id === focus.sessionId ? draft : undefined));
    if (reason) throw new InputRejected('New build pending: ' + reason + '.');
    replace();
    replacing = true;
  };
  // One attempt only. Never poll for idle or carry a request across a session change.
  let scheduled = false;
  app.onReloadRequest(activityId => {
    const source = app.activeSession(), view = app.getSessionSnapshot();
    const task = source.ensemble.getActiveTask(DIRECTOR_ID);
    if (replacing || !task || task.activityId !== activityId || !source.isPersistent()) {
      throw new InputRejected('Reload requires the active Director task in a saved terminal session.');
    }
    if (scheduled) return 'Reload already scheduled. No additional restart requested.';
    const target = version(), targetBuild = build === version ? target : build();
    if (!target || !targetBuild) throw new InputRejected('Build incomplete. Finish the build before requesting Reload.');
    if (targetBuild === bootBuild) return 'Not scheduled: no new Logox build. Use /reload for resource or plugin changes.';
    scheduled = true;
    // done resolves after the final ledger append, checkpoint and task-slot release, even on cancellation.
    void task.done.then(() => {
      scheduled = false;
      if (replacing) return;
      try {
        if (task.controller.signal.aborted || source.store.activities.get(view.sessionId, activityId)?.status !== 'completed') {
          throw new InputRejected('The requesting task did not complete.');
        }
        if (view !== app.getSessionSnapshot()) throw new InputRejected('The active session changed.');
        if (target !== version()) throw new InputRejected('The build or installed plugins changed. Verify the build again.');
        restart();
      } catch (error) {
        const reason = error instanceof InputRejected ? error.message : 'Could not prepare the terminal for restart.';
        source.systemNotice('Reload skipped. ' + reason + ' Use /reload when ready.', 'command_error', DIRECTOR_ID);
      }
    });
    return 'Reload scheduled after this reply. Not active yet. A session change, further build changes or blocked restart will skip it.';
  });
  wrapped.submit = async (raw, source, delivery) => {
    if (replacing) throw new InputRejected('Reload in progress.');
    if (raw.trim() === '/reload') {
      const current = version();
      if (!current) throw new InputRejected('Build incomplete. Finish the build before reloading.');
      if (boot !== current) {
        if (delivery?.mode === 'steer') throw new InputRejected('Submit /reload with Enter.');
        restart({owner: source ?? DIRECTOR_ID, text: raw});
        return;
      }
    }
    submitting++;
    try {await app.submit(raw, source, delivery);} finally {submitting--;}
  };
  return wrapped;
}

export function ApplicationStage({application, registerInterrupt, onForceExit}: {application: Terminal; registerInterrupt?: (handler: () => void) => () => void; onForceExit?(): void}) {
  const session = useSyncExternalStore(application.subscribeSession, application.getSessionSnapshot);
  const {stdout} = useStdout(), plane = useContext(TerminalPlaneContext), hub = application.workspaceHub;
  useEffect(() => hub?.subscribeTitle(session.workspaceKey, session.sessionId, title => setTerminalTitle(title, stdout, plane)),
    [hub, session.workspaceKey, session.sessionId, stdout, plane]);
  useEffect(() => {
    if (hub) return () => setTerminalTitle('', stdout, plane);
  }, [hub, stdout, plane]);
  const statusRevision = useSyncExternalStore(application.subscribeStatus, application.getStatusSnapshot);
  const waiting = useSyncExternalStore(application.subscribeAttention, application.getBackgroundWaiting);
  const active = application.activeSession();
  const view = application.terminal ? viewsFor(application).get(session.workspaceKey, session.sessionId) : undefined;
  return <App key={session.revision} projectRoot={application.projectRoot} store={active.store} plans={active.plans} sessionId={session.sessionId} imageDir={active.ensemble.deliveries.pastedImages} stage
    {...(onForceExit ? {onForceExit} : {})}
    {...(view ? {savedView: view, backgroundBusy: application.backgroundBusy, backgroundWaiting: waiting} : {})}
    authentication={active.authentication} surfaces={active.surfaces} notices={active.notices} getCommandContext={application.commandContext}
    getActors={() => active.actors.list()} studioSkills={() => active.resources.skillsFor({actorId: DIRECTOR_ID})}
    getStatus={active.status} statusRevision={statusRevision} getQueuedCount={owner => active.getInputQueue(isDirector(owner) ? undefined : owner).queued.length} statusbar={active.statusbar} shellJobs={active.shellJobs} {...(registerInterrupt ? {registerInterrupt} : {})}
    {...(application.terminal ? {startRecent: active.startRecent, openRecent: (id: string) => application.openRecent(session, id),
      openWorkspaceBrowser: application.openWorkspaceBrowser, messageRewind: {
      preview: application.previewMessageRewind,
      confirm: preview => application.confirmMessageRewind(preview, () => {
        const restored = viewsFor(application).get(session.workspaceKey, session.sessionId);
        restored.activeWindow = preview.ownerId;
        restored.drafts = {...restored.drafts, [preview.ownerId]: {text: preview.text, cursor: graphemes(preview.text).length, attachments: preview.attachments}};
      }),
    }} : {})}
    onSubmit={async (text, owner, delivery) => {
      if (session !== application.getSessionSnapshot()) throw new InputRejected('The session view changed. Submit again.');
      await application.submit(text, owner, delivery);
    }} onSendPending={active.sendPendingNow} mailbox={active.mailbox} onDiscardPending={active.discardPending} onDraft={active.noteDraft} onCancel={active.cancel} onCancelTool={active.cancelTool} onClose={application.close}/>;
}
