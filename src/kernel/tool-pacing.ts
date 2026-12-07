import {estimateText} from '../context/budget.js';
import type {AutomaContextSignal} from '../runtime/contracts.js';

const TIERED_PRICE_RATIO = 0.35;
const LOW_VOLUME = 12_000;
const HIGH_VOLUME = 28_000;
const LARGE_CONTEXT = 120_000;

export interface AutomaContextPolicy {
  readonly mode: AutomaContextSignal['mode'];
  readonly dispatcherModel: string;
  readonly readModel: string;
  readonly dispatcherPrice: number | undefined;
  readonly readPrice: number | undefined;
}

/** The volume actually added by non-mutating results in one actor activity. */
export class ToolPacing {
  private tokens = 0;
  private batches = 0;
  private countedBatch = false;
  constructor(private signalled = false) {}

  beginBatch(): void {this.countedBatch = false;}

  reset(): void {
    this.tokens = 0;
    this.batches = 0;
    this.countedBatch = false;
  }

  observe(text: string, policy: AutomaContextPolicy, requestTokens: () => number): AutomaContextSignal | undefined {
    if (this.signalled || !text) return undefined;
    this.tokens += estimateText(text);
    if (!this.countedBatch) this.batches++;
    this.countedBatch = true;
    if (this.batches < 2 || this.tokens < LOW_VOLUME) return undefined;

    const contextTokens = requestTokens();
    const tiered = policy.dispatcherPrice !== undefined && policy.readPrice !== undefined && policy.readPrice <= TIERED_PRICE_RATIO * policy.dispatcherPrice;
    const threshold = tiered || contextTokens > LARGE_CONTEXT ? LOW_VOLUME : HIGH_VOLUME;
    if (this.tokens < threshold) return undefined;
    this.signalled = true;
    return {mode: policy.mode, tokens: this.tokens, batches: this.batches, threshold, tier: tiered ? 'tiered' : 'untiered',
      contextTokens, dispatcherModel: policy.dispatcherModel, readModel: policy.readModel};
  }
}
