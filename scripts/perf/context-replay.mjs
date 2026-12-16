// A size-only counterfactual. Never send simulated blocks or use them to mutate a journal.
import {watermarks} from '../../dist/src/context/budget.js';
import {costOf} from '../../dist/src/context/cost.js';
import {MAX_CACHE_LIFETIME_MS} from '../../dist/src/context/cache-clock.js';
import {RESTORE_LOW_FRACTION, RESTORE_TOTAL_TOKENS} from '../../dist/src/context/file-restore.js';
import {ROUND_TITLE_TOKENS, ROUND_SUMMARY_TOKENS} from '../../dist/src/context/round-memory.js';

export const strategies = ['baseline', 'unified'];
const size = blocks => blocks.reduce((n, b) => n + b.tokens, 0);
const line = ROUND_TITLE_TOKENS + ROUND_SUMMARY_TOKENS + 20;

// Fold whole closed activities. Only the newest file snapshot survives. Do not turn a short turn into a larger index.
function fold(blocks, before, reserve, room) {
  const old = blocks.filter(b => b.round < before && !b.permanent);
  if (!old.length) return blocks;
  const live = blocks.filter(b => b.permanent && !b.files);
  for (const round of new Set(old.map(b => b.round))) {
    const original = old.filter(b => b.round === round);
    if (size(original) > line) {
      live.push({round, permanent: true, tokens: line, summary: true});
      for (const b of original) if (b.discovery) live.push({...b, permanent: true});
    }
    else live.push(...original.map(b => ({...b, permanent: true})));
  }
  const rest = blocks.filter(b => !b.permanent && b.round >= before);
  const tokens = Math.min(reserve, room - size(live) - size(rest));
  if (tokens >= 200) live.push({files: true, permanent: true, tokens});
  return [...live, ...rest];
}

function archive(blocks, keep) {
  const tail = keep ? blocks.filter(b => b.result).slice(-keep) : [];
  return blocks.map(b => b.result && !tail.includes(b) && !b.discovery && b.tokens >= 256
    ? {...b, tokens: 96, archived: true} : b);
}

function prefix(previous, next) {
  let n = 0;
  for (let i = 0; i < previous.length && previous[i] === next[i]; i++) n += previous[i].tokens;
  return n;
}


export function replay(frames, profile, policy, strategy, options = {}) {
  if (!strategies.includes(strategy)) throw new Error('Unknown strategy');
  const window = options.window ?? profile.context.effective;
  const ttl = options.ttl ?? profile.cache?.ms ?? MAX_CACHE_LIFETIME_MS;
  const {high, low, safety} = watermarks({window}, policy);
  const reserve = Math.min(options.restore ?? RESTORE_TOTAL_TOKENS, RESTORE_TOTAL_TOKENS, Math.floor(low * RESTORE_LOW_FRACTION));
  const baseline = strategy === 'baseline';
  const stats = {strategy, window, high, low, ttl, reserve, input: 0, uncached: 0, cached: 0, invalidated: 0, peak: 0,
    hotRewrites: 0, largeRewrites: 0, repeatLarge: 0, rewrites: [],
    routine: 0, recentFolds: 0, pressure: 0, emergency: 0, outputLimited: 0, retainedResults: 0, totalResults: 0};
  let previous, blocks = [], resultCount = 0;
  let lastLarge;
  const tails = [];
  const write = options.write ?? 'none';
  const charges = [];
  for (const [index, frame] of frames.entries()) {
    const {round, base, output} = frame;
    const warm = previous && frame.key === previous.key && frame.time >= previous.time && frame.time - previous.time < ttl;
    if (!warm) lastLarge = undefined;
    if (frame.start) resultCount = 0;
    resultCount += frame.chunks.filter(b => b.result).length;
    const prior = blocks;
    blocks = blocks.concat(frame.chunks);
    const total = b => base + size(b);
    const before = total(blocks);
    const cutoff = round - policy.keep_recent_rounds;
    const routine = baseline ? !warm || before >= high / 2 : !warm && before < high;
    if (frame.start && routine) {
      const next = fold(blocks, cutoff, reserve, low - base), after = total(next);
      if (after < before && (!warm || before >= high || after <= before * 0.75)) {blocks = next; stats.routine++;}
    }
    if (total(blocks) >= high) {
      stats.pressure++;
      blocks = fold(blocks, cutoff, 0, 0);
      if (baseline || total(blocks) > low) blocks = archive(blocks, policy.keep_recent_tools);
      if (total(blocks) > low) blocks = archive(fold(blocks, round, 0, 0), 0);
      if (blocks.some(b => b.summary && !prior.includes(b))) {
        const tokens = Math.min(reserve, low - total(blocks));
        const at = blocks.findLastIndex(b => b.permanent);
        if (tokens >= 200) blocks.splice(at + 1, 0, {files: true, permanent: true, tokens});
      }
      if (total(blocks) >= high) {
        stats.emergency++;
        const last = blocks.findLast(b => b.batch)?.batch;
        const retained = blocks.filter(b => b.permanent || b.user || b.batch === last || b.discovery);
        const at = retained.findLastIndex(b => b.permanent);
        retained.splice(at + 1, 0, {round, tokens: 1024});
        blocks = retained;
      }
    }
    stats.recentFolds += blocks.filter(b => b.summary && !prior.includes(b) && b.round >= round - policy.keep_recent_rounds).length;
    const input = total(blocks);
    if (input >= high || output > Math.min(profile.maxTokens, profile.output.effective ?? Infinity, window - safety - input)) {
      return {...stats, blockedAt: index + 1, reason: input >= high ? 'input' : 'output'};
    }
    if (window - safety - input < profile.maxTokens) stats.outputLimited++;
    const shared = warm ? prefix(prior, blocks) : 0;
    const gap = options.calibrate && tails.length ? tails.toSorted((a,b) => a-b)[Math.floor(tails.length / 2)] : 0;
    const cached = warm ? Math.max(0, Math.min(input, base + shared) - gap) : 0;
    if (frame.tail !== undefined) {tails.push(frame.tail); if (tails.length > 32) tails.shift();}
    // Lost old suffix, not a charge for the new prompt. Appends, expiry and key changes are not rewrites.
    const lost = warm ? size(prior) - shared : 0;
    if (lost > 0) {
      const large = lost >= high / 4;
      const repeat = large && lastLarge !== undefined && index - lastLarge <= 5;
      stats.invalidated += lost;
      stats.hotRewrites++;
      if (large) {stats.largeRewrites++; lastLarge = index;}
      if (repeat) stats.repeatLarge++;
      stats.rewrites.push({request: index + 1, lost, large, repeat});
    }
    stats.input += input; stats.uncached += input - cached; stats.cached += cached;
    stats.peak = Math.max(stats.peak, input);
    stats.totalResults += resultCount;
    stats.retainedResults += blocks.filter(b => b.result && b.round === round && !b.archived).length;
    const cacheWrite = write === 'none' ? 0 : input - cached;
    charges.push({model: 'sim/target', input, output, cacheRead: cached, cacheWrite, cacheWrite1h: write === '1h' ? cacheWrite : 0});
    previous = frame;
  }
  const cost = profile.prices && costOf(charges, {models: {'sim/target': {prices: profile.prices}}});
  return {...stats, ...(cost ? {estimatedCost: cost} : {})};
}
