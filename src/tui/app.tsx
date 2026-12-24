import {isRunnable, isUnfinished, isWorking} from '../runtime/activity-status.js';
import {DIRECTOR_ID, isDirector} from '../runtime/director-id.js';
import {useCallback, useContext, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Box, Text, useApp, usePaste, useStdin, useStdout, useWindowSize, type DOMElement} from 'ink';
import {TerminalPlaneContext} from './terminal/terminal.js';
import {RuntimeStore} from '../runtime/store.js';
import {emptyCommandContext, type CommandContext} from '../commands.js';
import {commandSuggestions, completionQuery} from './commands/completion.js';
import type {CommandSurfaces} from '../commands/surfaces.js';
import {RenameSession} from './panels/rename-session.js';
import {Picker} from './panels/picker.js';
import {presentSessionOpening, presentWorkspaceBrowser, SessionPicker} from './panels/session-picker.js';
import {dockShell, lightShell, startShell} from './input/dock-shell.js';
import {dockBudget, placeComposer} from './input/dock.js';
import type {LoginFlow} from '../providers/login.js';
import type {StageStatus} from '../runtime/stage-status.js';
import type {SubmitDelivery} from '../application.js';
import type {StatusbarId, StatusbarPreferences} from '../config/statusbar-preferences.js';
import {useFooterFacts} from './status/footer-facts.js';
import {useFooterLayout} from './status/footer-shell.js';
import {MouseHost, type MouseSubscriber, type SgrMouseEvent} from './terminal/mouse.js';
import {EmbeddedLogin, LoginDialog} from './login/login.js';
import {useContentHeight} from './terminal/metrics.js';
import {inboxStatus, pendingEntries, pendingHitAt, pendingLayout, reportStats, type PendingControl} from './input/pending-list.js';
import type {MailboxSource} from '../runtime/mailbox.js';
import {menuLayer, useFloatingMenu} from './commands/floating-menu.js';
import {CommandMenu, commandMenuLayout} from './commands/command-menu.js';
import type {PortfolioActivities} from '../demo/portfolio.js';
import {RowDocument, type RowSource} from './timeline/row-document.js';
import {buildStageDocument, stageFoldOpen, stageScrollerIndex} from './timeline/stage.js';
import {setLivePlans} from './timeline/live-plan.js';
import {scrollerIndexFromRows, scrollerReserveWidth, type ScrollerIndex, type ScrollerRound} from './timeline/scroller-geometry.js';
import type {ScrollerHoverState} from './timeline/scroller-lens.js';
import {createPlaneScroller} from './timeline/scroller.js';
import {projectPortfolioScene} from '../demo/scene-state.js';
import {buildDemoSceneRows, INITIAL_DEMO_DRAFT, initialDemoSceneState, type DemoSceneUi} from '../demo/scene.js';
import type {ActorId} from '../actors/ensemble.js';
import {ActivityCard} from './timeline/activity-card.js';
import {InteractionCard} from './interactions/interaction-card.js';
import {actorStyleResolver, ownerColor, type ActorStyle, type ActorStyles} from './appearance/actor-style.js';
import {uiSettings, uiSettingsRevision} from '../config/ui-settings.js';
import {palette} from './appearance/theme.js';
import {canvasBg, windowAccent} from './appearance/colors.js';
import {Caret} from './terminal/caret.js';
import {clipLine, safeText} from './terminal/text.js';
import {emptyDraft, inputViewport, insert, layoutInput, selectedText, type Draft} from './input/editor.js';
import type {SceneRow, SceneSegment} from './timeline/scene.js';
import {activityLookupId, demoActorFoldId} from './timeline/fold-id.js';
import {timelineRows, viewport, type Anchor, type Row} from './timeline/viewport.js';
import {JUMP_ID, overlayView, timelineView, type RulePill} from './timeline/timeline-overlay.js';
import type {PlanePane} from './terminal/plane-backdrop.js';
import {copyToClipboard, pasteClipboard, pastedImagePath, clipboardInsertion} from './terminal/clipboard.js';
import {pastedImageDir} from '../kernel/scratchpad.js';
import {selectionRange, selectionInViewport, type ContentSelection} from './timeline/selection.js';
import {getInteractionUI} from '../tools/ui-registry.js';
import {subscribeTheme, themeRevision} from '../config/theme-palette.js';
import {deferImageDecodes, imageRevision, subscribeImages} from './terminal/image-source.js';
import {userLabelRevision} from '../config/user-profile.js';
import type {StartRecent} from './timeline/start-shell.js';
import {editorShell} from './input/editor-shell.js';
import {startChoice} from './timeline/start-shell.js';
import {useSplash, useStartSurface} from './timeline/use-splash.js';
import {initialResponse, interactionState, type ResponseDraft} from './interactions/response-draft.js';
import {TimelinePane} from './timeline/timeline-pane.js';
import {PendingRows, useInboxFlash} from './input/pending-rows.js';
import {ruleInset} from './input/composer-fade.js';
import {focusRegion} from './input/focus-regions.js';
import {useComposerActions} from './input/composer-actions.js';
import {useInputHistory} from './input/use-input-history.js';
import {choiceSummaryText} from './interactions/choice-summary.js';
import {useReading} from './timeline/use-reading.js';
import {overlayPage} from './panels/overlay-page.js';
import {screenHeights} from './input/screen-heights.js';
import {onShellProcessExit} from '../tools/process.js';
import {subscribeTerminalFocus, terminalFocus} from './terminal/focus.js';
import {reassertInput, useTerminalInput, type TerminalPointerCapture} from './terminal/terminal-input.js';
import {useNotices} from './status/use-notices.js';
import type {ShellJobsSource} from './status/use-active-pills.js';
import {runNoticeAction} from './input/notice-actions.js';
import type {NoticeAction, NoticeBoard} from '../runtime/notices.js';
import {createAnswerActions, moveApproval, selectAnswer} from './interactions/answer-actions.js';
import {APPROVAL_SETTLE_MS} from './interactions/approval-view.js';
import {createMouseHandler, locateActor} from './input/mouse-router.js';
import {perf} from '../runtime/perf.js';
import {useKeyboard, useQuestionNav} from './input/keyboard.js';
import {useMessageActions, type MessageRewind} from './input/message-actions.js';
import {useStudio} from './studio/use-studio.js';
import {workroom} from './studio/workspace.js';
import type {SkillResource} from '../resources/manager.js';
import {appendQuote, selectionQuote} from './input/quote.js';
import {EchoesPage} from './panels/echoes-page.js';
import {echoesHistory} from './panels/echoes-history.js';
import type {EchoesEntry, EchoesQuote} from './panels/echoes-types.js';
import {ownerStyle} from './appearance/actor-style.js';
import type {Gesture, ShellContext} from './input/shell-context.js';
import {ApprovalDock, approvalDockLayout} from './interactions/approval-dock.js';
import {questionShell} from './interactions/production-question.js';
import {questionFacts} from './interactions/question-shell.js';
import type {FloatingPage} from './interactions/question-panel.js';
import {browserPage} from './login/login-wizard.js';
import {QuestionDock, questionAccent, questionDockLayout, questionDockRows, questionPane} from './interactions/question-dock.js';
import {useTeamSidebar} from './panels/use-team-sidebar.js';
import {messageFrame} from '../runtime/message-frame.js';
import {sameTeamInputs, TeamStream} from '../runtime/team-events.js';
import {DirectorCloseStream} from '../runtime/team-acts.js';
import {FileChangeStream} from './panels/changes-model.js';
import type {UsageEntry} from './panels/sidebar-pages.js';
import type {PlanBoard} from '../store/plans.js';
import {stageFacts} from './theater/facts.js';
import {useTheater, useTheaterMode, type StageHover} from './theater/use-theater.js';
import type {StageFacts} from './theater/director.js';

/** Keep only reading and editing state when the terminal parks a session. */
export interface SessionViewState {
  drafts?: Record<string, Draft>;
  anchors?: Record<string, Anchor | null>;
  baselines?: Record<string, number>;
  folds?: DemoSceneUi['folds'];
  activeWindow?: string;
}
export interface AppProps {
  savedView?: SessionViewState;
  messageRewind?: MessageRewind;
  backgroundBusy?(): boolean;
  backgroundWaiting?: number;
  store: RuntimeStore;
  /** The session's plan board: with it, a plan shows as a flowchart sidebar beside the timeline. */
  plans?: PlanBoard;
  authentication?: LoginFlow;
  surfaces?: CommandSurfaces;
  /** The session's read notices (kept until dismissed); the pending ones come from the store. Absent: the footer keeps no persistent notices. */
  notices?: NoticeBoard;
  getCommandContext?: (actorId?: string) => CommandContext;
  getActors?: () => readonly (ActorStyle & {id: string})[];
  getStatus?: (ownerId: string) => StageStatus;
  statusRevision?: string | number;
  statusbar?: StatusbarPreferences;
  /** The session's background Shell jobs: the footer shows a `⧗ N jobs` pill while some run (click: the `/jobs` page). */
  shellJobs?: ShellJobsSource;
  registerInterrupt?: (handler: () => void) => () => void;
  projectRoot: string;
  sessionId: string;
  imageDir?: string | undefined;
  demoScene?: boolean;
  stage?: boolean;
  scenario?: PortfolioActivities;
  startRecent?: readonly StartRecent[] | undefined;
  openRecent?(id: string): Promise<void>;
  openWorkspaceBrowser?(): Promise<void>;
  openStudioUrl?(url: string): Promise<void>;
  studioSkills?(): readonly SkillResource[];
  onSubmit(text: string, source?: string, delivery?: SubmitDelivery): Promise<void>;
  getQueuedCount?(ownerId: string): number;
  /** Steers a pending message into its target's running round (`Send now`). */
  onSendPending?(id: string): Promise<void> | void;
  /** The mailbox rows of the pending list (held reports, passive informs) and their early release (`Send now` / `Send all`). */
  mailbox?: MailboxSource;
  /** Takes a pending message back and returns its text (`Edit`). */
  onDiscardPending?(id: string): string | undefined;
  onCancel(activityId: string, options?: {recall?: boolean}): void;
  /** Stops one running tool call (`■ Stop` on a tool row) without ending the owner's step. */
  onCancelTool?(callId: string): void;
  onDraft?(): void;
  onClose(): Promise<void>;
  onForceExit?(): void;
}
/** Tokens and cost of the Director and every actor this session, for the sidebar's Usage tab. */
export function usageEntries(getStatus: AppProps['getStatus'], roles: ActorStyles): UsageEntry[] {
  if (!getStatus) return [];
  const entries: UsageEntry[] = [];
  for (const id of new Set([DIRECTOR_ID, ...Object.keys(roles)])) {
    try {
      // Per actor: this window's own totals and cost (`usage.session` and `cost` are the whole session's, for the footer).
      const status = getStatus(id), role = roles[id], own = status.usage?.window;
      if (!own || !(own.input + own.output)) continue;
      entries.push({id, name: role?.name ?? status.name, symbol: role?.symbol ?? '◇', color: role?.color, model: status.model?.model, input: own.input, output: own.output, cached: own.cached,
        ...(status.windowCost ? {cost: {amount: status.windowCost.amount, currency: status.windowCost.currency, partial: Boolean(status.windowCost.partial)}} : {})});
    } catch {}
  }
  return entries;
}
const noLoginSubscription = () => () => {};
const noLoginSnapshot = () => null;
const noMailboxRevision = () => 0;
const noStageFacts: StageFacts = {roster: [], actors: {}, events: []};

export function App({projectRoot, store, savedView, messageRewind, backgroundBusy, backgroundWaiting = 0, plans, authentication, surfaces, notices: noticeBoard, getCommandContext, getActors, getStatus, statusRevision, statusbar, shellJobs, registerInterrupt, sessionId, imageDir = pastedImageDir(projectRoot, sessionId), demoScene = false, stage = false, scenario, startRecent, openRecent, openWorkspaceBrowser, openStudioUrl, studioSkills, onSubmit, onSendPending, onDiscardPending, mailbox, onCancel, onCancelTool, onClose, onForceExit, onDraft}: AppProps) {
  const plane = useContext(TerminalPlaneContext);
  setLivePlans(plans); // a Plan card in the timeline reads the plan as it stands now
  const directPlaneStream = Boolean(plane) && stage && !demoScene;
  const appSnapshotRef = useRef({store, structure: store.structureRevision, snapshot: store.getSnapshot()});
  if (appSnapshotRef.current.store !== store) {
    appSnapshotRef.current = {store, structure: store.structureRevision, snapshot: store.getSnapshot()};
  }
  const subscribeForApp = useCallback((listener: () => void) => {
    let seenStructure = store.structureRevision;
    return store.subscribe(() => {
      if (directPlaneStream && store.structureRevision === seenStructure) return;
      seenStructure = store.structureRevision;
      appSnapshotRef.current = {store, structure: seenStructure, snapshot: store.getSnapshot()};
      listener();
    });
  }, [store, directPlaneStream]);
  const getAppSnapshot = useCallback(() => {
    if (!directPlaneStream || store.structureRevision !== appSnapshotRef.current.structure) {
      appSnapshotRef.current = {store, structure: store.structureRevision, snapshot: store.getSnapshot()};
    }
    return appSnapshotRef.current.snapshot;
  }, [store, directPlaneStream]);
  const snapshot = useSyncExternalStore(subscribeForApp, getAppSnapshot);
  const structureRev = store.structureRevision;
  const liveSnapshot = directPlaneStream ? store.getSnapshot() : snapshot;
  const rawSurface = useSyncExternalStore(surfaces?.subscribe ?? noLoginSubscription, surfaces?.getSnapshot ?? noLoginSnapshot);
  const browsingSessions = rawSurface?.kind === 'picker' && rawSurface.layout === 'sessions';
  useInsertionEffect(() => browsingSessions ? deferImageDecodes() : undefined, [browsingSessions]);
  const imageVersion = useSyncExternalStore(subscribeImages, imageRevision);
  const themeRev = useSyncExternalStore(subscribeTheme, themeRevision);
  const themeVersion = themeRev * 1000 + userLabelRevision() + uiSettingsRevision() * 1e9 + imageVersion * 1e12;
  const definitions = getActors?.();
  const resolveStyles = useMemo(actorStyleResolver, []);
  const roles = useMemo(() => resolveStyles(definitions, snapshot.activities), [resolveStyles, definitions, snapshot.activities]);
  const loginState = useSyncExternalStore(authentication?.subscribe ?? noLoginSubscription, authentication?.getSnapshot ?? noLoginSnapshot);
  const loginFolded = loginState?.phase === 'wizard' && Boolean(loginState.collapsed);
  const layout = useSyncExternalStore(statusbar?.subscribe ?? noLoginSubscription, statusbar?.getSnapshot ?? noLoginSnapshot);
  const {columns, rows} = useWindowSize();
  const width = Math.max(1, columns - 1);
  const screenRows = Math.max(1, rows);
  const {exit} = useApp();
  const {stdin} = useStdin();
  const {stdout} = useStdout();

  const [sceneUi, setScene] = useState<DemoSceneUi>(() => savedView?.folds ? {...initialDemoSceneState, folds: savedView.folds} : initialDemoSceneState);
  const scene = useMemo(() => scenario ? projectPortfolioScene(sceneUi, snapshot, sessionId, scenario) : {...initialDemoSceneState, ...sceneUi}, [sceneUi, snapshot, sessionId, scenario]);
  const [customDraft, setCustomDraft] = useState<Draft>(emptyDraft);
  const [editingCustom, setEditingCustom] = useState(false);
  const selectedFold = useRef<string | undefined>(undefined);
  const [cardCursor, setCardCursor] = useState(4); // defaults to main-techne

  const [activeWindow, setActiveWindow] = useState(savedView?.activeWindow ?? DIRECTOR_ID);
  const [imageHover, setImageHover] = useState<number>();
  const [expandHovered, setExpandHovered] = useState(false);
  const [pendingHover, setPendingHover] = useState<{id: string; control: PendingControl} | null>(null);
  /** The open rows of the pending list (their full text unfolds under them) and the row just opened (the list scrolls to it once). */
  const [openPending, setOpenPending] = useState<ReadonlySet<string>>(() => new Set());
  const [revealPending, setRevealPending] = useState<string | null>(null);
  /** The reading position fixed while rows are open, so the list covers the timeline instead of pushing it up: the window and the anchor set. */
  const inboxPin = useRef<{view: string; anchor: Anchor} | null>(null);
  const [pendingScroll, setPendingScroll] = useState(0);
  const mailboxRevision = useSyncExternalStore(mailbox?.subscribe ?? noLoginSubscription, mailbox?.revision ?? noMailboxRevision);
  const [composerMode, setComposerMode] = useState<{sessionId: string; ownerId: string; scrollOffset: number | null} | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => savedView?.drafts ?? ({
    logox: demoScene ? insert(emptyDraft, INITIAL_DEMO_DRAFT) : emptyDraft,
    aletheia: emptyDraft,
    techne: emptyDraft,
    kalon: emptyDraft,
  }));
  const topAnchor: Anchor | null = demoScene ? {messageId: '__top__', line: 0} : null;
  const baselines = useRef<Record<string, number>>(savedView?.baselines ?? {});
  const anchors = useRef<Record<string, Anchor | null>>(savedView?.anchors ?? {
    logox: topAnchor,
    aletheia: topAnchor,
    techne: topAnchor,
    kalon: topAnchor,
  });
  useInsertionEffect(() => {
    if (savedView) Object.assign(savedView, {drafts, anchors: anchors.current, baselines: baselines.current, folds: sceneUi.folds, activeWindow});
  }, [savedView, drafts, sceneUi.folds, activeWindow]);
  const [hoveredFoldId, setHoveredFoldId] = useState<string | null>(null);
  const hoveredFoldIdRef = useRef<string | null>(null);
  const scrollerVisibleMapRef = useRef(new Map<string, boolean>());
  const scrollerHoverRef = useRef<ScrollerHoverState>({hovered: false, y: null});
  const scrollerDragRef = useRef<{startY: number; onThumb: boolean; thumbOffset: number; dragged: boolean; targetRound?: ScrollerRound} | null>(null);
  const scrollerIndex = useCallback((rows: RowSource): ScrollerIndex =>
    rows instanceof RowDocument ? stageScrollerIndex(rows)! : stageScrollerIndex(rows) ?? scrollerIndexFromRows(rows), []);
  const [hoveredPill, setHoveredPill] = useState<string | null>(null);
  const [hoveredStageActor, setHoveredStageActor] = useState<StageHover | null>(null);
  const [splashPointer, setSplashPointer] = useState<{readonly x: number; readonly y: number} | null>(null);
  const splashPointerRef = useRef<{readonly x: number; readonly y: number} | null>(null);
  const updateSplashPointer = useCallback((next: {readonly x: number; readonly y: number} | null) => {
    const prev = splashPointerRef.current;
    if (prev === next || (prev && next && prev.x === next.x && prev.y === next.y)) return;
    splashPointerRef.current = next;
    setSplashPointer(next);
  }, []);
  const hoveredPillRef = useRef<string | null>(null);
  const [hoveredNotice, setHoveredNotice] = useState<string | null>(null);
  const hoveredNoticeRef = useRef<string | null>(null);
  const jumpAfterSwitch = useRef<NoticeAction | null>(null);
  const shellRef = useRef<ShellContext | null>(null);
  const [hoveredWidget, setHoveredWidget] = useState<StatusbarId | null>(null);
  const hoveredWidgetRef = useRef<StatusbarId | null>(null);
  const contentSelection = useRef<ContentSelection | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const lastHoverRef = useRef<{x: number; y: number}>({x: -1, y: -1});
  const edgeTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const edgePointer = useRef<{x: number; y: number} | null>(null);
  const stopEdgeScroll = () => {if (edgeTimer.current) clearInterval(edgeTimer.current); edgeTimer.current = undefined; edgePointer.current = null;};
  const [quoteReady, setQuoteReady] = useState(false);
  const clearSelection = () => {setQuoteReady(false); contentSelection.current = null; gesture.current = null; stopEdgeScroll(); presentReading();};
  useEffect(() => () => stopEdgeScroll(), []);
  const [focus, setFocus] = useState<'input' | 'question' | 'stop' | 'plan'>('input');
  const [approvalExplicit, setApprovalExplicit] = useState(false);
  const [composerBlurred, setComposerBlurred] = useState(false);
  const keepTimeline = useRef(false);
  useEffect(() => {if (focus === 'input') {if (keepTimeline.current) keepTimeline.current = false; else setComposerBlurred(false);}}, [focus]);
  const [focusedStop, setFocusedStop] = useState('');
  const [hoveredStop, setHoveredStop] = useState('');
  const hoveredStopRef = useRef('');
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const stoppingIds = useRef(new Set<string>());
  const [selectedRequestId, setSelectedRequestId] = useState('');
  const [responses, setResponses] = useState<Record<string, ResponseDraft>>({});
  const [expanded, setExpanded] = useState(false);
  const [selectedActivityId, setSelectedActivityId] = useState('');
  const [detailOffset, setDetailOffset] = useState(0);
  const currentView = demoScene ? scene.view : activeWindow;
  const {notice, noticeTone, setNotice, flash} = useNotices({store, sessionId, currentView, snapshot});
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const [completion, setCompletion] = useState({query: '', selected: 0, dismissed: false});
  const exitDeadline = useRef(0);
  const statusSelectionRef = useRef<{startX: number; currentX: number; active: boolean; text: string} | null>(null);

  // A late read-only result belongs only to its originating window; hidden results cannot own input or the canvas.
  const surface = rawSurface?.kind === 'result' && (
    rawSurface.ownerId !== undefined && rawSurface.ownerId !== currentView ||
    rawSurface.sessionId !== undefined && rawSurface.sessionId !== sessionId
  ) ? null : rawSurface;
  const composerExpanded = Boolean(composerMode?.sessionId === sessionId && composerMode.ownerId === currentView &&
    !loginState && !surface && focus === 'input' && !editingCustom);
  // Echoes is a frozen view of a single conversation. Never hand it to another recipient.
  const [echoes, setEchoes] = useState<{session: string; owner: string; entries: readonly EchoesEntry[]} | null>(null);
  const echoesOpen = !!echoes && echoes.session === sessionId && echoes.owner === currentView && !surface && !loginState && !composerExpanded;
  useEffect(() => {if (echoes && !echoesOpen) setEchoes(null);}, [echoes, echoesOpen]);
  const historyFor = useInputHistory(snapshot, sessionId);
  const draftRevisions = useRef(new Map<string, number>());
  const cancelledInputs = useRef(new Set<string>());
  const escArmedUntil = useRef(0);
  const inputDrag = useRef<{key: string; anchor: number} | null>(null);
  const draft = drafts[currentView] ?? emptyDraft;
  const latestDrafts = useRef<Record<string, Draft>>(drafts);
  latestDrafts.current = drafts;
  const anchor = anchors.current[currentView] ?? null;
  const setDraft = (fn: (current: Draft) => Draft) => {
    draftRevisions.current.set(currentView, (draftRevisions.current.get(currentView) ?? 0) + 1);
    latestDrafts.current = {...latestDrafts.current, [currentView]: fn(latestDrafts.current[currentView] ?? emptyDraft)};
    // A deferred restart can run between the keystroke and React's next commit.
    if (savedView) savedView.drafts = latestDrafts.current;
    setDrafts(prev => ({...prev, [currentView]: fn(prev[currentView] ?? emptyDraft)}));
  };
  const setAnchor = (next: Anchor | null) => {
    anchors.current[currentView] = next;
    presentReading();
  };
  const presentReadingRef = useRef<() => void>(() => {});
  const resetAnchor = (view: string) => {
    anchors.current[view] = null;
    presentReadingRef.current();
  };
  const switchView = (target: string) => {
    if (demoScene) setScene(prev => ({...prev, view: target as ActorId}));
    else setActiveWindow(target);
    setSelectedActivityId('');
    setEditingCustom(false);
    clearSelection();
    setHoveredFoldId(null);
    hoveredFoldIdRef.current = null;
    scrollerHoverRef.current = {hovered: false, y: null};
    scrollerDragRef.current = null;
    hoveredStopRef.current = '';
    setHoveredStop(''); setFocus('input');
  };

  // A page can ask for an actor's window (a detail page's "Open conversation"); only known actors are switched to.
  const switchViewRef = useRef(switchView), knownRoles = useRef(roles);
  switchViewRef.current = switchView; knownRoles.current = roles;
  const switchWindow = useCallback((ownerId: string) => {
    if (Object.hasOwn(knownRoles.current, ownerId)) switchViewRef.current(ownerId);
  }, []);
  useEffect(() => surfaces?.subscribeWindow(switchWindow), [surfaces, switchWindow]);

  const pending = useMemo(() => snapshot.interactions.filter(request =>
    request.sessionId === sessionId &&
    request.status === 'pending' &&
    (isDirector(currentView) || request.ownerId === currentView)
  ), [snapshot.interactions, sessionId, currentView]);
  const request = pending.find(item => item.requestId === selectedRequestId) ?? pending[0];
  const inlineRequest = stage && request || demoScene && request && (request.activityId === scenario?.techne || request.activityId === scenario?.kalon);
  const response = useMemo(() => request ? responses[request.requestId] ?? initialResponse(request) : undefined, [request, responses]);
  const activities = useMemo(() => snapshot.activities.filter(activity =>
    activity.sessionId === sessionId && activity.kind !== 'anamnesis' &&
    (isDirector(currentView) || activity.ownerId === currentView)
  ), [snapshot.activities, sessionId, currentView]);
  const activity = useMemo(() => (selectedActivityId ? activities.find(item => item.activityId === selectedActivityId) : undefined) ??
    activities.find(item => item.status === 'waiting_input') ??
    activities.findLast(item => isRunnable(item.status) || item.status === 'paused') ??
    activities.at(-1), [activities, selectedActivityId]);

  const frame = messageFrame(snapshot);
  const visibleMessages = useMemo(() => frame.visible(sessionId, isDirector(currentView) ? undefined : currentView),
    [frame, sessionId, currentView]);
  const welcome = useMemo(() => {
    if (demoScene || activities.length || pending.length) return;
    const messages = visibleMessages.list();
    if (messages.some(message => message.role !== 'system' || !message.systemPresentation || message.systemPresentation === 'timeline')) return;
    return messages.findLast(message => message.systemPresentation === 'welcome');
  }, [demoScene, activities.length, pending.length, visibleMessages]);
  // The sidebar (the team stage): docked beside the timeline (the timeline is then `timelineWidth` wide) or, in a narrow terminal, an overlay opened on request.
  const locateRef = useRef<(ownerId: string) => void>(() => {});
  // Progress inside an existing tool or thought changes the live cards and theater labels,
  // not the task graph or event stream. Keep changes/usage on the full structure revision.
  const teamStream = useMemo(() => TeamStream.forStore(store), [store]);
  const changes = useMemo(() => new FileChangeStream(sessionId), [store, sessionId]);
  const closes = useMemo(() => new DirectorCloseStream(sessionId), [store, sessionId]);
  const teamSource = useRef(snapshot);
  const teamSnapshot = useMemo(() => {
    if (!sameTeamInputs(teamSource.current, snapshot)) teamSource.current = snapshot;
    return teamSource.current;
  }, [snapshot]);
  const events = useMemo(() => teamStream.get({snapshot: teamSnapshot, sessionId}), [teamStream, teamSnapshot, sessionId]);
  const planSidebar = useTeamSidebar({overlayPlane: !!plane && stage, board: plans, surfaces, revision: structureRev, teamRevision: teamStream.computed, sessionId, delegations: () => teamStream.delegations,
    team: () => events, closes: () => closes.get(teamSnapshot.activities),
    changes: () => changes.get(frame), usage: () => usageEntries(getStatus, roles), columns, width, screenRows, roles, themeVersion, motion: layout?.motion ?? true, welcome: Boolean(welcome), focus, windowColor: windowAccent(currentView, ownerColor(currentView, roles)),
    setFocus, flash});
  const paneWidth = planSidebar.timelineWidth;
  const welcomeLines = useMemo(() => welcome
    ? layoutInput({text: safeText((welcome.systemTitle ? welcome.systemTitle + '\n' : '') + welcome.text).replace(/\t/g, '  '), cursor: 0}, paneWidth).lines
    : [], [welcome, paneWidth]);

  const dockQuestion = !loginState && !surface && !demoScene && request?.kind === 'question' &&
    (!stage || stageFoldOpen(snapshot, request.requestId, sceneUi.folds));

  // Start at commit, not at arrival: a queued request can be hours old when it takes the keyboard.
  const approvalReadyAt = useRef(Infinity);
  const shownApprovalId = !loginState && !surface && !composerExpanded && request?.kind === 'permission' ? request.requestId : undefined;
  const deferredSheet = shownApprovalId && sceneUi.folds[shownApprovalId] === false;
  useLayoutEffect(() => {
    approvalReadyAt.current = Date.now() + APPROVAL_SETTLE_MS;
  }, [sessionId, currentView, shownApprovalId, deferredSheet]);
  const {changeResponse, confirmScenePermission, confirmSceneStyle, actorNameOf, choosePermission, commitAnswer} = createAnswerActions({
    store, roles, scenario, scene, request, response, approvalReadyAt, setResponses, setScene, setFocus, setEditingCustom, setDetailOffset, setNotice});
  const liveWindowTasks = useMemo(() => activities.filter(item => item.ownerId === currentView && isWorking(item.status)), [activities, currentView]);
  const selectedSteerTask = selectedActivityId ? activities.find(item => item.activityId === selectedActivityId)
    : liveWindowTasks.length === 1 ? liveWindowTasks[0] : undefined;
  const steerTarget = selectedSteerTask && isWorking(selectedSteerTask.status) ? selectedSteerTask : undefined;
  const own = !isDirector(currentView);
  const dock = dockShell(), {composer, inbox, tray, footer, menu, loginRows} = dock;
  const footerInput = useFooterFacts({getStatus, currentView, structureRev, themeVersion, statusRevision, layout, snapshot, sessionId, shellJobs,
    noticeBoard, backgroundWaiting, roles, demoScene, own, request, scenario, pending, activities, scene, notice, noticeTone, closing});
  const footerFacts = footerInput.facts;
  const footerHeight = footer.height(screenRows, footerFacts.hasStatus);
  const footerStatusY = screenRows - footerHeight;
  const freeAnswer = (!inlineRequest || stage) && focus === 'question' && request && response &&
    getInteractionUI(request)?.describe(interactionState(request, response)).editing;
  const questionPanel = dockQuestion && response ? request : undefined;
  const questionFocused = focus === 'question';
  const questionNav = useQuestionNav(questionPanel?.requestId, questionFocused);
  const activeDraft = editingCustom ? customDraft : draft;
  // The composer keeps its draft on screen while the plan sidebar has the keyboard (it just shows no caret).
  const editableComposer = focus === 'input' || focus === 'plan' || editingCustom;
  const windowColor = windowAccent(currentView, ownerColor(currentView, roles));
  const questionColor = request ? questionAccent(request.ownerId, roles, windowColor) : windowColor;
  const promptGlyph = editingCustom ? 'Extra preference › ' : '❯ ';
  const historyPosition = editableComposer && !editingCustom ? historyFor(currentView).position(draft) : undefined;
  const composerRulePaint = useRef(windowColor);
  const readComposerRule = useCallback(() => composerRulePaint.current, []);
  const canExpand = !closing && !composerExpanded && editableComposer && !editingCustom && !loginState && !surface;
  // The command that opened the page is not a draft: it runs until the page closes.
  const composerModel = {draft: loginState && !loginFolded && /^\/login\b/.test(activeDraft.text) ? emptyDraft : activeDraft, editable: editableComposer, editingCustom, canExpand, history: historyPosition};
  const composerLayout = useMemo(() => composer.layout(composerModel, width, screenRows - footerHeight),
    [composer, activeDraft, editableComposer, editingCustom, canExpand, historyPosition?.current, historyPosition?.total, width, screenRows, footerHeight, themeVersion]);
  const {inputLayout, inputColumns, inputHeight, promptWidth} = composerLayout;
  const budget = dockBudget(composerLayout, screenRows, footerHeight);
  const {pendingRoom, pendingCap, hairlineHeight} = budget;
  const pendingAll = useMemo(() => stage && !demoScene ? snapshot.pending.filter(item => item.sessionId === sessionId && (item.ownerId === currentView || item.windowId === currentView)) : [],
    [stage, demoScene, snapshot.pending, sessionId, currentView]);
  const mailboxHere = useMemo(() => stage && !demoScene && mailbox ? mailbox.items(currentView) : [], [stage, demoScene, mailbox, mailboxRevision, currentView]);
  const pendingEntriesAll = useMemo(() => pendingEntries(pendingAll, mailboxHere), [pendingAll, mailboxHere]);
  const inboxText = useMemo(() => mailboxHere.length ? inboxStatus({ownerId: currentView, items: mailboxHere, roles,
    activities: snapshot.activities.filter(activity => activity.sessionId === sessionId)}) : '', [mailboxHere, currentView, roles, snapshot.activities, sessionId]);
  const inboxSummaries = useMemo(() => new Map(mailboxHere.map(item => [item.id, reportStats(item, snapshot)] as const)), [mailboxHere, snapshot]);
  const pendingVisible = pendingEntriesAll.length > 0 && !closing && !loginState && !surface;
  /** Open rows grow the list over the timeline up to two thirds of the screen; it scrolls inside beyond that. */
  const pendingLaid = useMemo(() => pendingLayout({entries: pendingEntriesAll, width, currentView, roles, hover: pendingHover, windowColor, status: inboxText, summaries: inboxSummaries, open: openPending},
    pendingRoom, pendingCap, pendingScroll, revealPending ?? undefined, inbox),
  [pendingEntriesAll, width, currentView, roles, pendingHover, windowColor, inboxText, inboxSummaries, openPending, pendingRoom, pendingCap, pendingScroll, revealPending, themeVersion, inbox]);
  const pendingHeight = pendingVisible ? pendingLaid.height : 0;
  /** The newest lines sit nearest the composer; the wheel scrolls older ones into view. */
  const pendingView = pendingLaid.window;
  const pendingShown = pendingView.shown;
  const inboxFlash = useInboxFlash(mailboxHere.length, currentView);
  useEffect(() => {if (revealPending) {setPendingScroll(pendingView.scroll); setRevealPending(null);}}, [revealPending, pendingView.scroll]);
  const inputStarts = useRef(new Map<string, number>());
  const inputKey = currentView + ':' + (editingCustom ? 'custom' : freeAnswer ? request?.requestId : 'main');
  const inputView = inputViewport(inputLayout, inputHeight, inputStarts.current.get(inputKey) ?? 0);
  inputStarts.current.set(inputKey, inputView.start);
  const pendingPermissions = useMemo(() => pending.filter(item => item.kind === 'permission'), [pending]);
  const approvalPosition = useMemo(() => request?.kind === 'permission' && pendingPermissions.length > 1
    ? {index: Math.max(0, pendingPermissions.findIndex(item => item.requestId === request.requestId)), total: pendingPermissions.length}
    : undefined, [request, pendingPermissions]);
  const choiceSummary = choiceSummaryText({demoScene, inlineRequest, request, response, scene, approvalPosition, width});

  const query = completionQuery(draft, currentView);
  const mayComplete = stage && !composerExpanded && !loginState && !surface && focus === 'input' && !editingCustom &&
    (draft.text.startsWith('/') || draft.text.includes('@')) && !/[\r\n]/.test(draft.text) && !(completion.query === query && completion.dismissed);
  const suggestions = useMemo(() => mayComplete ? commandSuggestions(draft, getCommandContext?.(currentView) ?? emptyCommandContext) : [],
    [mayComplete, draft, currentView, getCommandContext, structureRev, roles, statusRevision, themeVersion]);
  const suggestionIndex = completion.query === query ? Math.min(completion.selected, Math.max(0, suggestions.length - 1)) : 0;
  const {count: menuCount, height: inlineHeight, showCounts: menuShowCounts} = commandMenuLayout(suggestions.length, budget.menuRoom(pendingHeight));
  const moveSuggestion = (direction: number) => {
    if (!suggestions.length) return;
    setCompletion(previous => {
      const selected = previous.query === query ? Math.min(previous.selected, suggestions.length - 1) : 0;
      return {query, selected: (selected + direction + suggestions.length) % suggestions.length, dismissed: false};
    });
  };
  const runningJobsRef = useRef(0); runningJobsRef.current = footerFacts.running;

  const activityRef = useRef<DOMElement>(null);
  const activityContentHeight = useContentHeight(activityRef);
  const detailRef = useRef<DOMElement>(null);
  const detailContentHeight = useContentHeight(detailRef);
  const theaterMode = useTheaterMode();
  const planOverlay = planSidebar.overlay && planSidebar.panelVisible && !surface;
  // The sheet covers the scroll rail and Inbox, not the sidebar. Its bounds don't depend on history overflow.
  const canFloat = plane && menu && !planOverlay && theaterMode[0] !== sessionId && !questionPanel && !request && !demoScene;
  // Without a sidebar it reaches the edge of the screen, like the composer it rises from.
  const menuWidth = planSidebar.panelVisible ? paneWidth : width + 1;
  const layer = useMemo(() => canFloat ? menuLayer(menu, {items: suggestions, selected: suggestionIndex, query: draft.text},
    {width: menuWidth, height: budget.composerTop, accent: windowColor}) : undefined,
    [canFloat, menu, suggestions, suggestionIndex, draft.text, menuWidth, budget.composerTop, windowColor, themeVersion]);
  // A list on its own glass opens over the conversation; the rows behind it stay where they are.
  const trayReady = Boolean(plane && tray && pendingHeight && !demoScene && !composerExpanded && !echoesOpen && theaterMode[0] !== sessionId), trayOpens = trayReady && !planOverlay && !welcome;
  // One free row of glass above the first words, as on the menu; a short window keeps it for the conversation.
  const trayHead = trayReady && screenRows >= 30 ? 1 : 0;
  const heights = {loginState, loginFolded, surface, screenRows, inputHeight, pendingHeight: (trayOpens ? pendingLaid.folded : pendingHeight) + trayHead,
    hairlineHeight, footerHeight, menuHeight: layer ? 0 : inlineHeight, demoScene, stage, activity, activityContentHeight, expanded, questionPanel, request, inlineRequest,
    loginRows: loginRows && loginState?.phase === 'wizard' ? (height: number) => loginRows(loginState, width, height) : undefined,
    questionRows: questionPanel && response ? (height: number) => questionDockRows(questionPanel, response, width, height) : undefined,
    requestContentHeight: detailContentHeight};
  const ActivePicker = browsingSessions ? SessionPicker : surface?.kind === 'picker' && surface.layout === 'rename' ? RenameSession : Picker;
  const [panelHover, setPanelHover] = useState<{requestId: string; x: number; y: number}>();
  // Both sheets span the menu pane, leaving the Inbox accessible. Measure even a deferred
  // approval: its one-line return target is safe only while the entire sheet would fit.
  const layerHeight = budget.composerTop - pendingHeight - trayHead;
  const approval = !demoScene && request?.kind === 'permission' ? request : undefined;
  const panel = questionPanel ?? approval;
  const shortcuts = questionFocused && approvalExplicit;
  // Sign-in and first setup lie on the same sheet, over whatever page is open. A folded one goes back to its one line above the composer.
  const [loginPage, setLoginPage] = useState<FloatingPage>();
  const loginFloats = Boolean(plane && stage && dock.loginFolded && loginState && loginState.phase !== 'accounts' && !surface && !demoScene && !composerExpanded && !planOverlay
    && menuWidth >= 1 && layerHeight >= 8);
  const loginEveryone = loginFolded || Boolean(loginState?.wizard?.questions[loginState.wizard.index]?.everyone);
  const loginColor = windowAccent(DIRECTOR_ID, ownerColor(DIRECTOR_ID, roles));
  const loginLayout = useMemo(() => {
    if (loginFloats && loginFolded) {
      const layout = dock.loginFolded!(loginState?.wizard?.questions[loginState.wizard.index]?.title ?? 'Setup', {width: menuWidth, height: 1, windowColor: loginColor, pointer: loginPage?.pointer});
      const pane = questionPane(layout, menuWidth, layerHeight - layout.height);
      return pane && {layout, pane};
    }
    const page = loginFloats && loginState ? browserPage(loginState) ?? (loginState.phase === 'wizard' ? loginPage : undefined) : undefined;
    if (!page) return;
    const layout = questionShell()(questionFacts(page.input), {width: menuWidth, height: layerHeight, windowColor: loginColor, pointer: page.pointer});
    const pane = questionPane(layout, menuWidth, layerHeight - layout.height);
    return pane && {layout, pane};
  }, [loginFloats, loginFolded, dock, loginState, loginPage, menuWidth, layerHeight, loginColor, themeVersion]);
  const loginFloat = useMemo(() => loginFloats ? {show: setLoginPage, drawn: loginLayout && {layout: loginLayout.layout, x: loginLayout.pane.x, y: loginLayout.pane.y}} : undefined, [loginFloats, loginLayout]);
  const candidate = useMemo(() => {
    if (!plane || !stage || !panel || !response || planOverlay || surface || loginState || composerExpanded || paneWidth < 1 || layerHeight < 1) return;
    const area = {width: paneWidth, height: layerHeight, motion: layout?.motion ?? true, windowColor: questionColor,
      pointer: panelHover?.requestId === panel.requestId ? panelHover : undefined};
    const measured = panel.kind === 'permission'
      ? approvalDockLayout(panel, response, {actorName: actorNameOf(panel), focused: questionFocused, shortcuts, multi: approvalPosition}, area)
      : questionDockLayout(panel, response, area, {focused: questionFocused, tabFocused: questionNav.tabFocused});
    if (!measured || measured.height <= 0 || measured.height > layerHeight) return;
    const pane = questionPane(measured, paneWidth, layerHeight - measured.height);
    return pane && {layout: measured, pane};
  }, [plane, stage, panel, response, planOverlay, surface, loginState, composerExpanded, paneWidth, layerHeight, layout?.motion, questionColor, questionFocused, questionNav.tabFocused, themeVersion, panelHover, roles, shortcuts, approvalPosition]);
  const panelLayout = approval && sceneUi.folds[approval.requestId] === false ? undefined : candidate;
  const approvalsAway = Boolean(approval && candidate);
  const focusedQuestionId = dockQuestion ? request.requestId : approval && panelLayout ? approval.requestId : '';
  const activeShortcutsId = shortcuts && request?.kind === 'permission' ? request.requestId : '';
  const stageControls = useMemo(() => ({
    projectRoot, stopping, focusedStop: focus === 'stop' ? focusedStop : '', hoveredStop,
    focusedQuestionId, activeShortcutsId, approvalsAway,
  }), [projectRoot, stopping, focus, focusedStop, hoveredStop, focusedQuestionId, activeShortcutsId, approvalsAway]);
  const {loginHeight, pickerHeight, activityHeight, questionHeight: inlineQuestionHeight, timelineHeight: readingHeight, questionY, menuY, composerY} =
    screenHeights(loginFloats ? {...heights, loginState: null, questionPanel: undefined, request: undefined} : panelLayout ? {...heights, questionRows: () => 0} : heights);
  const pendingY = composerY - pendingHeight, trayY = pendingY - trayHead;
  const questionHeight = panelLayout?.layout.height ?? inlineQuestionHeight;
  const {inputY, jumpY: jumpRowY, echoesY, perchY, caret, atExpandButton} = placeComposer(composerLayout, composerY, inputView.start);
  const theaterEnabled = Boolean(plane) && !demoScene;
  const {theater: theaterSetting, theaterGraphics, theaterSize, theaterShadow} = uiSettings();
  const makeLight = lightShell();
  const doing = useMemo(() => theaterEnabled && (theaterSetting !== 'off' || makeLight)
    ? stageFacts(snapshot, sessionId, events, roles) : noStageFacts,
  [snapshot, structureRev, sessionId, events, roles, theaterEnabled, theaterSetting, makeLight]);
  const facts = theaterSetting === 'off' ? noStageFacts : doing;
  const docked = inlineHeight ? menuY : pendingHeight ? trayY : undefined;
  const theater = useTheater({sessionId, modeState: theaterMode, facts, enabled: theaterEnabled, covered: Boolean(surface || loginState && !loginFloats || (questionHeight && !panelLayout) || composerExpanded || planOverlay), hovered: hoveredStageActor,
    cols: paneWidth, screenRows, timelineHeight: readingHeight, composerBorder: loginLayout ? loginLayout.pane.y - 1 : panelLayout ? panelLayout.pane.y - 1 : perchY,
    // The asker stands on the sheet. Behind a menu or an open Inbox the whole troupe keeps its place.
    standing: loginLayout ? loginEveryone ? undefined : {id: DIRECTOR_ID, asking: 'question'} : panelLayout && panel ? {id: panel.ownerId, asking: panel.kind === 'permission' ? 'approval' : 'question'} : undefined,
    front: panelLayout || loginLayout ? undefined : layer?.y ?? docked,
    inkFront: panelLayout || loginLayout ? undefined : layer ? layer.y + layer.height : trayReady && docked !== undefined ? composerY : docked,
    setting: theaterSetting, graphics: theaterGraphics, size: theaterSize, shadow: theaterShadow, ruleColor: readComposerRule});
  const timelineHeight = readingHeight - theater.rows;
  // Scroller runs to the bottom of the timeline viewport whether theater perch is on or off (`0` in full theater).
  const scrollerHeight = timelineHeight;
  useEffect(() => {setHoveredStageActor(null);}, [theater.top, theater.full, theaterGraphics, theaterSize, paneWidth, currentView, sessionId]);
  // Hand the last direct paint to the next React commit only. A later stream
  // can replace it between render and commit, so clear only the frame we saw.
  // Both direct stream paints and React commits use the same per-window document.
  // Keep inactive views weakly owned by their snapshot, never by width or palette.
  const stageDocuments = useMemo(() => new WeakMap<typeof snapshot, Map<string, RowDocument>>(), [sessionId, store]);
  const stageDocument = useRef<RowDocument | undefined>(undefined);
  const rememberDocument = (source: typeof snapshot, id: string, doc: RowDocument) => {
    let views = stageDocuments.get(source);
    if (!views) stageDocuments.set(source, views = new Map());
    views.set(id, doc);
    stageDocument.current = doc;
  };
  const streamFrame = useRef<{
    rows: RowDocument;
    revision: number;
    view: ReturnType<typeof timelineView>;
    anchor: Anchor | null;
    height: number;
  } | null>(null);
  const delivered = directPlaneStream ? streamFrame.current : null;
  useInsertionEffect(() => {
    if (!directPlaneStream || streamFrame.current === delivered) streamFrame.current = null;
  });
  const {messageRows, scrollerReserve, contentWidth: timelineWidth} = useMemo(() => {
    // The session browser owns the whole screen. Leave the prior width and scroll state intact.
    if (browsingSessions) return {messageRows: [], scrollerReserve: 0, contentWidth: paneWidth};
    const canShow = !welcome && timelineHeight >= 3 && scrollerHeight >= 3 && paneWidth >= 20;
    const key = sessionId + '\0' + currentView;
    const buildAt = (w: number): RowSource => {
      if (demoScene) return buildDemoSceneRows(scene, w, hoveredFoldId);
      if (stage) {
        const doc = buildStageDocument(liveSnapshot, sessionId, currentView, w, sceneUi.folds, hoveredFoldId,
          responses, roles, stageControls, stageDocuments.get(liveSnapshot)?.get(currentView) ?? stageDocument.current, delivered?.rows);
        rememberDocument(liveSnapshot, currentView, doc);
        // Near the overflow threshold, measure enough content to decide the gutter.
        if (doc.blocks.length <= timelineHeight + 1) doc.materializeWindow(doc.length, 0, timelineHeight + 1);
        return doc;
      }
      return timelineRows(visibleMessages.list(), w);
    };
    if (!canShow) {
      scrollerVisibleMapRef.current.set(key, false);
      return {messageRows: buildAt(paneWidth), scrollerReserve: 0, contentWidth: paneWidth};
    }
    const knownVisible = scrollerVisibleMapRef.current.get(key);
    // Avoid a redundant double cold build on large restored sessions: if raw message count already exceeds viewport height, start with scroller reserved.
    const prevVisible = knownVisible ?? (visibleMessages.length > timelineHeight);
    const prevReserve = scrollerReserveWidth(paneWidth, prevVisible);
    const firstWidth = Math.max(1, paneWidth - prevReserve);
    let built = buildAt(firstWidth);
    const overflows = built.length > timelineHeight;
    if (overflows !== prevVisible) {
      const nextReserve = scrollerReserveWidth(paneWidth, overflows);
      const nextWidth = Math.max(1, paneWidth - nextReserve);
      scrollerVisibleMapRef.current.set(key, overflows);
      if (nextWidth !== firstWidth) built = buildAt(nextWidth);
      return {messageRows: built, scrollerReserve: nextReserve, contentWidth: nextWidth};
    }
    scrollerVisibleMapRef.current.set(key, overflows);
    return {messageRows: built, scrollerReserve: prevReserve, contentWidth: firstWidth};
  }, [browsingSessions, themeVersion, demoScene, stage, responses, liveSnapshot, sessionId, currentView, sceneUi.folds, scene, visibleMessages, paneWidth, timelineHeight, scrollerHeight, welcome, hoveredFoldId, roles, stageControls]);
  const menuHeight = layer?.height ?? inlineHeight;
  const pickSuggestion = (selected: number) => setCompletion({query, selected, dismissed: false});
  const floating = useFloatingMenu(layer, pickSuggestion, moveSuggestion);
  const foldActivityId = (id: string | undefined) => {
    if (!id) return '';
    const block = messageRows instanceof RowDocument ? messageRows.blockFor(id) : undefined;
    const candidates = messageRows instanceof RowDocument ? block === undefined ? [] : messageRows.blockRows(block) : messageRows;
    const target = (candidates as readonly SceneRow[]).find(row => row.action?.kind === 'actor_summary' && row.action.foldId === id)?.action?.value;
    if (target) return target;
    id = activityLookupId(id);
    const direct = activities.find(item => item.activityId === id);
    if (direct) return direct.activityId;
    return frame.findLast(message => message.id === id || message.step?.groupId === id)?.activityId ?? '';
  };
  const {footerLayout, footerStatusText, noticeInline, activePills, footerNote, bar} = useFooterLayout(footer, footerInput, {
    width, footerHeight, roles, windowColor, hoveredPill, hoveredNotice, hoveredWidget, menuHeight, queuedHere: pendingAll.length,
    theaterHover: theater.top !== undefined && hoveredStageActor ? {id: hoveredStageActor.id, fact: facts.actors[hoveredStageActor.id]} : undefined,
  });
  const timelineWelcome = theater.full && theater.rows ? undefined : welcome;
  const splashActive = Boolean(timelineWelcome && !surface);
  useEffect(() => {
    if (!splashActive) updateSplashPointer(null);
  }, [splashActive, updateSplashPointer]);
  const lamps = useRef<ReturnType<NonNullable<typeof makeLight>>>(undefined);
  // The light reaches the edge of the screen, or the sheet of a docked sidebar behind its margin.
  const lightWidth = planSidebar.docked ? paneWidth + 1 : width + 1, lightFoot = composerY + composerLayout.before + composerLayout.inputHeight + composerLayout.after;
  const light = useMemo(() => makeLight && theaterEnabled && !timelineWelcome ? (lamps.current ??= makeLight()).over({facts: doing, owner: currentView, width: lightWidth,
    span: width + 1, foot: lightFoot, edge: composerLayout.before ? composerY : undefined}) : undefined,
    [makeLight, theaterEnabled, timelineWelcome, doing, currentView, lightWidth, width, lightFoot, composerLayout.before, composerY, themeVersion]);
  const start = startShell(), [startPick, setStartPick] = useState<string>(), startPickRef = useRef<string>(undefined);
  // The ref is the choice, the state only paints it: an arrow and Enter can arrive together, before the next frame.
  const chooseStart = useCallback((id: string | undefined) => {startPickRef.current = id; setStartPick(id);}, []);
  useEffect(() => {chooseStart(undefined);}, [startRecent, chooseStart]);
  // A draft takes the keys and clicks from the list of sessions. The sea behind goes on: writing is no reason for it to stand still.
  const startMoves = splashActive && !composerExpanded && !planOverlay && (!loginState || loginFloats) && !questionPanel, startReady = startMoves && !loginState && !draft.text;
  const startSurface = useStartSurface({shell: start, welcome: plane ? timelineWelcome : undefined, width: timelineWidth,
    timelineHeight, themeVersion, pointer: splashActive ? splashPointer : null, motion: layout?.motion ?? true, recent: startRecent, pick: draft.text ? null : startPick, active: startReady, moves: startMoves, bare: loginFloats && !loginFolded});
  const splash = useSplash({welcome: start ? undefined : timelineWelcome, width: paneWidth, timelineHeight, roles, themeVersion,
    pointer: splashActive ? splashPointer : null, motion: layout?.motion ?? true});
  const welcomeUnderPerch = Boolean(timelineWelcome && (theater.perch || layer || startSurface || panelLayout || loginLayout));
  const welcomeRows = useMemo(() => {
    if (!welcomeUnderPerch || !timelineWelcome) return undefined;
    if (startSurface) return [];
    const lines: readonly (readonly SceneSegment[])[] = splash ?? welcomeLines.map((line, index) => [
      {text: clipLine(line.text, paneWidth) || ' ', color: timelineWelcome.systemTitle && index === 0 ? palette.accent : palette.muted},
    ]);
    return lines.slice(0, timelineHeight).map((segments, line): SceneRow => ({
      line, messageId: timelineWelcome.id, text: segments.map(segment => segment.text).join(''), segments,
      railColor: palette.muted, gutterCols: 0, noSelect: true, softWrap: false, tone: 'body',
    }));
  }, [welcomeUnderPerch, startSurface, timelineWelcome, splash, welcomeLines, paneWidth, timelineHeight, themeVersion]);
  // The sidebar's lines for this frame: a column of the plane beside the timeline when docked, the overlay's lines otherwise.
  const sidebarPanel = planSidebar.render(planSidebar.overlay ? screenRows : readingHeight,
    plane && planOverlay && !questionPanel && !loginState && !welcome && !theater.full ? {width: timelineWidth, height: timelineHeight} : undefined);
  const layoutRevision = messageRows instanceof RowDocument ? messageRows.revision : 0;
  const readingView = useMemo(() => {
    // The stage validates the window and width. Keep the streamed count with its
    // viewport unless the reader has moved since that frame was presented.
    if (browsingSessions) return overlayView({rows: [], height: 0, width: timelineWidth, anchor: null});
    if (delivered?.rows === messageRows && delivered.revision === layoutRevision && delivered.height === timelineHeight && delivered.anchor === anchor) return delivered.view;
    return timelineView(messageRows, timelineHeight, timelineWidth, anchor, baselines, currentView, windowColor);
  }, [browsingSessions, messageRows, layoutRevision, timelineHeight, timelineWidth, anchor, currentView, windowColor]);
  // A floating way back keeps one row of the conversation between itself and the composer, and gives way to every other sheet.
  const jumpFloats = Boolean(plane && composer.floatJump && timelineHeight >= 5);
  const jumpY = jumpFloats ? Math.min(timelineHeight, trayOpens ? trayY : timelineHeight) - 2 : jumpRowY;
  const [jump] = useState(ruleInset);
  const jumpRuleWidth = planSidebar.docked && !jumpFloats ? paneWidth : width;
  const perchX = theater.perchArea?.x;
  const historySpace = composer.historyReserve(historyPosition);
  const jumpLayout = useCallback((count: number) => composer.jump(jumpRuleWidth, jumpFloats ? {x: perchX !== undefined && perchX >= 24 ? Math.min(perchX, timelineWidth) : timelineWidth} : perchX === undefined ? undefined : {x: perchX}, count, windowColor, historySpace),
    [composer, jumpRuleWidth, jumpFloats, timelineWidth, perchX, windowColor, themeVersion, historySpace]);
  const showJump = jumpY !== undefined && jumpY >= 0 && timelineHeight > 0 && !surface && !loginState && !composerExpanded && !planOverlay &&
    !(jumpFloats && (sidebarPanel?.pane || panelLayout || layer || timelineWelcome));
  const quoteToDraft = (quote: EchoesQuote) => {
    if (!quote.text.trim()) return;
    setEchoes(null);
    clearSelection();
    setComposerBlurred(false);
    setFocus('input');
    setCompletion({query: '', selected: 0, dismissed: false});
    setDraft(current => appendQuote(current, quote));
    onDraft?.();
    setNotice('');
  };
  const echoesAvailable = stage && !planSidebar.keyboardOwner && !planOverlay && !demoScene && !surface && !loginState && !composerExpanded && !editingCustom && !closing && focus === 'input';
  const messagesUI = useMessageActions(echoesAvailable && !echoesOpen && !theater.full, currentView, timelineWidth, timelineHeight, windowColor, messageRewind, quoteToDraft);
  const view = messagesUI.decorateView(readingView);
  jump.sync(showJump ? jumpLayout : undefined, view.overlay);
  const selection = contentSelection.current ? selectionInViewport(selectionRange(messageRows, contentSelection.current), view.start) : null;
  const hasRounds = echoesAvailable && messageRows.length > 0 && !timelineWelcome && !!scrollerIndex(messageRows)?.rounds.length;
  const welcomeResume = Boolean(
    echoesAvailable && timelineWelcome?.reentry && openWorkspaceBrowser && !draft.text && !startSurface?.browses,
  );
  const echoesPill = echoesY !== undefined && echoesAvailable && (hasRounds || quoteReady || welcomeResume)
    ? composer.echoes(width, windowColor, quoteReady ? 'quote' : welcomeResume ? 'resume' : 'echoes', hoveredFoldId === '__echoes__')
    : undefined;
  const pendingAt = (point: {x: number; y: number}) => {
    const index = point.y - pendingY, line = index >= 0 ? pendingShown[index] : undefined;
    const hit = pendingHitAt(line, point.x);
    return line ? {id: hit?.id ?? line.entryId ?? '', control: hit?.control, entryId: line.entryId} : undefined;
  };
  /**
   * Opens or folds rows. The first open row fixes a reading position that follows the end (its top row stays put), so the grown list covers the bottom of
   * the timeline instead of pushing it up; folding the last one lets it follow again unless the reader moved meanwhile.
   */
  const changeOpen = (next: ReadonlySet<string>) => {
    if (!trayOpens && next.size && !openPending.size && (anchors.current[currentView] ?? null) === null) {
      const pinned: Anchor = {messageId: '__top__', line: view.start};
      inboxPin.current = {view: currentView, anchor: pinned};
      setAnchor(pinned);
    }
    const pin = inboxPin.current;
    if (!next.size && pin) {
      inboxPin.current = null;
      if (anchors.current[pin.view] === pin.anchor) resetAnchor(pin.view);
    }
    setOpenPending(next);
  };
  /** Rows that left the list (sent, discarded, another window) fold. */
  useEffect(() => {
    const live = new Set(pendingEntriesAll.map(entry => entry.id));
    if ([...openPending].some(id => !live.has(id))) changeOpen(new Set([...openPending].filter(id => live.has(id))));
  }, [pendingEntriesAll, openPending]);
  /** A click on a control: `Send now` / `Send all` release (a mailbox item through the runtime's release, a queued message as before), a row's text or arrow folds or unfolds it. */
  const pressPending = (hit: {id: string; control: PendingControl}) => {
    setPendingHover(null);
    const entry = pendingEntriesAll.find(item => item.id === hit.id);
    const release = (ids?: readonly string[]) => {void Promise.resolve(mailbox?.send(currentView, ids)).catch(error => flash(error instanceof Error ? error.message : String(error), 3500, 'error'));};
    if (hit.control === 'send') {if (entry?.kind === 'queued') sendPending(entry.id); else if (entry) release(entry.item.entries.map(item => item.id));}
    else if (hit.control === 'edit') {setComposerBlurred(false); takePendingBack(hit.id);}
    else if (hit.control === 'sendAll') release();
    else if (hit.control === 'open' && entry) {
      const next = new Set(openPending);
      if (next.has(entry.id)) next.delete(entry.id); else {next.add(entry.id); setRevealPending(entry.id);}
      changeOpen(next);
    }
  };
  /** The wheel over the list scrolls it; true when the pointer was over it. */
  const scrollPending = (point: {x: number; y: number}, delta: number): boolean => {
    if (!pendingHeight || point.y < pendingY || point.y >= pendingY + pendingHeight) return false;
    setPendingScroll(Math.min(pendingView.maxScroll, Math.max(0, pendingView.scroll + delta)));
    return true;
  };
  /** Alt+T: unfolds the newest row, or folds every open one (the keyboard path next to Ctrl+T, which sends the newest queued message). */
  const toggleNewestPending = () => {
    if (openPending.size) {changeOpen(new Set()); return;}
    const newest = pendingEntriesAll[pendingEntriesAll.length - 1];
    if (newest && pendingShown.some(line => line.entryId === newest.id && line.hits.some(hit => hit.control === 'open'))) {
      pressPending({id: newest.id, control: 'open'});
    }
  };
  /** Keys while rows are open: Esc folds them all; with an empty draft the arrows, paging keys and Home/End scroll the list. */
  const handleInboxKey = (key: {escape?: boolean; upArrow?: boolean; downArrow?: boolean; pageUp?: boolean; pageDown?: boolean; home?: boolean; end?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean}): boolean => {
    if (!openPending.size || !pendingHeight) return false;
    if (key.escape) {changeOpen(new Set()); return true;}
    if (draft.text || key.ctrl || key.meta || key.shift) return false;
    const page = Math.max(1, pendingHeight - 2);
    const move = (to: number) => setPendingScroll(Math.min(pendingView.maxScroll, Math.max(0, to)));
    if (key.upArrow) move(pendingView.scroll + 1);
    else if (key.downArrow) move(pendingView.scroll - 1);
    else if (key.pageUp) move(pendingView.scroll + page);
    else if (key.pageDown) move(pendingView.scroll - page);
    else if (key.home) move(pendingView.maxScroll);
    else if (key.end) move(0);
    else return false;
    return true;
  };
  const showExpandButton = !!composerLayout.expand;
  useEffect(() => {setExpandHovered(false);}, [showExpandButton, currentView, sessionId, inputY, width]);
  const detailMax = Math.max(0, detailContentHeight - questionHeight);
  const detailStart = Math.min(detailOffset, detailMax);
  const answering = ((questionPanel || panelLayout?.layout.caret) && questionFocused) || (loginState?.phase === 'wizard' && !loginFolded);
  const composerCaret = !answering && (!loginState || loginFolded) && !surface && !composerExpanded && editableComposer && focus !== 'plan' && !composerBlurred && !closing ? caret : undefined;
  const idleComposer = !!composerCaret && (!draft.text || !!startSurface?.moves) && !editingCustom && !loginState && !planOverlay;
  useInsertionEffect(() => {
    if (!plane) return;
    plane.idleComposer = idleComposer;
    return () => {plane.idleComposer = false;};
  }, [plane, idleComposer]);
  useEffect(() => { if (!request) {setFocus('input'); setEditingCustom(false); setApprovalExplicit(false);} }, [request]);
  const deferredApprovals = useRef(new Set<string>());
  const deferApproval = (requestId?: string) => {
    setApprovalExplicit(false);
    if (requestId) deferredApprovals.current.add(requestId);
    else for (const item of pending) if (item.kind === 'permission') deferredApprovals.current.add(item.requestId);
  };
  const focusRequest = (target: (typeof pending)[number]) => {
    deferredApprovals.current.delete(target.requestId);
    setSelectedRequestId(target.requestId);
    setApprovalExplicit(target.kind === 'permission');
    setFocus('question');
    setDetailOffset(0);
    setScene(previous => ({...previous, folds: {...previous.folds, [target.activityId]: true, [target.requestId]: true}}));
    const index = messageRows.findIndex(row => row.messageId === target.requestId);
    if (index >= 0) setAnchor({messageId: '__top__', line: Math.max(0, index - 1)});
  };
  useEffect(() => {
    const active = new Set(pending.filter(item => item.kind === 'permission').map(item => item.requestId));
    for (const id of deferredApprovals.current) if (!active.has(id)) deferredApprovals.current.delete(id);
    if (demoScene || loginState || surface || composerExpanded || editingCustom || focus !== 'input' || composerBlurred || draft.text) return;
    const next = pending.find(item => item.kind === 'permission' && !deferredApprovals.current.has(item.requestId));
    if (!next) return;
    setSelectedRequestId(next.requestId);
    setApprovalExplicit(false);
    setFocus('question');
    setDetailOffset(0);
  }, [demoScene, loginState, surface, composerExpanded, editingCustom, focus, composerBlurred, draft.text, pending]);
  const openedRequests = useRef({sessionId, ids: new Set<string>()});
  useEffect(() => {
    if (!stage) return;
    if (openedRequests.current.sessionId !== sessionId) openedRequests.current = {sessionId, ids: new Set()};
    const fresh = snapshot.interactions.filter(item => item.sessionId === sessionId && item.status === 'pending' && !openedRequests.current.ids.has(item.requestId));
    if (!fresh.length) return;
    for (const item of fresh) openedRequests.current.ids.add(item.requestId);
    setScene(previous => {
      const folds = {...previous.folds};
      for (const item of fresh) {folds[item.activityId] = true; folds[item.requestId] = true;}
      return {...previous, folds};
    });
  }, [stage, sessionId, snapshot.interactions]);
  useEffect(() => {
    if (scene.runtime?.styleRequest?.status === 'pending') setScene(prev => ({...prev, folds: {...prev.folds, [demoActorFoldId('techne')]: false, [demoActorFoldId('kalon')]: true}}));
  }, [scene.runtime?.styleRequest?.requestId]);


  const close = () => {
    if (closingRef.current) return;
    if (backgroundBusy?.() && exitDeadline.current <= Date.now()) {
      exitDeadline.current = Date.now() + 2500;
      flash('Other sessions are running and will stop. Press Ctrl+D again to exit', 2500, 'warning');
      return;
    }
    closingRef.current = true;
    setClosing(true);
    void onClose().then(() => exit(), error => exit(error));
  };
  const interrupt = () => {
    if (closingRef.current) {
      if (onForceExit) onForceExit();
      else exit();
      return;
    }
    if (echoesOpen) {setEchoes(null); return;}
    if (surface?.kind === 'result') return;
    const copied = !composerExpanded && !surface && (!loginState || loginFolded)
      ? (editableComposer ? selectedText(activeDraft) : '') || copySelection() : '';
    if (copied) {exitDeadline.current = 0; if (copyToClipboard({plane, stdout, flash}, copied)) flash('Copied selection to clipboard', 3500, 'success'); return;}
    const now = Date.now();
    if (exitDeadline.current > now) {close(); return;}
    if (backgroundBusy?.()) {
      exitDeadline.current = now + 2500;
      flash('Other sessions are running and will stop. Press Ctrl+C again to exit', 2500, 'warning');
      return;
    }
    exitDeadline.current = now + (runningJobsRef.current ? 2500 : 1500); flash((runningJobsRef.current ? runningJobsRef.current + (runningJobsRef.current === 1 ? ' background job is' : ' background jobs are') + ' running and will be stopped. ' : '') + 'Press Ctrl+C again to exit', runningJobsRef.current ? 2500 : 1500, 'warning');
  };
  const interruptRef = useRef(interrupt); interruptRef.current = interrupt;
  useEffect(() => registerInterrupt?.(() => interruptRef.current()), [registerInterrupt]);
  const stopActor = (activityId: string) => {
    if (stoppingIds.current.has(activityId)) return;
    const target = snapshot.activities.find(item => item.activityId === activityId && item.kind === 'actor' && isUnfinished(item.status));
    // A tool row's `■ Stop` carries the message id: it stops that one call only.
    const tool = target ? undefined : store.runningStep(activityId)?.call;
    if (!target && !tool) return;
    stoppingIds.current.add(activityId); setStopping(new Set(stoppingIds.current));
    if (tool) onCancelTool?.(tool.id); else onCancel(activityId);
  };
  useEffect(() => {
    const next = new Set([...stopping].filter(id => snapshot.activities.some(item => item.activityId === id && isUnfinished(item.status)) ||
      store.runningStep(id)));
    if (next.size !== stopping.size) {stoppingIds.current = next; setStopping(next);}
  }, [store, snapshot.activities, frame, stopping]);
  const region = focusRegion({focus, timelineChosen: composerBlurred, editingCustom, takeover: Boolean(surface) || Boolean(loginState)});
  const composerActive = region === 'composer';
  const jumpGlass = useRef<{pill: RulePill; y: number; color: string; hovered: boolean; theme: number; pane: PlanePane}>(undefined);
  const jumpPane = () => {
    const pill = jumpFloats && jumpY !== undefined ? jump.read() : undefined, hovered = hoveredFoldIdRef.current === JUMP_ID, last = jumpGlass.current;
    if (!pill || jumpY === undefined) return undefined;
    if (last && last.pill === pill && last.y === jumpY && last.color === windowColor && last.hovered === hovered && last.theme === themeVersion) return last.pane;
    const pane = composer.floatJump!(pill, jumpY, windowColor, hovered);
    jumpGlass.current = {pill, y: jumpY, color: windowColor, hovered, theme: themeVersion, pane};
    return pane;
  };
  const trayDraws = trayReady && !(timelineWelcome && !welcomeRows) && (!planOverlay || Boolean(sidebarPanel?.pane));
  // A menu that rises over the list covers its rows whole: glass never lies on glass.
  const trayRows = trayDraws ? Math.max(0, Math.min(composerY, layer?.y ?? composerY) - trayY) : 0;
  const trayPane = useMemo(() => trayRows && tray ? tray(pendingShown, {y: trayY, height: trayRows, head: trayHead, width: width + 1, accent: windowColor, flash: inboxFlash}) : undefined,
    [trayRows, tray, pendingShown, trayY, trayHead, width, windowColor, inboxFlash, themeVersion]);
  const {presentReading, pushStreamRows, copySelection, readingRows, scroll} = useReading({updateJump: jump.update, focused: region === 'timeline', plane, messageRows, timelineHeight, anchors, currentView, composerExpanded: composerExpanded || echoesOpen, glassCover: composerExpanded && !!editorShell().glass, screenRows: rows, surface,
    welcome: timelineWelcome, width: timelineWidth, layout, contentSelection, hoveredFoldIdRef, view, decorateView: messagesUI.decorateView, baselines, selection, setAnchor, side: sidebarPanel?.side,
    band: theater.band, perch: theater.perch, pane: sidebarPanel?.pane ?? loginLayout?.pane ?? panelLayout?.pane ?? floating.pane, jumpPane, tray: trayPane, startSurface, light, bleed: width + 1 - timelineWidth, welcomeRows, planOverlay: planOverlay && !sidebarPanel?.pane, scrollerWidth: scrollerReserve, scrollerHeight, scrollerHoverRef, scrollerIndex, windowColor});
  presentReadingRef.current = presentReading;

  const studio = useStudio({owner: currentView, session: sessionId, open: openStudioUrl, flash,
    read: () => workroom(store, sessionId, getActors?.() ?? Object.entries(roles).map(([id, role]) => ({...role, id})),
      projectRoot, studioSkills?.() ?? [], currentView),
    append(update) {
      const text = latestDrafts.current[currentView]?.text ?? '';
      if (!echoesAvailable || echoesOpen || request || closingRef.current || composerBlurred || /^\s*[/@]/.test(text)) return false;
      setCompletion({query: '', selected: 0, dismissed: false});
      setDraft(update);
      onDraft?.();
      return true;
    },
  });
  const submitWithTheater: AppProps['onSubmit'] = (text, source, delivery) => {
    if (stage && !demoScene && delivery?.mode !== 'steer' && !delivery?.attachments?.length && /^\/studio(?: close)?$/i.test(text.trim())) {
      return studio(text.trim().toLowerCase());
    }
    theater.reactToCommand(source ?? currentView, text);
    if (!savedView) return onSubmit(text, source, delivery);
    // A command picked from the menu is typed and sent in one step: what was sent is the saved draft, not the last rendered one.
    const owner = source ?? currentView, sent = savedView.drafts?.[owner];
    return onSubmit(text, source, delivery).then(() => {
      // A successful switch can unmount the composer before React clears its input.
      if (sent?.text === text && savedView.drafts?.[owner] === sent) savedView.drafts = {...savedView.drafts, [owner]: emptyDraft};
    });
  };
  const {sendSceneInput, complete, edit, sendPending, takePendingBack, steerInput} = useComposerActions({draft, activities, currentView, stage, demoScene, switchWindow, onSubmit: submitWithTheater, onDraft,
    onSendPending, onDiscardPending, setComposerMode, setNotice, flash, draftRevisions, historyFor, setDrafts, resetAnchor, setDraft, setCompletion, completion,
    editingCustom, setCustomDraft, setScene, focus, setFocus, request, response, changeResponse, deferApproval, inlineRequest, setPendingHover, pendingAll, steerTarget, selectedActivityId});

  useEffect(() => {
    scrollerHoverRef.current = {hovered: false, y: null};
    scrollerDragRef.current = null;
  }, [width, screenRows, currentView, sessionId]);
  const clearHover = useCallback(() => {
    hoveredFoldIdRef.current = null;
    hoveredStopRef.current = '';
    setHoveredFoldId(null);
  }, []);
  useEffect(clearHover, [clearHover, width, screenRows, currentView, scene.folds, expanded]);
  useEffect(() => {
    // A wheel scroll can bypass App until the first hover. The rule is fixed in place.
    if (hoveredFoldIdRef.current !== JUMP_ID || !jump.read()) clearHover();
  }, [anchor, jump, clearHover]);

  const lastClickRef = useRef<{time: number; key: string}>({time: 0, key: ''});
  const foldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mouseHandlerRef = useRef<(event: SgrMouseEvent) => void>(() => {});
  const pointerCapture = useRef<TerminalPointerCapture>(null!);
  pointerCapture.current = {active: theater.pointerCaptured, cancel() {
    if (!theater.cancelDrag()) return false;
    setHoveredStageActor(null);
    presentReading();
    return true;
  }};
  const mouseListeners = useRef(new Set<(event: SgrMouseEvent) => void>());
  const subscribeMouse = useMemo<MouseSubscriber>(() => handler => {mouseListeners.current.add(handler); return () => {mouseListeners.current.delete(handler);};}, []);
  useEffect(() => {
    if (process.platform !== 'win32' || stdin !== process.stdin || !process.stdin.isTTY) return;
    let cancel: (() => void) | undefined;
    const writeRaw = plane?.writeRaw ?? ((text: string) => {stdout.write(text);});
    const reclaim = () => {cancel = reassertInput(process.stdin, writeRaw);};
    const offExit = onShellProcessExit(reclaim);
    const offFocus = subscribeTerminalFocus(() => {if (terminalFocus()) reclaim();});
    return () => {offExit(); offFocus(); cancel?.();};
  }, [stdin, stdout, plane]);
  useTerminalInput(stdin, stdout, mouseHandlerRef, foldTimerRef, pointerCapture);

  // A paste that is exactly one local image file (a file dropped on the terminal) becomes an `[Image #N]` tag that sends the image along; an empty
  // paste (what some terminals send for Ctrl+V when the clipboard holds only an image) reads the clipboard itself.
  usePaste(text => {
    if (perf.active) perf.recordRender('input_paste', 0);
    exitDeadline.current = 0; if (composerExpanded || echoesOpen || messagesUI.modal) return; setNotice(''); setComposerBlurred(false); if ((!loginState || loginFolded) && !surface) {
    const add = (value: string, attachments?: Draft['attachments']) => edit(current => insert(current, value, attachments)), dir = imageDir;
    const image = pastedImagePath(text);
    if (image) void clipboardInsertion({kind: 'image', path: image}, dir).then(v => add(v.text, v.attachments), () => add(text));
    else if (text) add(text);
    else pasteClipboard(dir, add, (message, tone) => flash(message, 2500, tone));
  }});

  const shell: ShellContext = {
    messageActions: messagesUI.controls,
    echoes: {
      active: echoesOpen, available: echoesAvailable, canQuote: echoesAvailable && quoteReady, control: echoesPill, selected: setQuoteReady,
      activate() {
        if (quoteReady) this.quote();
        else if (welcomeResume && shell.openWorkspaceBrowser) void shell.openWorkspaceBrowser().catch(error => flash(String(error), 2500, 'error'));
        else this.open();
      },
      open: () => {
        if (!echoesAvailable || gesture.current || theater.pointerCaptured()) return;
        const entries = hasRounds ? echoesHistory(scrollerIndex(messageRows).rounds, visibleMessages.list(), currentView, ownerStyle(currentView, roles)?.name) : [];
        if (!entries.length) {flash('No conversation to find yet', 2000); return;}
        clearHover();
        setEchoes({entries, owner: currentView, session: sessionId});
      },
      quote: () => {
        if (!echoesAvailable || !quoteReady) return;
        const quote = selectionQuote(shellRef.current ?? shell);
        if (quote) quoteToDraft(quote);
      },
    },
    store, projectRoot, sessionId, imageDir, stage, demoScene, scenario, snapshot, roles, plane, stdout,
    openWorkspaceBrowser: openWorkspaceBrowser && (() => {
      const opened = openWorkspaceBrowser();
      if (plane && surfaces) presentWorkspaceBrowser(plane, surfaces.getSnapshot(), columns, screenRows, windowColor);
      return opened;
    }), onSubmit: submitWithTheater, onCancel, onDraft, currentView, switchView, activities, composerBlurred, setComposerBlurred, keepTimeline,
    activity, pending, request, response, questionPanel, inlineRequest, freeAnswer, scene, setScene, foldActivityId, cardCursor,
    selectedFold, setCardCursor, setSelectedActivityId, setSelectedRequestId, setResponses, expanded, setExpanded, setDetailOffset, detailMax, focus, setFocus,
    focusedStop, setFocusedStop, editingCustom, setEditingCustom, loginState, loginFolded, surface, composerExpanded, setComposerMode, closing, close,
    interrupt, exitDeadline, notice, setNotice, flash, changeResponse, choosePermission, commitAnswer, focusRequest, deferApproval, approvalExplicit, setApprovalExplicit, actorNameOf, confirmScenePermission,
    confirmSceneStyle, draft, latestDrafts, activeDraft, editableComposer, edit, setDraft, historyFor, inputLayout, inputView, inputColumns, inputKey, inputY, jumpPill: jump.read,
    inputHeight, promptWidth, jumpY, jumpFloats, echoesY, menuY: layer?.y ?? menuY, floatingMenu: floating.mouse, inputDrag, sendSceneInput, steerInput, sendPending, takePendingBack, pendingAt, pressPending, scrollPending, toggleNewestPending, handleInboxKey, setPendingHover, atExpandButton,
    setImageHover, setExpandHovered, menuHeight, suggestions, suggestionIndex, query, setCompletion, moveSuggestion, complete, stopActor, cancelledInputs,
    escArmedUntil, width, screenRows, timelineHeight, theater, setHoveredStageActor, activityHeight, questionHeight, messageRows, view, selection, anchors, setAnchor, scroll,
    presentReading, readingRows, copySelection, clearSelection, stopEdgeScroll, contentSelection, gesture, edgeTimer, edgePointer, statusSelectionRef,
    lastClickRef, foldTimerRef, lastHoverRef, mouseListeners, hoveredFoldIdRef, setHoveredFoldId, hoveredStopRef, setHoveredStop, hoveredPillRef,
    setHoveredPill, hoveredWidgetRef, setHoveredWidget, notices: footerFacts.persistent, noticeBoard, noticeRow: footerNote.notice, hoveredNoticeRef, setHoveredNotice,
    jumpLater: action => {jumpAfterSwitch.current = action;}, footerHeight, footerStatusY, footerLayout, footerStatusText, noticeInline, activePills,
    surfaces, composerMode, subscribeMouse, windowColor, motion: layout?.motion ?? true, planSidebar, timelineWidth,
    questionPane: panelLayout?.pane, questionTabsShown: panelLayout?.layout.hits.some(hit => typeof hit.action === 'object'),
    hoverQuestion: panel && panelLayout && ((x, y) => {
      const hit = panelLayout.layout.hits.find(h => y >= h.y && y < h.y + h.height && x >= h.x && x < h.x + h.width);
      if (!hit) {if (panelHover) setPanelHover(undefined); return;}
      if (panelHover?.requestId !== panel.requestId || panelHover.x !== hit.x || panelHover.y !== hit.y)
        setPanelHover({requestId: panel.requestId, x: hit.x, y: hit.y});
    }),
    splashActive, setSplashPointer: pointer => {
      updateSplashPointer(pointer);
      // The hand and the arrows move the same choice: whichever moved last has it.
      const over = pointer && startSurface?.hitAt(pointer.x, pointer.y);
      if (over) chooseStart(over);
    },
    startKeys: startReady && openRecent && startRecent?.length ? {
      move: step => {
        const ids = startSurface?.sessions ?? [];
        if (ids.length) chooseStart(ids[Math.max(0, Math.min(ids.length - 1, ids.indexOf(startChoice(ids, startPickRef.current)!) + step))]);
      },
      // With no list on the page Enter is still the short way back to the last session.
      open: () => {void openRecent(startChoice(startSurface?.sessions ?? [], startPickRef.current) ?? startRecent[0]!.sessionId).catch(error => flash(String(error), 2500, 'error'));},
    } : undefined,
    clickRecent: startSurface && openRecent && ((x, y) => {
      const target = startSurface.hitAt(x, y);
      if (target === undefined) return false;
      void (target === null ? openWorkspaceBrowser?.() ?? Promise.resolve() : openRecent(target)).catch(error => flash(String(error), 2500, 'error'));
      return true;
    }),
    scrollerReserve, scrollerX: timelineWidth, scrollerHeight, scrollerHoverRef, scrollerDragRef, scrollerIndex,
    locateActor: ownerId => {if (!locateActor(shell, ownerId)) flash(`${roles[ownerId]?.name ?? ownerId} has no card in the timeline yet.`, 3000, 'info');},
  };
  locateRef.current = shell.locateActor;
  shellRef.current = shell;
  mouseHandlerRef.current = createMouseHandler(shell);
  useKeyboard(shell, questionNav);
  // A notice action that needed another window runs once that window is shown.
  useEffect(() => {
    const action = jumpAfterSwitch.current;
    if (!action || !shellRef.current) return;
    jumpAfterSwitch.current = null;
    runNoticeAction(shellRef.current, action);
  }, [currentView, messageRows]);

  // Direct plane streaming: mid-reply text appends update the timeline rectangle directly without a full React/Ink commit.
  const streamSyncRef = useRef({
    sessionId, currentView, timelineWidth, timelineHeight, folds: sceneUi.folds, hoveredFoldId, responses, roles, stageControls, pushStreamRows,
  });
  streamSyncRef.current = {
    sessionId, currentView, timelineWidth, timelineHeight, folds: sceneUi.folds, hoveredFoldId, responses, roles, stageControls, pushStreamRows,
  };
  useEffect(() => {
    if (!directPlaneStream) return;
    let seenStructure = store.structureRevision;
    let lastRevision = store.getSnapshot().revision;
    return store.subscribe(() => {
      const latest = store.getSnapshot();
      const currentStructure = store.structureRevision;
      if (currentStructure !== seenStructure) {
        seenStructure = currentStructure;
        lastRevision = latest.revision;
        return; // Structural change triggers a normal React render.
      }
      if (latest.revision === lastRevision) return;
      lastRevision = latest.revision;
      const deps = streamSyncRef.current;
      if (deps.timelineHeight <= 0) return; // The next visible commit reads the latest stream snapshot.
      const nextRows = buildStageDocument(latest, deps.sessionId, deps.currentView, deps.timelineWidth, deps.folds, deps.hoveredFoldId, deps.responses, deps.roles, deps.stageControls, stageDocument.current);
      rememberDocument(latest, deps.currentView, nextRows);
      const nextView = deps.pushStreamRows(nextRows);
      streamFrame.current = {rows: nextRows, revision: nextRows.revision, height: deps.timelineHeight, anchor: anchors.current[deps.currentView] ?? null, view: nextView};
      if (shellRef.current) {
        shellRef.current = {...shellRef.current, messageRows: nextRows, view: nextView};
      }
    });
  }, [store, directPlaneStream, stageDocuments]);

  const bg = canvasBg();
  if (echoesOpen) {
    return <Box flexDirection="column" width={width} height={screenRows} overflow="hidden" backgroundColor={bg}>
      <MouseHost subscribe={subscribeMouse} color={windowColor}>
        <EchoesPage width={width} height={screenRows} entries={echoes.entries} onClose={() => setEchoes(null)}
          onQuote={quoteToDraft} onJump={entry => {
            setEchoes(null);
            if (!scrollerIndex(messageRows).rounds.some(round => round.headerMessageId === entry.headerId)) {
              flash('This turn is no longer on the timeline', 2400, 'warning'); return;
            }
            clearSelection();
            setComposerBlurred(true);
            setAnchor({messageId: entry.headerId, line: 0, screenOffset: 0});
          }}/>
      </MouseHost>
    </Box>;
  }
  const overlay = sidebarPanel?.pane ? null : overlayPage(shell);
  if (overlay) {
    const login = loginState && authentication ? (height: number, y: number) => <LoginDialog embedded flow={authentication} state={loginState}
      width={width} height={height} y={y} onClose={close} notice={notice}/> : undefined;
    return <Box flexDirection="column" width={width} height={screenRows} overflow="hidden" backgroundColor={bg}>
      <EmbeddedLogin.Provider value={login}>{overlay}</EmbeddedLogin.Provider></Box>;
  }
  const fallbackScroller = !plane && !timelineWelcome && scrollerReserve > 0 && scrollerHeight > 0
    ? createPlaneScroller({index: scrollerIndex(messageRows), start: view.start, height: scrollerHeight, viewportHeight: timelineHeight, scrollerX: timelineWidth, width: scrollerReserve, hovered: false, hoverY: null})
    : undefined;
  return <Box flexDirection="column" width={width} height={screenRows} overflow="hidden" backgroundColor={bg}>
    <TimelinePane splash={welcomeUnderPerch ? undefined : splash} welcome={welcomeUnderPerch ? undefined : timelineWelcome} welcomeLines={welcomeLines}
      plane={plane} view={view} selection={selection} width={timelineWidth} timelineHeight={timelineHeight} stageHeight={theater.rows} side={sidebarPanel?.side} scroller={fallbackScroller}/>
    {loginState && (loginState.phase === 'wizard' || loginFloats) && authentication && <MouseHost subscribe={subscribeMouse} color={palette.accent}><LoginDialog float={loginFloat} flow={authentication} state={loginState} width={width} height={loginHeight} y={timelineHeight} onClose={close} notice={notice}/></MouseHost>}
    {surface?.kind === 'picker' && surfaces ? <MouseHost subscribe={subscribeMouse} color={windowColor}><ActivePicker key={surface.id} title={surface.title} description={surface.description}
      items={surface.items} current={surface.current} status={surface.status} error={surface.error} width={surface.layout === 'sessions' ? columns : width} height={pickerHeight} y={timelineHeight}
      {...(surface.emptyText !== undefined ? {emptyText: surface.emptyText} : {})} {...(surface.focus !== undefined ? {focus: surface.focus} : {})}
      {...(surface.deleteLabel !== undefined ? {deleteLabel: surface.deleteLabel} : {})} onDelete={id => {void surfaces.deleteItem(surface.id, id);}}
      {...(surface.editLabel !== undefined ? {editLabel: surface.editLabel} : {})} onEdit={id => {void surfaces.editItem(surface.id, id);}}
      {...(surface.layout === 'sessions' ? {motion: layout?.motion ?? true,
        browser: surface.browser, opening: surface.opening,
        onPreview: (key: string) => {void surfaces.previewWorkspace(surface.id, key);},
        onManageWorkspace: (action: import('../runtime/command-surface.js').WorkspaceAction) => {void surfaces.workspaceAction(surface.id, action);},
        onPinWorkspace: (pin: boolean) => {void surfaces.workspaceAction(surface.id, {pin});},
        onAddWorkspace: (path: string) => {void surfaces.workspaceAction(surface.id, {path});},
        onStop: (id: string) => {void surfaces.workspaceAction(surface.id, {stop: id});},
        onTogglePin: (id: string) => {void surfaces.updateSession(surface.id, id, {pin: true});},
        onRename: (id: string, title: string) => {void surfaces.updateSession(surface.id, id, {title});}} : {})}
      {...(surface.customNumber !== undefined ? {customNumber: surface.customNumber} : {})}
      onMark={(id, change) => {void surfaces.setMark(surface.id, id, change);}}
      effort={surface.effort} effortLevels={surface.effortLevels}
      notice={notice} onSelect={(id, effort) => {
        void surfaces.choose(surface.id, id, effort);
        if (plane && surface.browser) presentSessionOpening(plane, surfaces.getSnapshot(), columns, screenRows);
      }} onCancel={() => surfaces.cancel()}/></MouseHost>
      : loginState && authentication && !loginFolded && !loginFloats ? loginState.phase === 'wizard' ? null : <MouseHost subscribe={subscribeMouse} color={palette.accent}><LoginDialog flow={authentication} state={loginState} width={width} height={loginHeight} y={timelineHeight} onClose={close} notice={notice}/></MouseHost> : <>
    {!demoScene && !stage && activity && activityHeight > 0 && <Box height={activityHeight} flexShrink={0} overflow="hidden" flexDirection="column">
      <Box ref={activityRef} flexDirection="column" flexShrink={0}><ActivityCard activity={activity} expanded={expanded} hovered={hoveredFoldId === activity.activityId}/></Box>
    </Box>}
    {approval && panelLayout && <ApprovalDock key={approval.requestId} layout={panelLayout.layout} x={panelLayout.pane.x} y={panelLayout.pane.y} width={panelLayout.pane.width}
      focused={questionFocused} windowColor={questionColor} subscribeMouse={subscribeMouse}
      onChoose={index => selectAnswer(shell, approval.requestId, index)}
      onMove={delta => moveApproval(shell, approval, delta)}
      onFocus={() => focusRequest(approval)}
      onJump={index => {const target = pendingPermissions[index]; if (target) focusRequest(target);}}/>}
    {questionPanel && response && questionHeight > 0 && <QuestionDock {...questionNav} panel={questionPanel} response={response} height={questionHeight} detailStart={detailStart}
      floating={panelLayout?.layout} width={panelLayout?.pane?.width ?? width} y={panelLayout?.pane?.y ?? questionY - detailStart} focused={questionFocused} motion={layout?.motion ?? true} windowColor={questionColor} subscribeMouse={subscribeMouse}
      setFocus={setFocus} changeResponse={changeResponse} commit={commitAnswer}/>}
    {!questionPanel && !stage && (!demoScene || !inlineRequest) && request && response && questionHeight > 0 && <Box height={questionHeight} flexShrink={0} overflow="hidden" contentOffsetY={detailStart} flexDirection="column">
      <Box ref={detailRef} flexDirection="column" flexShrink={0}>
        <InteractionCard request={request} draft={response} focused={focus === 'question'} shortcuts={approvalExplicit} height={questionHeight}
          {...(approvalPosition ? {pendingIndex: approvalPosition.index, pendingCount: approvalPosition.total} : {})}/>
      </Box>
    </Box>}
    {!layer && menuHeight > 0 && <MouseHost subscribe={subscribeMouse} color={windowColor}>
      <CommandMenu items={suggestions} selected={suggestionIndex} width={width} query={draft.text} maxVisible={menuCount} showCounts={menuShowCounts}
        y={menuY}
        onPick={pickSuggestion}
        onWheelStep={moveSuggestion}/>
    </MouseHost>}
    {pendingHeight > 0 && (trayDraws ? <Box height={heights.pendingHeight} flexShrink={0}/> : <PendingRows shown={pendingShown} height={pendingHeight} accent={windowColor} active={composerActive} motion={layout?.motion ?? true} flash={inboxFlash}/>)}
    <composer.View model={composerModel} layout={composerLayout} view={inputView} choiceSummary={choiceSummary} accent={windowColor}
      active={composerActive} motion={layout?.motion ?? true} imageHover={imageHover} expandHovered={expandHovered} paintedColor={composerRulePaint}
      perchX={perchX} jump={jump} jumpHovered={hoveredFoldId === JUMP_ID} echoes={echoesPill} echoesHovered={hoveredFoldId === '__echoes__'}/>
    {bar}
    </>}
    {composerCaret && <Caret at={composerCaret}/>}
  </Box>;
}
