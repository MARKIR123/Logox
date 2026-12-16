import {presets, providerFamily, resolveMaxTokens, type Config, type ModelSettings} from '../config/config.js';
import type {ModelRequest} from '../runtime/messages.js';
import {cacheLifetime, type CacheLifetime} from './cache.js';
import {modelTable, priceOf, type Confidence, type Resolution, type TablePrice} from './model-table.js';
import {modelLimits, type ModelLimit, type ServerModel} from './model-limits.js';

export type {ModelLimit, ServerModel};
export interface ProfileOptions {at?: number; cacheRetention?: ModelRequest['cacheRetention']}
type PriceConfig = Pick<Config, 'models'> & Partial<Pick<Config, 'catalogs' | 'provider' | 'providers'>>;
type Rates = NonNullable<Config['models'][string]['prices']>;
/** Deliberately contains neither endpoint nor credentials. Missing fields are unknown, not zero. */
export interface ModelProfile {
  provider: string; model: string;
  context: ModelLimit; output: ModelLimit;
  maxTokens: number; explicitMaxTokens?: number;
  catalog?: {name: string; id: string; confidence: Confidence; version: string};
  prices?: Rates & {tiers?: TablePrice['tiers']; source: 'config' | 'catalog'; subscription: boolean};
  cache?: CacheLifetime & {source: 'config' | 'request' | 'estimate'};
  parameters?: number; parameterSource?: 'config' | 'server';
}

/** A configured card replaces the whole list card: no mixing currencies or filling gaps with guesses. */
function rates(config: PriceConfig, provider: string, model: string, hit: Resolution | undefined, at?: number) {
  const own = config.models[provider + '/' + model]?.prices;
  if (own) return own;
  if (!hit) return undefined;
  const card = priceOf(hit, at);
  // Catalog placeholders (notably subscription-only models) are not evidence that a call is free.
  return card.input || card.output || card.cache_read || card.cache_write ? card : undefined;
}
export function profilePrice(config: PriceConfig, provider: string, model: string, at?: number): Rates | TablePrice | undefined {
  const baseUrl = (config.provider?.name === provider ? config.provider.base_url : undefined) ?? config.providers?.[provider]?.base_url ?? presets[provider]?.base_url;
  const hit = modelTable.trusted(provider, model, {baseUrl, catalogs: config.catalogs, oauth: Boolean(presets[provider]?.account)});
  return rates(config, provider, model, hit, at);
}

export function resolveProfile(config: Config, settings: ModelSettings, server: ServerModel | undefined, oauth: boolean, options: ProfileOptions): ModelProfile {
  const provider = config.provider.name, {model, baseUrl, explicitMaxTokens} = settings;
  const own = config.models[provider + '/' + model];
  const hit = modelTable.trusted(provider, model, {baseUrl, catalogs: config.catalogs, oauth});
  const official = baseUrl.replace(/\/$/, '') === presets[provider]?.base_url.replace(/\/$/, '');
  const {context, output} = modelLimits(config, model, official ? providerFamily(provider) : undefined, hit, server);
  const maxTokens = resolveMaxTokens({explicitMaxTokens, maxOutput: output.effective,
    hasThinking: Boolean(settings.thinkingProtocol && settings.thinkingEffort !== 'off')});
  const prices = rates(config, provider, model, hit, options.at);
  const cache = cacheLifetime(settings, options.cacheRetention ? {cacheRetention: options.cacheRetention} : {});
  const parameters = own?.parameters ?? server?.parameters;
  return {provider, model, context, output, maxTokens, ...(explicitMaxTokens !== undefined ? {explicitMaxTokens} : {}),
    ...(hit ? {catalog: {name: hit.model.catalog, id: hit.model.id, confidence: hit.confidence, version: modelTable.data.version}} : {}),
    ...(prices ? {prices: {...prices, source: own?.prices ? 'config' : 'catalog', subscription: config.catalogs[provider]?.subscription ?? (oauth || !!hit?.subscription)}} : {}),
    ...(cache ? {cache: {...cache, source: settings.cacheTtlMs !== undefined ? 'config' : cache.confidence === 'known' ? 'request' : 'estimate'}} : {}),
    ...(parameters ? {parameters, parameterSource: own?.parameters ? 'config' : 'server'} : {})};
}
