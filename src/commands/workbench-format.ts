import type {CostBucketV1} from '../runtime/workbench-contracts.js';
import {formatElapsed} from '../tui/appearance/animation.js';

const compact = new Intl.NumberFormat('en-US', {notation: 'compact', maximumFractionDigits: 1});
export const tokens = (count: number) => count >= 1_000_000 && count < 10_000_000
  ? (count / 1_000_000).toFixed(1) + 'M' : compact.format(count).replace(/K$/, 'k');
export const rate = (ratio: number) => (100 * ratio).toFixed(1) + '%';
export const amount = ({currency, estimated}: CostBucketV1) =>
  (currency === 'USD' ? '$' : currency + ' ') + estimated.toFixed(2);

export function duration(ms: number): string {
  if (!ms) return '0s';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60_000) return Math.round(ms / 100) / 10 + 's';
  return formatElapsed(ms);
}

export const latencyBound = (ms: number) => ms >= 60_000 ? '≥60s' : duration(ms);
