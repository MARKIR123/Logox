// The bundle of `App` state, refs and closures that the keyboard, mouse and click routers read. `App` builds one object per
// render (just before the routers run) from values it already owns; nothing here is state of its own, so a router reads exactly
// what the original inline handler closed over. Refs are the same objects `App` holds, never copies.
import type {RowSource} from '../timeline/row-document.js';
import type {Dispatch, MutableRefObject, SetStateAction} from 'react';
import type {RuntimeStore} from '../../runtime/store.js';
import type {Activity, Interaction, RuntimeSnapshot} from '../../runtime/contracts.js';
import type {PortfolioActivities} from '../../demo/portfolio.js';
import type {DemoSceneState, DemoSceneUi} from '../../demo/scene.js';
import type {SubmitDelivery} from '../../application.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import type {CommandSuggestion} from '../commands/completion.js';
import type {ApprovalDecision} from '../interactions/approval-view.js';
import type {ResponseDraft} from '../interactions/response-draft.js';
import type {ActivePillItem} from '../status/actor-pills.js';
import type {NoticeTone} from '../status/notification-line.js';
import type {statusbarLayout} from '../status/statusbar.js';
import type {SceneAction, SceneRow} from '../timeline/scene.js';
import type {ScrollerIndex, ScrollerRound} from '../timeline/scroller-geometry.js';
import type {ScrollerHoverState} from '../timeline/scroller-lens.js';
import type {ContentSelection, selectionInViewport} from '../timeline/selection.js';
import type {Anchor, Row, viewport} from '../timeline/viewport.js';
import type {TerminalPlane} from '../terminal/terminal-plane.js';
import type {layoutInput, inputViewport, Draft} from './editor.js';
import type {StatusbarId} from '../../config/statusbar-preferences.js';
import type {useStdout} from 'ink';
import type {CommandSurface} from '../../runtime/command-surface.js';
import type {CommandSurfaces} from '../../commands/surfaces.js';
import type {MouseSubscriber} from '../terminal/mouse.js';
import type {TeamSidebar} from '../panels/use-team-sidebar.js';
import type {PendingControl} from './pending-list.js';
import type {NoticeAction, NoticeBoard, PersistentNotice} from '../../runtime/notices.js';
import type {NoticeRow} from '../status/notice-line.js';
import type {StageHover, useTheater} from '../theater/use-theater.js';

export type Setter<T> = Dispatch<SetStateAction<T>>;
type Ref<T> = MutableRefObject<T>;
export type FocusTarget = 'input' | 'question' | 'stop' | 'plan';
export interface Gesture {ctrl?: boolean; x: number; y: number; dragged: boolean; action?: SceneAction; row?: SceneRow; lastDragX?: number; lastDragY?: number}

export interface ShellContext {
  // Session, mode and external callbacks.
  store: RuntimeStore;
  projectRoot: string;
  sessionId: string;
  imageDir: string;
  stage: boolean;
  demoScene: boolean;
  scenario: PortfolioActivities | undefined;
  snapshot: RuntimeSnapshot;
  roles: ActorStyles;
  plane: TerminalPlane | null;
  stdout: ReturnType<typeof useStdout>['stdout'];
  openWorkspaceBrowser: (() => Promise<void>) | undefined;
  onSubmit(text: string, source?: string, delivery?: SubmitDelivery): Promise<void>;
  onCancel(activityId: string, options?: {recall?: boolean}): void;
  onDraft: (() => void) | undefined;
  // Window, activity and interaction selection.
  currentView: string;
  switchView(target: string): void;
  activities: Activity[];
  activity: Activity | undefined;
  pending: Interaction[];
  request: Interaction | undefined;
  response: ResponseDraft | undefined;
  questionPanel: Extract<Interaction, {kind: 'question'}> | undefined;
  inlineRequest: unknown;
  freeAnswer: unknown;
  scene: DemoSceneState;
  setScene: Setter<DemoSceneUi>;
  foldActivityId(id: string | undefined): string;
  selectedFold: MutableRefObject<string | undefined>;
  cardCursor: number;
  setCardCursor: Setter<number>;
  setSelectedActivityId: Setter<string>;
  setSelectedRequestId: Setter<string>;
  setResponses: Setter<Record<string, ResponseDraft>>;
  expanded: boolean;
  setExpanded: Setter<boolean>;
  setDetailOffset: Setter<number>;
  detailMax: number;
  focus: FocusTarget;
  /** The composer gave up the keyboard to a timeline or sidebar click, Ctrl+N or an Esc-able card; it fades until a click on it, typing or a paste. */
  composerBlurred: boolean;
  setComposerBlurred(value: boolean): void;
  /** Set just before moving the keyboard back to `input` while keeping the timeline chosen (Tab / Shift+Tab); the next focus change then keeps the choice. */
  keepTimeline: {current: boolean};
  setFocus: Setter<FocusTarget>;
  focusedStop: string;
  setFocusedStop: Setter<string>;
  editingCustom: boolean;
  setEditingCustom: Setter<boolean>;
  // Overlays that take the keyboard.
  loginState: unknown;
  loginFolded: boolean;
  surface: CommandSurface | null;
  surfaces: CommandSurfaces | undefined;
  composerMode: {sessionId: string; ownerId: string; scrollOffset: number | null} | null;
  subscribeMouse: MouseSubscriber;
  windowColor: string;
  motion?: boolean;
  composerExpanded: boolean;
  setComposerMode: Setter<{sessionId: string; ownerId: string; scrollOffset: number | null} | null>;
  closing: boolean;
  close(): void;
  interrupt(): void;
  exitDeadline: Ref<number>;
  // Notices.
  notice: string;
  setNotice(text: string, tone?: NoticeTone): void;
  flash(text: string, duration?: number, tone?: NoticeTone): void;
  // Answers.
  changeResponse(update: (current: ResponseDraft) => ResponseDraft): void;
  choosePermission(item: Interaction, decision: ApprovalDecision, note?: string): void;
  commitAnswer(): void;
  /** Focuses an open interaction explicitly, opens its folds, enables approval shortcuts, clears any deferral on it, and scrolls to it. */
  focusRequest(target: Interaction): void;
  /** Marks pending approvals as deferred so auto-focus keeps focus in the composer until a new approval arrives or the user clicks one. */
  deferApproval(requestId?: string): void;
  /** True only once the user explicitly focused or navigated the approval (click, Tab, pill/notice, Ctrl+P, ↑/↓); auto-focused approvals keep single-letter shortcuts off. */
  approvalExplicit: boolean;
  setApprovalExplicit: Setter<boolean>;
  actorNameOf(item: Interaction): string;
  confirmScenePermission(): void;
  confirmSceneStyle(): void;
  // Composer and command menu.
  draft: Draft;
  latestDrafts: MutableRefObject<Record<string, Draft>>;
  activeDraft: Draft;
  editableComposer: boolean;
  edit(fn: (current: Draft) => Draft): void;
  setDraft(fn: (current: Draft) => Draft): void;
  historyFor(ownerId: string): {browse(draft: Draft, direction: number): Draft};
  inputLayout: ReturnType<typeof layoutInput>;
  inputView: ReturnType<typeof inputViewport>;
  inputColumns: number;
  inputKey: string;
  inputY: number;
  jumpY: number | undefined;
  /** The way back lies over the conversation and its critters, not on the composer. */
  jumpFloats?: boolean | undefined;
  echoesY: number | undefined;
  menuY: number;
  floatingMenu?: ((event: import('../terminal/mouse.js').SgrMouseEvent) => boolean) | undefined;
  jumpPill?: (() => import('../timeline/timeline-overlay.js').RulePill | undefined) | undefined;
  inputHeight: number;
  promptWidth: number;
  inputDrag: Ref<{key: string; anchor: number} | null>;
  sendSceneInput(text?: string, delivery?: SubmitDelivery): void;
  steerInput(): void;
  sendPending(id: string): void;
  takePendingBack(id: string): void;
  pendingAt(point: {x: number; y: number}): {id: string; control: PendingControl | undefined; entryId: string | undefined} | undefined;
  pressPending(hit: {id: string; control: PendingControl}): void;
  scrollPending(point: {x: number; y: number}, delta: number): boolean;
  toggleNewestPending(): void;
  /** Esc (folds the open rows) and the scroll keys of the pending list while rows are open; true when it took the key. */
  handleInboxKey(key: {escape?: boolean; upArrow?: boolean; downArrow?: boolean; pageUp?: boolean; pageDown?: boolean; home?: boolean; end?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean}): boolean;
  setPendingHover: Setter<{id: string; control: PendingControl} | null>;
  atExpandButton(point: {x: number; y: number}): boolean;
  setImageHover: Setter<number | undefined>;
  setExpandHovered: Setter<boolean>;
  menuHeight: number;
  suggestions: readonly CommandSuggestion[];
  suggestionIndex: number;
  query: string;
  setCompletion: Setter<{query: string; selected: number; dismissed: boolean}>;
  moveSuggestion(direction: number): void;
  complete(suggestion: CommandSuggestion, execute: boolean): void;
  // Stopping and cancelling.
  stopActor(activityId: string): void;
  cancelledInputs: Ref<Set<string>>;
  escArmedUntil: Ref<number>;
  // Timeline geometry, scrolling and selection.
  width: number;
  screenRows: number;
  timelineHeight: number;
  theater: ReturnType<typeof useTheater>;
  setHoveredStageActor: Setter<StageHover | null>;
  activityHeight: number;
  questionHeight: number;
  questionTabsShown?: boolean | undefined;
  questionPane?: import('../terminal/terminal-plane.js').PlanePane | undefined;
  hoverQuestion?: ((x: number, y: number) => void) | undefined;
  messageRows: RowSource;
  view: ReturnType<typeof viewport>;
  selection: ReturnType<typeof selectionInViewport>;
  anchors: Ref<Record<string, Anchor | null>>;
  setAnchor(next: Anchor | null): void;
  scroll(amount: number, height?: number): void;
  presentReading(): void;
  readingRows(): readonly Row[];
  messageActions?: import('./message-actions.js').MessageControls;
  echoes?: {
    active: boolean;
    available: boolean;
    canQuote: boolean;
    control?: {x: number; width: number} | undefined;
    open(): void;
    activate(): void;
    quote(): void;
    selected(value: boolean): void;
  };
  copySelection(): string;
  clearSelection(): void;
  stopEdgeScroll(): void;
  contentSelection: Ref<ContentSelection | null>;
  gesture: Ref<Gesture | null>;
  edgeTimer: Ref<ReturnType<typeof setInterval> | undefined>;
  edgePointer: Ref<{x: number; y: number} | null>;
  statusSelectionRef: Ref<{startX: number; currentX: number; active: boolean; text: string} | null>;
  lastClickRef: Ref<{time: number; key: string}>;
  foldTimerRef: Ref<ReturnType<typeof setTimeout> | null>;
  lastHoverRef: Ref<{x: number; y: number}>;
  mouseListeners: Ref<Set<(event: import('../terminal/mouse.js').SgrMouseEvent) => void>>;
  // Hover state and the footer layout shared by drawing and hit tests.
  hoveredFoldIdRef: Ref<string | null>;
  setHoveredFoldId: Setter<string | null>;
  hoveredStopRef: Ref<string>;
  setHoveredStop: Setter<string>;
  hoveredPillRef: Ref<string | null>;
  setHoveredPill: Setter<string | null>;
  hoveredWidgetRef: Ref<StatusbarId | null>;
  setHoveredWidget: Setter<StatusbarId | null>;
  footerHeight: number;
  footerStatusY: number;
  footerLayout: ReturnType<typeof statusbarLayout>;
  footerStatusText: string;
  noticeInline: boolean;
  activePills: readonly ActivePillItem[];
  // Persistent notices: the list (pending first), the board that stores the read ones, row 2's plan while it shows the top one, and its hover.
  notices: readonly PersistentNotice[];
  noticeBoard: NoticeBoard | undefined;
  noticeRow: NoticeRow | undefined;
  hoveredNoticeRef: Ref<string | null>;
  setHoveredNotice: Setter<string | null>;
  /** Runs a notice action again once the window switch it asked for has happened. */
  jumpLater(action: NoticeAction): void;
  // The plan sidebar (docked or overlay), its footer chip and the timeline width it leaves.
  planSidebar: TeamSidebar;
  timelineWidth: number;
  /** Interactive splash point-light tracking (active only while the welcome splash is visible). */
  splashActive?: boolean;
  clickRecent?: ((x: number, y: number) => boolean) | undefined;
  /** The start page has recent sessions to choose from: arrows move, Enter opens. Only while nothing is typed. */
  startKeys?: {move(step: number): void; open(): void} | undefined;
  setSplashPointer?(pointer: {readonly x: number; readonly y: number} | null): void;
  /** Right-edge side scroller geometry, hover/drag refs and O(rounds) index resolver. */
  scrollerReserve: number;
  scrollerX: number;
  scrollerHeight: number;
  scrollerHoverRef: Ref<ScrollerHoverState>;
  scrollerDragRef: Ref<{startY: number; onThumb: boolean; thumbOffset: number; dragged: boolean; targetRound?: ScrollerRound} | null>;
  scrollerIndex(rows: RowSource): ScrollerIndex;
  /** Scrolls the timeline to an actor's latest card (an actor pill click, a sidebar owner name). */
  locateActor(ownerId: string): void;
}
