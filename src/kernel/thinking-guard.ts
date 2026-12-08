import {DEFAULT_THINKING_GUARD, type ThinkingGuardConfig} from '../config/config.js';
import {lowerThinkingEffort, type ThinkingEffort} from '../config/model-preferences.js';
import {textTokenWeight} from '../context/budget.js';
import {
  thinkingGuardDowngrade,
  thinkingGuardInterrupt,
  thinkingGuardNotice,
  thinkingGuardTimelineNote,
} from '../prompts/runtime/recovery.js';
import type {ThinkingGuardEvent} from '../runtime/contracts.js';
import type {ModelTurn} from '../runtime/messages.js';

/** Scales the baseline (`high` / `auto`) thinking-guard thresholds by the active thinking effort. */
export const EFFORT_THRESHOLD_SCALE: Readonly<Record<ThinkingEffort, number>> = {
  off: 0.5,
  low: 0.5,
  medium: 0.75,
  auto: 1,
  high: 1,
  max: 1.25,
};

export interface ThinkingGuardThresholds {
  readonly enabled: boolean;
  readonly noticeTokens: number;
  readonly noticeMs: number;
  readonly interruptTokens: number;
  readonly interruptMs: number;
  readonly downgradeTokens: number;
  readonly downgradeMs: number;
}

export type ThinkingGuardTrigger = 'tokens' | 'time' | 'both';

export type ThinkingGuardOutcome =
  | {readonly kind: 'event'; readonly event: ThinkingGuardEvent; readonly reminder: string; readonly timelineNote: string}
  | {readonly kind: 'exhausted'; readonly tokens: number; readonly ms: number; readonly timelineNote: string};

const scaleTokens = (value: number, factor: number): number => value > 0 ? Math.max(1, Math.round(value * factor)) : 0;
const scaleMs = (seconds: number, factor: number): number => seconds > 0 ? Math.max(1, Math.round(seconds * 1000 * factor)) : 0;

/** Resolves effective token and millisecond thresholds for one request's active effort level. */
export function resolveThinkingGuardThresholds(
  config: ThinkingGuardConfig = DEFAULT_THINKING_GUARD,
  effort?: ThinkingEffort,
): ThinkingGuardThresholds {
  if (!config.enabled) {
    return {enabled: false, noticeTokens: 0, noticeMs: 0, interruptTokens: 0, interruptMs: 0, downgradeTokens: 0, downgradeMs: 0};
  }
  const factor = EFFORT_THRESHOLD_SCALE[effort ?? 'auto'];
  return {
    enabled: true,
    noticeTokens: scaleTokens(config.notice_tokens, factor),
    noticeMs: scaleMs(config.notice_seconds, factor),
    interruptTokens: scaleTokens(config.interrupt_tokens, factor),
    interruptMs: scaleMs(config.interrupt_seconds, factor),
    downgradeTokens: scaleTokens(config.downgrade_tokens, factor),
    downgradeMs: scaleMs(config.downgrade_seconds, factor),
  };
}

function checkThreshold(tokens: number, ms: number, thresholdTokens: number, thresholdMs: number): ThinkingGuardTrigger | undefined {
  const byTokens = thresholdTokens > 0 && tokens >= thresholdTokens;
  const byTime = thresholdMs > 0 && ms >= thresholdMs;
  if (byTokens && byTime) return 'both';
  if (byTokens) return 'tokens';
  if (byTime) return 'time';
  return undefined;
}

/** Reminder sent to the model for one thinking-guard event (persisted as a `reminder` context message). */
export function thinkingGuardReminder(event: ThinkingGuardEvent): string {
  if (event.action === 'notice') return thinkingGuardNotice(event.tokens, event.ms);
  if (event.action === 'downgrade' && event.fromEffort && event.toEffort) {
    return thinkingGuardDowngrade(event.tokens, event.ms, event.fromEffort, event.toEffort);
  }
  return thinkingGuardInterrupt(event.tokens, event.ms);
}

/** Quiet timeline and step note for one thinking-guard event. */
export function thinkingGuardNoticeText(event: ThinkingGuardEvent): string {
  return thinkingGuardTimelineNote(event.action, event.tokens, event.ms, event.fromEffort, event.toEffort);
}

export interface BeginThinkingTurnOptions {
  readonly effort?: ThinkingEffort | undefined;
  readonly levels?: readonly ThinkingEffort[] | undefined;
  /** False for closing synopsis follow-ups so the guard never interrupts or nudges round closure. */
  readonly enabled?: boolean | undefined;
  /** Called once when Stage 2, Stage 3, or post-Stage-3 exhaustion trips mid-stream. */
  readonly onAbort?: (() => void) | undefined;
}

export interface ThinkingTurnTracker {
  onReasoningDelta(text: string): void;
  onAnswerStart(): void;
  readonly aborted: boolean;
  readonly turnTokens: number;
  readonly turnMs: number;
  /** Commits an in-stream guard abort into the cumulative streak and returns the resulting outcome. */
  commitAbort(): ThinkingGuardOutcome | undefined;
  /** Records reasoning from a turn that completed without being aborted by the guard. */
  recordCompleted(turn: ModelTurn): void;
  /** Clears any active wall-clock timer for this turn. */
  dispose(): void;
}

interface CompletedTurnSnapshot {
  readonly turnTokens: number;
  readonly turnMs: number;
  readonly effort: ThinkingEffort | undefined;
  readonly levels: readonly ThinkingEffort[] | undefined;
  readonly thresholds: ThinkingGuardThresholds;
}

/**
 * Per-round (or per-worker) staged guard for runaway thinking without acting:
 * - Stage 1 (Notice): non-interrupting factual reminder after extended reasoning (delivered after the turn completes).
 * - Stage 2 (Interrupt): mid-stream abort once cumulative reasoning crosses the second threshold without a tool call.
 * - Stage 3 (Downgrade): last resort; lowers thinking effort for the remaining requests of this round (restored on next round/human message; skipped when the model has no lower level).
 */
export class ThinkingGuard {
  private streakTokens = 0;
  private streakMs = 0;
  private noticeSent = false;
  private interruptSent = false;
  private interruptTokensAt = 0;
  private interruptMsAt = 0;
  private downgradeHandledInStreak = false;
  private roundEffortOverride: ThinkingEffort | undefined;
  private lastCompleted: CompletedTurnSnapshot | undefined;
  private eventSeq = 0;

  constructor(
    private readonly config: ThinkingGuardConfig = DEFAULT_THINKING_GUARD,
    private readonly now: () => number = Date.now,
  ) {}

  /** Round-scoped effort override set by Stage 3; persists across tool calls until the round ends or a human message arrives. */
  get effortOverride(): ThinkingEffort | undefined {return this.roundEffortOverride;}
  get cumulativeTokens(): number {return this.streakTokens;}
  get cumulativeMs(): number {return this.streakMs;}
  /** Monotonic sequence id for persisted `reminder` context metadata so consecutive guard notes are never deduplicated on append-only protocols. */
  nextSeq(): number {return ++this.eventSeq;}

  /** Resets the cumulative non-acting thinking streak (after an executed tool batch or non-human delivery). Keeps any round-scoped effort downgrade. */
  resetStreak(): void {
    this.streakTokens = 0;
    this.streakMs = 0;
    this.noticeSent = false;
    this.interruptSent = false;
    this.interruptTokensAt = 0;
    this.interruptMsAt = 0;
    this.downgradeHandledInStreak = false;
    this.lastCompleted = undefined;
  }

  /** Resets both cumulative thinking and any Stage 3 effort downgrade (new human/Director input or new round). */
  resetRound(): void {
    this.resetStreak();
    this.roundEffortOverride = undefined;
  }

  private effectiveDowngradeThresholds(thresholds: ThinkingGuardThresholds): {tokens: number; ms: number} {
    const tokenStep = thresholds.downgradeTokens > thresholds.interruptTokens
      ? thresholds.downgradeTokens - thresholds.interruptTokens
      : thresholds.downgradeTokens;
    const msStep = thresholds.downgradeMs > thresholds.interruptMs
      ? thresholds.downgradeMs - thresholds.interruptMs
      : thresholds.downgradeMs;
    return {
      tokens: thresholds.downgradeTokens > 0 ? Math.max(thresholds.downgradeTokens, this.interruptTokensAt + tokenStep) : 0,
      ms: thresholds.downgradeMs > 0 ? Math.max(thresholds.downgradeMs, this.interruptMsAt + msStep) : 0,
    };
  }

  private buildStage3(
    trigger: ThinkingGuardTrigger,
    tokens: number,
    ms: number,
    thresholdTokens: number,
    thresholdMs: number,
    effort: ThinkingEffort | undefined,
    levels: readonly ThinkingEffort[] | undefined,
  ): ThinkingGuardOutcome {
    this.downgradeHandledInStreak = true;
    const fromEffort = effort ?? 'auto';
    const nextEffort = lowerThinkingEffort(fromEffort, levels);
    if (nextEffort !== undefined) {
      this.roundEffortOverride = nextEffort;
      const event: ThinkingGuardEvent = {
        stage: 3, action: 'downgrade', trigger, tokens, ms, thresholdTokens, thresholdMs,
        fromEffort, toEffort: nextEffort,
      };
      return {kind: 'event', event, reminder: thinkingGuardReminder(event), timelineNote: thinkingGuardNoticeText(event)};
    }
    const event: ThinkingGuardEvent = {
      stage: 3, action: 'downgrade_skipped', trigger, tokens, ms, thresholdTokens, thresholdMs,
    };
    return {kind: 'event', event, reminder: thinkingGuardReminder(event), timelineNote: thinkingGuardNoticeText(event)};
  }

  /** Starts tracking one model turn (streaming deltas, wall clock, and mid-stream Stage 2/3 abort). */
  beginTurn(options: BeginThinkingTurnOptions = {}): ThinkingTurnTracker {
    this.lastCompleted = undefined;
    const activeEffort = this.roundEffortOverride ?? options.effort;
    const thresholds = options.enabled === false
      ? {enabled: false, noticeTokens: 0, noticeMs: 0, interruptTokens: 0, interruptMs: 0, downgradeTokens: 0, downgradeMs: 0}
      : resolveThinkingGuardThresholds(this.config, activeEffort);
    const clock = this.now;
    const turnStartedAt = clock();
    let reasoningStartedAt: number | undefined;
    let reasoningEndedAt: number | undefined;
    let turnWeight = 0;
    let beganAnswer = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let committed = false;
    let pendingAbort: {kind: 'stage2'; trigger: ThinkingGuardTrigger; thresholdTokens: number; thresholdMs: number}
      | {kind: 'stage3'; trigger: ThinkingGuardTrigger; thresholdTokens: number; thresholdMs: number}
      | {kind: 'exhausted'}
      | undefined;

    const currentTurnMs = (at: number): number => {
      if (reasoningStartedAt === undefined) return 0;
      return Math.max(0, (reasoningEndedAt ?? at) - reasoningStartedAt);
    };

    const clearTimer = () => {
      if (timer !== undefined) {clearTimeout(timer); timer = undefined;}
    };

    const evaluateAbort = (at: number): typeof pendingAbort => {
      if (!thresholds.enabled || beganAnswer) return undefined;
      const turnTokens = turnWeight;
      const turnMs = currentTurnMs(at);
      if (this.downgradeHandledInStreak) {
        if (checkThreshold(turnTokens, turnMs, thresholds.interruptTokens, thresholds.interruptMs)) return {kind: 'exhausted'};
        return undefined;
      }
      const totalTokens = this.streakTokens + turnTokens;
      const totalMs = this.streakMs + turnMs;
      if (!this.interruptSent) {
        const trigger = checkThreshold(totalTokens, totalMs, thresholds.interruptTokens, thresholds.interruptMs);
        if (trigger) return {kind: 'stage2', trigger, thresholdTokens: thresholds.interruptTokens, thresholdMs: thresholds.interruptMs};
        return undefined;
      }
      const downgrade = this.effectiveDowngradeThresholds(thresholds);
      if (downgrade.tokens === 0 && downgrade.ms === 0) {
        if (checkThreshold(turnTokens, turnMs, thresholds.interruptTokens, thresholds.interruptMs)) return {kind: 'exhausted'};
        return undefined;
      }
      const trigger = checkThreshold(totalTokens, totalMs, downgrade.tokens, downgrade.ms);
      if (trigger) return {kind: 'stage3', trigger, thresholdTokens: downgrade.tokens, thresholdMs: downgrade.ms};
      return undefined;
    };

    const remainingAbortMs = (at: number): number | undefined => {
      if (!thresholds.enabled || beganAnswer || reasoningStartedAt === undefined) return undefined;
      const turnMs = currentTurnMs(at);
      if (this.downgradeHandledInStreak) {
        return thresholds.interruptMs > 0 ? Math.max(0, thresholds.interruptMs - turnMs) : undefined;
      }
      const totalMs = this.streakMs + turnMs;
      if (!this.interruptSent) {
        return thresholds.interruptMs > 0 ? Math.max(0, thresholds.interruptMs - totalMs) : undefined;
      }
      const downgrade = this.effectiveDowngradeThresholds(thresholds);
      if (downgrade.tokens === 0 && downgrade.ms === 0) {
        return thresholds.interruptMs > 0 ? Math.max(0, thresholds.interruptMs - turnMs) : undefined;
      }
      return downgrade.ms > 0 ? Math.max(0, downgrade.ms - totalMs) : undefined;
    };

    const triggerAbort = (decision: NonNullable<typeof pendingAbort>, at: number) => {
      if (pendingAbort) return;
      pendingAbort = decision;
      reasoningEndedAt ??= at;
      clearTimer();
      options.onAbort?.();
    };

    const scheduleTimer = (at: number) => {
      if (timer !== undefined || pendingAbort || beganAnswer) return;
      const waitMs = remainingAbortMs(at);
      if (waitMs === undefined) return;
      if (waitMs <= 0) {
        const hit = evaluateAbort(at);
        if (hit) triggerAbort(hit, at);
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        const nowAt = clock();
        const hit = evaluateAbort(nowAt);
        if (hit) triggerAbort(hit, nowAt);
      }, waitMs);
      timer.unref?.();
    };

    return {
      onReasoningDelta: (text: string) => {
        if (!text || beganAnswer || pendingAbort) return;
        const at = clock();
        reasoningStartedAt ??= at;
        turnWeight += textTokenWeight(text);
        const hit = evaluateAbort(at);
        if (hit) triggerAbort(hit, at);
        else scheduleTimer(at);
      },
      onAnswerStart: () => {
        if (beganAnswer) return;
        beganAnswer = true;
        if (reasoningStartedAt !== undefined) reasoningEndedAt ??= clock();
        clearTimer();
      },
      get aborted(): boolean {return pendingAbort !== undefined;},
      get turnTokens(): number {return Math.ceil(turnWeight);},
      get turnMs(): number {return Math.round(currentTurnMs(clock()));},
      commitAbort: (): ThinkingGuardOutcome | undefined => {
        clearTimer();
        if (!pendingAbort || committed) return undefined;
        committed = true;
        const at = clock();
        const turnTokens = Math.ceil(turnWeight);
        const turnMs = Math.round(currentTurnMs(at));
        this.streakTokens += turnTokens;
        this.streakMs += turnMs;
        if (pendingAbort.kind === 'exhausted') {
          return {
            kind: 'exhausted',
            tokens: this.streakTokens,
            ms: this.streakMs,
            timelineNote: thinkingGuardTimelineNote('exhausted', this.streakTokens, this.streakMs),
          };
        }
        if (pendingAbort.kind === 'stage2') {
          this.noticeSent = true;
          this.interruptSent = true;
          this.interruptTokensAt = this.streakTokens;
          this.interruptMsAt = this.streakMs;
          const event: ThinkingGuardEvent = {
            stage: 2,
            action: 'interrupt',
            trigger: pendingAbort.trigger,
            tokens: this.streakTokens,
            ms: this.streakMs,
            thresholdTokens: pendingAbort.thresholdTokens,
            thresholdMs: pendingAbort.thresholdMs,
          };
          return {kind: 'event', event, reminder: thinkingGuardReminder(event), timelineNote: thinkingGuardNoticeText(event)};
        }
        return this.buildStage3(
          pendingAbort.trigger,
          this.streakTokens,
          this.streakMs,
          pendingAbort.thresholdTokens,
          pendingAbort.thresholdMs,
          activeEffort,
          options.levels,
        );
      },
      recordCompleted: (turn: ModelTurn) => {
        clearTimer();
        if (committed) return;
        committed = true;
        const at = clock();
        const streamed = reasoningStartedAt !== undefined;
        const streamedTokens = Math.ceil(turnWeight);
        const reportedReasoning = turn.usage?.reasoning;
        const turnTokens = streamed
          ? Math.max(streamedTokens, reportedReasoning ?? 0)
          : reportedReasoning !== undefined && reportedReasoning > 0
            ? reportedReasoning
            : turn.message.reasoning ? Math.ceil(textTokenWeight(turn.message.reasoning)) : 0;
        const turnMs = streamed
          ? Math.round(currentTurnMs(at))
          : turnTokens > 0 ? Math.max(0, Math.round(at - turnStartedAt)) : 0;
        this.streakTokens += turnTokens;
        this.streakMs += turnMs;
        this.lastCompleted = {turnTokens, turnMs, effort: activeEffort, levels: options.levels, thresholds};
      },
      dispose: () => {clearTimer();},
    };
  }

  /**
   * Evaluates a turn that finished without mid-stream abort:
   * - When `canInterrupt` is true (e.g. a non-streaming empty/thinking-only reply), Stage 2/3 or exhaustion may trigger here too.
   * - Otherwise checks Stage 1 (Notice) once per streak when cumulative reasoning crossed the first threshold.
   */
  evaluateCompletedTurn(options: {readonly canInterrupt?: boolean} = {}): ThinkingGuardOutcome | undefined {
    const completed = this.lastCompleted;
    this.lastCompleted = undefined;
    if (!completed || !completed.thresholds.enabled) return undefined;
    const {thresholds, turnTokens, turnMs, effort, levels} = completed;
    if (options.canInterrupt) {
      if (this.downgradeHandledInStreak) {
        if (checkThreshold(turnTokens, turnMs, thresholds.interruptTokens, thresholds.interruptMs)) {
          return {
            kind: 'exhausted',
            tokens: this.streakTokens,
            ms: this.streakMs,
            timelineNote: thinkingGuardTimelineNote('exhausted', this.streakTokens, this.streakMs),
          };
        }
      } else if (this.interruptSent) {
        const downgrade = this.effectiveDowngradeThresholds(thresholds);
        if (downgrade.tokens === 0 && downgrade.ms === 0) {
          if (checkThreshold(turnTokens, turnMs, thresholds.interruptTokens, thresholds.interruptMs)) {
            return {
              kind: 'exhausted',
              tokens: this.streakTokens,
              ms: this.streakMs,
              timelineNote: thinkingGuardTimelineNote('exhausted', this.streakTokens, this.streakMs),
            };
          }
        } else {
          const trigger = checkThreshold(this.streakTokens, this.streakMs, downgrade.tokens, downgrade.ms);
          if (trigger) {
            return this.buildStage3(trigger, this.streakTokens, this.streakMs, downgrade.tokens, downgrade.ms, effort, levels);
          }
        }
      } else {
        const trigger = checkThreshold(this.streakTokens, this.streakMs, thresholds.interruptTokens, thresholds.interruptMs);
        if (trigger) {
          this.noticeSent = true;
          this.interruptSent = true;
          this.interruptTokensAt = this.streakTokens;
          this.interruptMsAt = this.streakMs;
          const event: ThinkingGuardEvent = {
            stage: 2,
            action: 'interrupt',
            trigger,
            tokens: this.streakTokens,
            ms: this.streakMs,
            thresholdTokens: thresholds.interruptTokens,
            thresholdMs: thresholds.interruptMs,
          };
          return {kind: 'event', event, reminder: thinkingGuardReminder(event), timelineNote: thinkingGuardNoticeText(event)};
        }
      }
    }
    if (!this.noticeSent) {
      const trigger = checkThreshold(this.streakTokens, this.streakMs, thresholds.noticeTokens, thresholds.noticeMs);
      if (trigger) {
        this.noticeSent = true;
        const event: ThinkingGuardEvent = {
          stage: 1,
          action: 'notice',
          trigger,
          tokens: this.streakTokens,
          ms: this.streakMs,
          thresholdTokens: thresholds.noticeTokens,
          thresholdMs: thresholds.noticeMs,
        };
        return {kind: 'event', event, reminder: thinkingGuardReminder(event), timelineNote: thinkingGuardNoticeText(event)};
      }
    }
    return undefined;
  }
}
