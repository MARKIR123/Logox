import type {Config} from '../config/config.js';
import type {UsageRecord} from './budget.js';
import type {ModelTurn, TurnUsage} from '../runtime/messages.js';
import type {TablePrice} from '../providers/model-table.js';
import {profilePrice} from '../providers/model-profile.js';

export interface Price {tiers?: TablePrice['tiers']; currency: string; input?: number | undefined; output?: number | undefined; cache_read?: number | undefined; cache_write?: number | undefined;
  /** 1-hour cache write rate; unset means 2x `input` (Anthropic). `cache_write` is the 5-minute rate (1.25x). */
  cache_write_1h?: number | undefined}
export function modelKey(identity: string): string {
  try {const parts: unknown = JSON.parse(identity); if (Array.isArray(parts) && typeof parts[0] === 'string' && typeof parts[1] === 'string') return parts[0] + '/' + parts[1];} catch {}
  return identity;
}
type PriceConfig = Pick<Config, 'models'> & Partial<Pick<Config, 'catalogs'>>;
/**
 * The single price lookup: per-million-token rates for one model, or undefined when none is known. A configured
 * `[models."provider/model".prices]` always wins; otherwise the built-in model table answers (gateway mapping from
 * `[catalogs.<provider>]`; `subscription` marks API-equivalent figures for ChatGPT/Copilot-style plans).
 */
export function modelPrice(config: PriceConfig, provider: string, model: string): (Price & {subscription?: boolean}) | undefined {
  return profilePrice(config, provider, model);
}
/** Lookup by the `provider/model` key used in usage records. */
export function priceFor(config: PriceConfig, key: string): Price | undefined {
  const at = key.indexOf('/');
  return at < 0 ? modelPrice(config, '', key) : modelPrice(config, key.slice(0, at), key.slice(at + 1));
}
/** The ledger form of one provider-reported usage, priced when a price is known (see `runtime/messages.ts:turnUsageSchema`). */
export function turnUsageOf(usage: NonNullable<ModelTurn['usage']>, identity: string, config?: PriceConfig): TurnUsage | undefined {
  if (!Number.isFinite(usage.input + usage.output) || usage.input < 0 || usage.output < 0) return undefined;
  const key = modelKey(identity), at = key.indexOf('/');
  const reasoning = usage.reasoning;
  const entry = {input: usage.input, output: usage.output, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0, ...(usage.cacheWrite1h ? {cacheWrite1h: usage.cacheWrite1h} : {}),
    ...(reasoning !== undefined && Number.isFinite(reasoning) && reasoning >= 0 ? {reasoning} : {}),
    provider: at < 0 ? '' : key.slice(0, at), model: at < 0 ? key : key.slice(at + 1)};
  const cost = config && entry.cacheRead + entry.cacheWrite <= entry.input
    ? costOf([{id: 'turn', category: 'task', input: entry.input, output: entry.output, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite, ...(entry.cacheWrite1h ? {cacheWrite1h: entry.cacheWrite1h} : {}), model: key}], config) : undefined;
  return {...entry, ...(usage.estimated ? {estimated: true as const} : {}), ...(cost ? {cost: cost.amount, currency: cost.currency} : {})};
}
/** One prompt selects one card, including cached input. A threshold is exclusive, not a marginal bracket. */
export function ratesForPrompt(card: Price, tokens: number): Price {
  let hit: NonNullable<Price['tiers']>[number] | undefined;
  for (const tier of card.tiers ?? []) if (tokens > tier.above && (!hit || tier.above > hit.above)) hit = tier;
  return hit ? {...card, ...hit} : card;
}
export interface Cost {readonly amount: number; readonly currency: string; readonly partial: boolean}
/** Sums priced usage. Missing cache rates fall back to the input rate (partial); records with no price are skipped (partial). Undefined when nothing could be priced. */
export function costOf(records: readonly UsageRecord[], config: PriceConfig, skip: (provider: string) => boolean = () => false): Cost | undefined {
  let amount = 0, currency: string | undefined, partial = false, priced = 0;
  const prices = new Map<string, Price | null | undefined>();
  for (const record of records) {
    if (!prices.has(record.model)) {
      const key = modelKey(record.model);
      prices.set(record.model, skip(key.split('/')[0] ?? '') ? null : priceFor(config, key));
    }
    const card = prices.get(record.model);
    if (card === null) continue;
    const price = card && ratesForPrompt(card, record.input);
    if (!price || price.input === undefined && price.output === undefined || currency && currency !== price.currency) {partial = true; continue;}
    currency ??= price.currency;
    const input = price.input;
    if (input === undefined && record.input > 0 || price.output === undefined && record.output > 0) {partial = true;}
    if ((record.cacheRead > 0 && price.cache_read === undefined) || (record.cacheWrite > 0 && price.cache_write === undefined)) partial = true;
    const fresh = Math.max(0, record.input - record.cacheRead - record.cacheWrite);
    // Writes the provider reports as 1-hour cost 2x input; the rest are 5-minute writes at the `cache_write` rate (1.25x).
    const hourly = Math.min(record.cacheWrite1h ?? 0, record.cacheWrite), hourlyRate = price.cache_write_1h ?? (input !== undefined ? input * 2 : price.cache_write ?? 0);
    if (hourly > 0 && price.cache_write_1h === undefined && input === undefined) partial = true;
    amount += (fresh * (input ?? 0) + record.output * (price.output ?? 0) + record.cacheRead * (price.cache_read ?? input ?? 0) +
      (record.cacheWrite - hourly) * (price.cache_write ?? input ?? 0) + hourly * hourlyRate) / 1e6;
    priced++;
  }
  return priced && currency ? {amount, currency, partial} : undefined;
}
