import {readFile, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {parse} from 'smol-toml';
import {z} from 'zod';
import {effortInName, effortSchema, isOpenAiReasoningModel, preferenceSchema, StateFile} from './model-preferences.js';
import {hooksSchema, mcpServerSchema} from '../extensions/config.js';
import {defaultPalette, hexColorSchema} from './theme-palette.js';
import {projectDataDir} from './project-data.js';
import {MODEL_OVERRIDES_FILE, modelOverridesSchema, overrideModelParams, splitOverrideKey} from './model-overrides.js';
import {modelCapacities} from '../providers/model-capacities.js';
import {modelTable, thinkingHint} from '../providers/model-table.js';
import {CustomProviderStorage} from '../providers/custom-storage.js';

/** Default output cap when `max_tokens` is unset for non-thinking models or models with unknown capacity. */
export const DEFAULT_MAX_TOKENS = 16384;
/** Default output cap when `max_tokens` is unset for thinking models with a higher known capacity. */
export const DEFAULT_REASONING_MAX_TOKENS = 65536;
export const DEFAULT_REASONING_SOFT_CAP = 64_000;
/** Upper bound when escalating `max_tokens` after a reply is cut off at a smaller output limit while thinking (same as `DEFAULT_REASONING_MAX_TOKENS`). */
export const ESCALATED_MAX_TOKENS = DEFAULT_REASONING_MAX_TOKENS;

export const priceSchema = z.object({currency: z.string().min(1).default('USD'),
  input: z.number().finite().nonnegative().optional(), output: z.number().finite().nonnegative().optional(),
  cache_read: z.number().finite().nonnegative().optional(), cache_write: z.number().finite().nonnegative().optional(),
  /** Rate for 1-hour cache writes (Anthropic); unset means twice `input`. `cache_write` is the 5-minute rate. */
  cache_write_1h: z.number().finite().nonnegative().optional()});
export const cacheRetentionSchema = z.enum(['short', 'long']);
const cacheTtlSchema = z.number().finite().positive();
export const toolDiscoverySchema = z.enum(['auto', 'none', 'anthropic', 'openai-responses']);
const capacitySchema = z.object({
  tool_discovery: toolDiscoverySchema.optional(),
  prompt_cache_key: z.boolean().optional(),
  stream_thoughts: z.boolean().optional(),
  cache_retention: cacheRetentionSchema.optional(),
  /** Seconds the gateway keeps a prompt cache entry. Anthropic lifetimes follow `cache_retention`; for other protocols unset means unknown, which is never treated as expired. */
  cache_ttl_seconds: cacheTtlSchema.optional(),
  thinking_protocol: z.enum(['deepseek', 'anthropic-budget', 'anthropic-adaptive', 'reasoning-effort']).optional(),
  thinking_levels: z.array(effortSchema).min(1).optional(), prices: priceSchema.optional(),
  context_window: z.number().int().min(256).optional(),
  max_output_tokens: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  reasoning_soft_cap: z.number().int().nonnegative().optional(),
  /** Most images one request may carry; Anthropic Messages defaults to 100, other protocols have no default. */
  max_images: z.number().int().positive().optional(),
});
/** Declares which built-in model catalog (see `src/providers/model-table.ts`) a custom gateway mirrors, plus id aliases for names the catalog does not list. */
export const catalogSchema = z.object({
  mirror: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  aliases: z.record(z.string().min(1), z.string().min(1)).default({}),
  subscription: z.boolean().optional(),
}).strict();
/** Context keys of earlier versions. Config files and actor profiles that still carry them load unchanged: the keys are accepted and ignored. */
export const RETIRED_CONTEXT_KEYS = ['keep_index_lines', 'task_end_floor_ratio', 'compact_accept_ratio', 'round_memory'] as const;
export const contextPolicySchema = z.object({
  keep_recent_rounds: z.number().int().nonnegative().default(2),
  keep_recent_tools: z.number().int().nonnegative().default(2),
  reserve_tokens: z.number().int().nonnegative().default(32768),
  high_watermark_ratio: z.number().positive().lt(1).default(0.8),
  low_watermark_ratio: z.number().positive().lt(1).default(0.5),
  max_budget_tokens: z.number().int().positive().optional(),
  target_budget_tokens: z.number().int().positive().optional(),
  summary_provider: z.string().min(1).optional(),
  summary_model: z.string().min(1).optional(),
  /** Let the harvest fork write an overview of the older closed rounds just before the prompt cache expires; applied only once the cache really expired. */
  cliff_compaction: z.boolean().default(true),
}).refine(policy => !policy.max_budget_tokens || !policy.target_budget_tokens || policy.target_budget_tokens < policy.max_budget_tokens,
  'target_budget_tokens must be less than max_budget_tokens');
export type ContextPolicy = z.infer<typeof contextPolicySchema>;
const legacyThemeDefaults = {user: defaultPalette.user, accent: defaultPalette.accent};
/** `[theme]` keeps `user` and `accent`. The retired `dream_collapsed` / `dream_expanded` (the old light dream card) are accepted and dropped on load like any unknown key; they are never read or written. */
export const themeSchema = z.object({
  user: hexColorSchema.default(legacyThemeDefaults.user),
  accent: hexColorSchema.default(legacyThemeDefaults.accent),
}).default(legacyThemeDefaults);
export type ThemeConfig = z.infer<typeof themeSchema>;
/** `[automa]`: how wide one dispatch may be and how many workers run at once. `max_parallel` is the older key, still the default concurrency of a dispatch. */
export const automaConfigSchema = z.object({
  context_signal: z.enum(['off', 'shadow', 'on']).default('shadow'),
  /** Jobs of one dispatch that run at once when the call and the style set no `parallel`. */
  max_parallel: z.number().int().min(1).max(32).default(4),
  /** Most jobs one Automa call may carry. */
  max_per_dispatch: z.number().int().min(1).max(32).default(16),
  /** Workers running at once across the whole session; the rest queue. */
  max_running: z.number().int().min(1).max(64).default(24),
  /** Forks (`fork: true` jobs) one dispatcher runs at once; the rest queue. A fork costs about ten times a worker, so the limit is small. */
  max_forks_running: z.number().int().min(1).max(8).default(3),
});
const modelKindsSchema =z.record(z.string().min(1), z.enum(['openai_compat', 'anthropic']));
export const DEFAULT_WEB_CONFIG = {backend: 'auto', keyless: true, exa_key_env: 'EXA_API_KEY'} as const;

const schema = z.object({
  theme: themeSchema,
  permissions: z.object({mode: z.enum(['default', 'auto', 'creative']).default('auto'), readonly_concurrency: z.number().int().min(1).max(8).default(4)}).default({mode: 'auto', readonly_concurrency: 4}),
  mcp: z.object({playwright: z.boolean().default(true), servers: z.record(z.string().min(1), mcpServerSchema).default({})})
    .default({playwright: true, servers: {}}),
  hooks: hooksSchema.default({enabled: false, timeout_s: 5, entries: []}),
  context: contextPolicySchema.default({keep_recent_rounds: 2, keep_recent_tools: 2, reserve_tokens: 32768, high_watermark_ratio: 0.8, low_watermark_ratio: 0.5, cliff_compaction: true}),
  models: z.record(z.string(), capacitySchema).default({}),
  catalogs: z.record(z.string().min(1), catalogSchema).default({}),
  provider: z.object({
    context_window: capacitySchema.shape.context_window, max_output_tokens: capacitySchema.shape.max_output_tokens, max_images: capacitySchema.shape.max_images,
    thinking_effort: effortSchema.default('auto'),
    name: z.string().default('openai'), model: z.string().default(''),
    base_url: z.string().url().optional(), api_key_env: z.string().optional(),
    auth_file: z.string().min(1).optional(), auth_provider: z.string().min(1).optional(),
    tool_discovery: toolDiscoverySchema.optional(),
    prompt_cache_key: z.boolean().optional(),
    stream_thoughts: z.boolean().optional(),
    cache_retention: cacheRetentionSchema.optional(),
    cache_ttl_seconds: cacheTtlSchema.optional(),
    kind: z.enum(['openai_compat', 'anthropic']).optional(),
    model_kinds: modelKindsSchema.optional(),
    api: z.enum(['completions', 'responses']).optional(),
    temperature: z.number().min(0).max(2).default(0.2),
    max_tokens: z.number().int().positive().optional(),
    reasoning_soft_cap: z.number().int().nonnegative().optional(),
    timeout: z.number().positive().default(600),
  }).default({thinking_effort: 'auto', name: 'openai', model: '', temperature: 0.2, timeout: 600}),
  automa: automaConfigSchema.prefault({}),
  /**
   * Anamnesis, the memory keeper: `recap` writes a note for the returning user, `dream` keeps memory and learned skills. Both run only as a harvest of an actor's
   * prompt cache just before it expires; the switches gate the parts of that harvest. `recap_idle_minutes` and `dream_idle_minutes` of earlier versions
   * (the retired idle clocks) are accepted and ignored.
   */
  anamnesis: z.object({
    recap: z.boolean().default(true),
    dream: z.boolean().default(true),
  }).default({recap: true, dream: true}),
  web: z.strictObject({
    backend: z.enum(['auto', 'native', 'exa', 'exa-free', 'duckduckgo']).default(DEFAULT_WEB_CONFIG.backend),
    keyless: z.boolean().default(DEFAULT_WEB_CONFIG.keyless),
    exa_key_env: z.string().trim().min(1).default(DEFAULT_WEB_CONFIG.exa_key_env),
  }).default(DEFAULT_WEB_CONFIG),
  kernel: z.object({
    max_iterations: z.number().int().nonnegative().default(0),
    max_retries: z.number().int().nonnegative().max(10).default(3),
    /** Replay an idle actor's last request shortly before its short prompt cache expires, only while it is certain to wake again. */
    cache_keepalive: z.boolean().default(true),
    /** Minutes after the last real request that the Director's cache is kept warm for a returning human (0 never warms for the human). Waits for another actor are not limited by it. */
    away_keepalive_minutes: z.number().nonnegative().max(24 * 60).default(60),
    /** A foreground Shell command still running after this many seconds moves to the background in place and notifies its actor when it ends (0 never). `sleep` is exempt. */
    shell_auto_background_seconds: z.number().nonnegative().max(3600).default(120),
    /** A companion activity is looked at by the Director after this many minutes of work time (waiting for the human or another actor excluded), then at double that, and so on; 0 never. Nothing is stopped. */
    check_after_minutes: z.number().nonnegative().max(24 * 60).default(20),
    /** Record one small hash-and-size line per model request (`<session>/requests/<actor>.fingerprints.jsonl`) so cache misses can be explained afterwards. Never message text. */
    request_fingerprints: z.boolean().default(true),
    /** Staged guard for runaway thinking without acting (Stage 1 Notice, Stage 2 Interrupt, Stage 3 Downgrade). */
  }).default({max_iterations: 0, max_retries: 3, cache_keepalive: true, away_keepalive_minutes: 60, shell_auto_background_seconds: 120, check_after_minutes: 20, request_fingerprints: true}),
  providers: z.record(z.string(), z.object({
    tool_discovery: toolDiscoverySchema.optional(),
    prompt_cache_key: z.boolean().optional(),
    stream_thoughts: z.boolean().optional(),
    cache_retention: cacheRetentionSchema.optional(),
    cache_ttl_seconds: cacheTtlSchema.optional(),
    kind: z.enum(['openai_compat', 'anthropic']).default('openai_compat'),
    model_kinds: modelKindsSchema.optional(),
    api: z.enum(['completions', 'responses']).optional(),
    base_url: z.string().url(), api_key_env: z.string().optional(), default_model: z.string().optional(),
    max_tokens: z.number().int().positive().optional(),
    reasoning_soft_cap: z.number().int().nonnegative().optional(),
    auth_file: z.string().min(1).optional(), auth_provider: z.string().min(1).optional(),
    /** Requests of this provider in flight at once (actors and workers together); unset means no ceiling. */
    max_concurrent_requests: z.number().int().min(1).max(256).optional(),
  })).default({}),
});
export type Config = z.infer<typeof schema>;
/** Case-insensitive model id match where `*` stands for any run of characters (`claude-*`). */
export function matchesModelPattern(pattern: string, model: string): boolean {
  const source = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + source + '$', 'i').test(model);
}
export interface ModelSettings {
  api?: 'completions' | 'responses' | undefined;
  /** Protocol of this model after `model_kinds` routing. */
  kind: 'openai_compat' | 'anthropic';
  /** Protocol of the provider as a whole (model listing and credentials), before per-model routing. */
  providerKind?: 'openai_compat' | 'anthropic';
  baseUrl: string; model: string; key: string;
  temperature: number; maxTokens: number; timeoutMs: number; thinkingControl?: boolean;
  reasoningSoftCap?: number;
  /** Explicit `max_tokens` configured on model, active provider, or named provider; unset lets defaults scale with known capacity. */
  explicitMaxTokens?: number | undefined;
  /** Known model output capacity ceiling, when available; allows single-request cutoff escalation without exceeding the API limit. */
  maxOutput?: number | undefined;
  thinkingEffort?: import('./model-preferences.js').ThinkingEffort;
  thinkingProtocol?: 'deepseek' | 'anthropic-budget' | 'anthropic-adaptive' | 'reasoning-effort';
  toolDiscovery?: z.infer<typeof toolDiscoverySchema>;
  /** Explicit opt in or out of `prompt_cache_key`; unset means on for the official OpenAI endpoint only. */
  promptCacheKey?: boolean | undefined;
  /** Explicit `stream_thoughts`: ask an OpenAI-compatible Chat endpoint to stream thought summaries (`google.thinking_config.include_thoughts`). Unset or false sends nothing. */
  streamThoughts?: boolean | undefined;
  /** Explicit `cache_retention` of the model or provider. Unset leaves the per-actor and role default (Anthropic TTL) and sends nothing to OpenAI. */
  cacheRetention?: z.infer<typeof cacheRetentionSchema> | undefined;
  /** Explicit `cache_ttl_seconds` of the model or provider, in milliseconds; unset means the gateway's cache lifetime is unknown. */
  cacheTtlMs?: number | undefined;
  thinkingLevels?: readonly import('./model-preferences.js').ThinkingEffort[];
}
/**
 * Provider templates (kept under the historical name `presets`): a built-in shortcut with a fixed official endpoint and protocol.
 * A template is not a provider by itself; it becomes one when the user saves a record for it (`catalog: true` in the provider store).
 * `account` marks an account-only template: its credential is a browser account sign-in (OAuth), it has no API-key flow and no `api_key_env`.
 * `accountSibling` lets an API-key template name the account template for the same vendor (the /login list then reminds the user that the account is signed in).
 * `family` names the model catalog the template shares with others (capacity table, reasoning protocol); unset means its own name.
 */
export const presets: Record<string, {kind: ModelSettings['kind']; base_url: string; api_key_env?: string; model_kinds?: Record<string, ModelSettings['kind']>; account?: boolean; accountSibling?: string; family?: string; description: string; listed?: false}> = {
  deepseek: {kind: 'openai_compat', base_url: 'https://api.deepseek.com', api_key_env: 'DEEPSEEK_API_KEY', description: 'DeepSeek official API'},
  openai: {kind: 'openai_compat', base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY', accountSibling: 'openai-auth', description: 'OpenAI API (pay-as-you-go)'},
  // Account-only: ChatGPT OAuth always speaks streaming Responses on this endpoint (decided from the credential at request time, `http.ts:createProvider()`).
  'openai-auth': {kind: 'openai_compat', base_url: 'https://api.openai.com/v1', account: true, family: 'openai', description: 'ChatGPT account (subscription)'},
  // A user's local proxy, not a built-in provider: `listed: false` keeps its endpoint knowledge (default URL, the Claude routing below) without offering it as a template.
  // The local proxy serves Claude over the native Messages endpoint too; its OpenAI view of Claude intermittently mislabels the answer as reasoning.
  antigravity: {kind: 'openai_compat', base_url: 'http://127.0.0.1:8045/v1', model_kinds: {'claude-*': 'anthropic'}, description: 'Local Antigravity proxy on port 8045', listed: false},
  anthropic: {kind: 'anthropic', base_url: 'https://api.anthropic.com/v1', api_key_env: 'ANTHROPIC_API_KEY', description: 'Anthropic Claude API'},
};
/**
 * Names that older configs and saved selections may still use for a template. They are never listed; they resolve to the template's endpoint values
 * (`openai-compatible` was a duplicate of `openai`). A provider the user defined under such a name (with its own `base_url` or a `[providers.<name>]` entry) is not an alias.
 */
export const legacyTemplateNames: Record<string, string> = {'openai-compatible': 'openai'};
function templateName(name: string, defined: boolean): string {return !defined && Object.hasOwn(legacyTemplateNames, name) ? legacyTemplateNames[name]! : name;}
/** Every listed template name, whether or not the user set it up. Entries with `listed: false` are known endpoints only (see `presets`). */
export function templateNames(): string[] {return Object.entries(presets).filter(([, template]) => template.listed !== false).map(([name]) => name);}
/** Template-declared catalog namespace: `openai-auth` shares the `openai` capacity table and reasoning protocol. */
export function providerFamily(name: string): string {return Object.hasOwn(presets, name) ? presets[name]!.family ?? name : name;}
/** Account-only templates (browser sign-in, no API key). */
export function accountTemplateNames(): string[] {return Object.entries(presets).filter(([, template]) => template.account).map(([name]) => name);}
function pathKey(path: string): string {return process.platform === 'win32' ? path.toLowerCase() : path;}
function merge(left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> {
  const result = {...left};
  for (const [key, value] of Object.entries(right)) {
    if (key === 'api_key') throw new Error('Use api_key_env; config files do not store keys');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      let previous = result[key] && typeof result[key] === 'object' ? result[key] as Record<string, unknown> : {};
      const update = value as Record<string, unknown>;
      // When the provider identity changes, do not inherit the previous endpoint's address, model or credentials.
      if (key === 'provider' && typeof update.name === 'string' && typeof previous.name === 'string' && update.name !== previous.name) {
        previous = Object.fromEntries(Object.entries(previous).filter(([field]) => ['temperature', 'max_tokens', 'timeout', 'thinking_effort'].includes(field)));
      } else if (key === 'provider' && typeof update.model === 'string' && typeof previous.model === 'string' && update.model !== previous.model) {
        previous = Object.fromEntries(Object.entries(previous).filter(([field]) => !['context_window', 'max_output_tokens', 'max_images'].includes(field)));
      }
      result[key] = merge(previous, update);
    } else result[key] = value;
  }
  return result;
}
/** `/settings` choices that live beside the TOML files (`~/.logox/kernel-preferences.json`); the keys are the `[kernel]` keys they override, plus `cliff_compaction`, which overrides `[context] cliff_compaction`. */
export const kernelPreferenceSchema = z.strictObject({version: z.literal(1), cliff_compaction: z.boolean().optional(), cache_keepalive: z.boolean().optional(), away_keepalive_minutes: z.number().nonnegative().max(24 * 60).optional(), shell_auto_background_seconds: z.number().nonnegative().max(3600).optional(), check_after_minutes: z.number().nonnegative().max(24 * 60).optional()});
export type KernelPreference = z.infer<typeof kernelPreferenceSchema>;
export async function loadConfig(cwd: string, overrides: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env, home = homedir(), projectBoundary?: string,
  diagnostic: (message: string) => void = message => {process.stderr.write(message + '\n');}): Promise<Config> {
  const ancestors: string[] = [];
  let directory = resolve(cwd);
  for (;;) {
    ancestors.unshift(directory);
    if (projectBoundary && pathKey(directory) === pathKey(resolve(projectBoundary))) break;
    const parent = dirname(directory);
    if (directory === parent) break;
    directory = parent;
  }
  const actualHome = pathKey(await realpath(homedir()));
  const projectDirectories = (await Promise.all(ancestors.map(path => realpath(path)))).filter(path => pathKey(path) !== actualHome);
  const files = [
    join(home, '.logox', 'config.toml'),
    ...projectDirectories.flatMap(path => [
      join(path, '.logox', 'config.toml'),
    ]),
  ];
  let raw: Record<string, unknown> = {};
  const loaded = new Set<string>();
  for (const file of files) {
    let content: string;
    try {
      const canonical = pathKey(await realpath(file));
      if (loaded.has(canonical)) continue;
      loaded.add(canonical);
      content = await readFile(file, 'utf8');
    }
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error;}
    try {raw = merge(raw, parse(content, {unsafeKeyBehaviour: 'throw'}));}
    catch {throw new Error('Invalid config: ' + file + ' (check TOML format and api_key_env)');}
  }
  // Saved provider records (`~/.logox/custom-providers.json`) must load before the saved model selection is validated;
  // otherwise a custom endpoint saved in `model-preferences.json` throws `Unknown provider` here and gets dropped on restart.
  try {
    const savedProviders = await new CustomProviderStorage(join(home, '.logox', 'custom-providers.json')).list();
    if (savedProviders.length) {
      const existingProviders = raw.providers && typeof raw.providers === 'object' && !Array.isArray(raw.providers)
        ? raw.providers as Record<string, unknown>
        : {};
      const mergedProviders: Record<string, unknown> = {...existingProviders};
      for (const record of savedProviders) {
        if (['__proto__', 'constructor', 'prototype'].includes(record.name)) continue;
        const current = mergedProviders[record.name];
        const existing = current && typeof current === 'object' && !Array.isArray(current) ? current as Record<string, unknown> : undefined;
        const template = record.catalog && Object.hasOwn(presets, record.name) ? presets[record.name] : undefined;
        const api = record.api ?? (record.kind === 'anthropic' ? undefined : existing?.api);
        const defaultModel = record.default_model ?? existing?.default_model;
        mergedProviders[record.name] = {
          ...existing,
          kind: record.kind,
          base_url: record.base_url,
          ...(template?.api_key_env && !existing?.api_key_env ? {api_key_env: template.api_key_env} : {}),
          ...(defaultModel !== undefined ? {default_model: defaultModel} : {}),
          ...(api !== undefined ? {api} : {}),
        };
      }
      raw = {...raw, providers: mergedProviders};
    }
  } catch {}
  try {
    const prefPaths = [
      join(projectDataDir(await realpath(cwd).catch(() => cwd), home), 'state', 'model-preferences.json'),
      // The location before the project data folder existed; read until the startup move has run.
      join(cwd, '.logox', 'state', 'model-preferences.json'),
      join(home, '.logox', 'model-preferences.json'),
    ];
    let previous: z.infer<typeof preferenceSchema> | undefined;
    for (const p of prefPaths) {
      previous = await new StateFile(p, preferenceSchema).read();
      if (previous) break;
    }
    if (previous) {
      const candidate = merge(raw, {provider: {name: previous.provider, model: previous.model, thinking_effort: previous.effort}});
      modelSettings(schema.parse(candidate), env);
      raw = candidate;
    }
  } catch {diagnostic('The last model selection is unreadable or invalid; using config instead. The original state file is preserved.');}
  // Kernel switches saved from /settings win over the TOML files (like the last model selection) and lose to the environment and overrides.
  try {
    const kernel = await new StateFile(join(home, '.logox', 'kernel-preferences.json'), kernelPreferenceSchema).read();
    if (kernel?.cliff_compaction !== undefined) raw = merge(raw, {context: {cliff_compaction: kernel.cliff_compaction}});
    if (kernel) raw = merge(raw, {kernel: {...(kernel.cache_keepalive !== undefined ? {cache_keepalive: kernel.cache_keepalive} : {}),
      ...(kernel.away_keepalive_minutes !== undefined ? {away_keepalive_minutes: kernel.away_keepalive_minutes} : {}),
      ...(kernel.shell_auto_background_seconds !== undefined ? {shell_auto_background_seconds: kernel.shell_auto_background_seconds} : {}),
      ...(kernel.check_after_minutes !== undefined ? {check_after_minutes: kernel.check_after_minutes} : {})}});
  } catch {diagnostic('The saved kernel settings are unreadable or invalid; using config instead. The original state file is preserved.');}
  // Per-model overrides saved from `/model` (`~/.logox/model-overrides.json`) win over TOML files and lose to env/CLI overrides.
  try {
    const overridesFile = await new StateFile(join(home, '.logox', MODEL_OVERRIDES_FILE), modelOverridesSchema).read();
    if (overridesFile) {
      for (const [key, entry] of Object.entries(overridesFile.models)) {
        const split = splitOverrideKey(key);
        if (!split) continue;
        if (entry.alias) raw = merge(raw, {catalogs: {[split.provider]: {aliases: {[split.model]: entry.alias}}}});
        const params = overrideModelParams(entry);
        if (Object.keys(params).length) raw = merge(raw, {models: {[key]: params}});
      }
    }
  } catch {diagnostic('The saved model overrides are unreadable or invalid; using config instead. The original state file is preserved.');}
  let environment: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith('LOGOX__') || value === undefined) continue;
    const path = key.slice(7).toLowerCase().split('__');
    if (path.some(part => !part || ['__proto__', 'constructor', 'prototype', 'api_key'].includes(part))) throw new Error('Invalid environment config key');
    const update: Record<string, unknown> = {};
    let cursor = update;
    for (const part of path.slice(0, -1)) {cursor[part] = {}; cursor = cursor[part] as Record<string, unknown>;}
    cursor[path.at(-1)!] = ['name', 'model', 'base_url', 'api_key_env', 'kind', 'default_model', 'auth_file', 'auth_provider'].includes(path.at(-1)!) ? value : /^(true|false)$/.test(value) ? value === 'true' : /^\d+(\.\d+)?$/.test(value) ? Number(value) : value;
    environment = merge(environment, update);
  }
  return withLegacyNames(schema.parse(merge(merge(raw, environment), overrides)));
}
/** Resolves a legacy template name in the selection (and its declared `[models]` keys) to the template it duplicated; silent, never listed. */
function withLegacyNames(config: Config): Config {
  const name = config.provider.name;
  const alias = templateName(name, Boolean(config.provider.base_url || config.providers[name]));
  const models = Object.fromEntries(Object.entries(config.models).map(([key, value]) => {
    const [provider] = key.split('/', 1);
    return provider !== undefined && Object.hasOwn(legacyTemplateNames, provider) && !config.providers[provider] ? [legacyTemplateNames[provider] + key.slice(provider.length), value] : [key, value];
  }));
  return {...config, models: {...models, ...config.models}, provider: alias === name ? config.provider : {...config.provider, name: alias}};
}
/** Known output capacity from explicit config, non-inferred catalog rows, built-in table and name heuristics (never low-confidence inferred rows). */
export function resolveKnownMaxOutput(options: {
  readonly providerName: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly providerMaxOutput?: number | undefined;
  readonly modelMaxOutput?: number | undefined;
  readonly learnedMaxOutput?: number | undefined;
  readonly tableMaxOutput?: number | undefined;
}): number | undefined {
  const {providerName, model, baseUrl, providerMaxOutput, modelMaxOutput, learnedMaxOutput, tableMaxOutput} = options;
  if (!model) return providerMaxOutput ?? modelMaxOutput ?? learnedMaxOutput;
  const base = modelCapacities[providerFamily(providerName) + '/' + model] ?? modelCapacities['openai/' + model];
  const isAntigravity = providerName === 'antigravity' || baseUrl.includes('8045');
  const cleanModel = model.toLowerCase();
  const isReasoning = isOpenAiReasoningModel(cleanModel);
  const isClaudeOrGemini = cleanModel.includes('gemini') || cleanModel.includes('claude');
  const defaultOutput = isAntigravity && cleanModel.includes('claude') ? 128_000
    : isClaudeOrGemini ? 64_000
    : isReasoning ? 128_000
    : cleanModel.includes('gpt-4') ? 16_384
    : undefined;
  return providerMaxOutput ?? modelMaxOutput ?? learnedMaxOutput ?? tableMaxOutput ?? base?.maxOutput ?? defaultOutput;
}

/** Resolves the per-request output token cap: explicit `max_tokens` always wins (clamped to known capacity); otherwise reasoning models scale up to `DEFAULT_REASONING_MAX_TOKENS` and others stay at `DEFAULT_MAX_TOKENS` (or smaller known capacity). */
export function resolveMaxTokens(options: {
  readonly explicitMaxTokens?: number | undefined;
  readonly maxOutput?: number | undefined;
  readonly hasThinking: boolean;
}): number {
  const {explicitMaxTokens, maxOutput, hasThinking} = options;
  if (explicitMaxTokens !== undefined) {
    return maxOutput !== undefined ? Math.min(explicitMaxTokens, maxOutput) : explicitMaxTokens;
  }
  if (hasThinking && maxOutput !== undefined) {
    return Math.min(maxOutput, DEFAULT_REASONING_MAX_TOKENS);
  }
  return maxOutput !== undefined ? Math.min(maxOutput, DEFAULT_MAX_TOKENS) : DEFAULT_MAX_TOKENS;
}

export function modelSettings(config: Config, env: NodeJS.ProcessEnv = process.env): ModelSettings {
  const provider = config.provider;
  const template = templateName(provider.name, Boolean(provider.base_url || config.providers[provider.name]));
  const selected = config.providers[provider.name] ?? presets[template];
  if (!selected && !provider.base_url) throw new Error('Unknown provider: ' + provider.name);
  const baseUrl = provider.base_url ?? selected!.base_url;
  const keyEnv = provider.api_key_env ?? selected?.api_key_env;
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Model URL must be an HTTP(S) address without credentials');
  const model = provider.model || (selected && 'default_model' in selected ? selected.default_model ?? '' : '');
  const declared = config.models[provider.name + '/' + model];
  const official = baseUrl.replace(/\/$/, '') === presets[template]?.base_url.replace(/\/$/, '');
  const cleanModel = model.toLowerCase();
  const cleanProvider = provider.name.toLowerCase();
  const providerKind = provider.kind ?? selected?.kind ?? 'openai_compat';
  // Explicit `[provider] kind` pins the whole provider; otherwise the first matching `model_kinds` pattern routes this model. Preset routes apply only to the preset's own endpoint.
  const routes = provider.kind ? undefined : provider.model_kinds ?? config.providers[provider.name]?.model_kinds ?? (official ? presets[template]?.model_kinds : undefined);
  const kind = routes ? Object.entries(routes).find(([pattern]) => matchesModelPattern(pattern, model))?.[1] ?? providerKind : providerKind;
  const toolDiscovery = declared?.tool_discovery ?? provider.tool_discovery ?? config.providers[provider.name]?.tool_discovery ?? 'auto';
  if (toolDiscovery === 'anthropic' && kind !== 'anthropic') throw new Error('Anthropic tool discovery requires the Anthropic message protocol.');
  if (toolDiscovery === 'openai-responses' && kind !== 'openai_compat') throw new Error('OpenAI Responses discovery requires the OpenAI protocol.');
  const tableHit = model ? modelTable.resolve(provider.name, model, {catalogs: config.catalogs, baseUrl, oauth: Boolean(presets[template]?.account)}) : undefined;
  const aliasModel = tableHit?.confidence === 'alias' ? tableHit.model : undefined;
  const aliasProtocol = aliasModel
    ? (aliasModel.catalog === 'deepseek' || aliasModel.id.toLowerCase().includes('deepseek')) && kind === 'openai_compat' ? 'deepseek'
      : aliasModel.catalog === 'anthropic' && kind === 'anthropic'
        ? (/^claude-(opus-4-[678]|sonnet-4-6|opus-5|sonnet-5|fable)/i.test(aliasModel.id) ? 'anthropic-adaptive' : 'anthropic-budget')
      : aliasModel.reasoning && kind === 'openai_compat' ? 'reasoning-effort'
      : undefined
    : undefined;
  const protocol = declared?.thinking_protocol ?? (
    official && provider.name === 'deepseek' && ['deepseek-flash', 'deepseek-v4-pro'].includes(model) ? 'deepseek'
    : (official && provider.name === 'anthropic' || kind !== providerKind && kind === 'anthropic') && /^claude-(opus-4-[678]|sonnet-4-6|opus-5|sonnet-5|fable)/i.test(model) ? 'anthropic-adaptive'
    : (provider.name === 'anthropic' || cleanModel.includes('claude')) && kind === 'anthropic' ? 'anthropic-budget'
    : (cleanProvider === 'deepseek' || cleanModel.includes('deepseek') || cleanModel.includes('reasoner') || cleanModel.includes('r1')) && kind === 'openai_compat' ? 'deepseek'
    : providerFamily(template) === 'openai' && isOpenAiReasoningModel(model) ? 'reasoning-effort'
    : (cleanProvider === 'antigravity' || url.port === '8045' || cleanModel.includes('gemini') || cleanModel.includes('thinking')) && kind === 'openai_compat' ? 'reasoning-effort'
    : aliasProtocol);
  if ((protocol?.startsWith('anthropic-') && kind !== 'anthropic') || ((protocol === 'deepseek' || protocol === 'reasoning-effort') && kind !== 'openai_compat')) throw new Error('thinking_protocol does not match the provider kind');
  const promptCacheKey = declared?.prompt_cache_key ?? provider.prompt_cache_key ?? config.providers[provider.name]?.prompt_cache_key;
  const streamThoughts = declared?.stream_thoughts ?? provider.stream_thoughts ?? config.providers[provider.name]?.stream_thoughts;
  const cacheRetention = declared?.cache_retention ?? provider.cache_retention ?? config.providers[provider.name]?.cache_retention;
  const cacheTtl = declared?.cache_ttl_seconds ?? provider.cache_ttl_seconds ?? config.providers[provider.name]?.cache_ttl_seconds;
  const explicitMaxTokens = declared?.max_tokens ?? provider.max_tokens ?? config.providers[provider.name]?.max_tokens;
  const reasoningSoftCap = declared?.reasoning_soft_cap ?? provider.reasoning_soft_cap ?? config.providers[provider.name]?.reasoning_soft_cap ?? DEFAULT_REASONING_SOFT_CAP;
  const thinkingEffort = effortInName(model) ?? provider.thinking_effort;
  const tableMaxOutput = tableHit && tableHit.confidence !== 'inferred' ? tableHit.model.maxOutput : undefined;
  const maxOutput = resolveKnownMaxOutput({providerName: provider.name, model, baseUrl, providerMaxOutput: provider.max_output_tokens, modelMaxOutput: declared?.max_output_tokens, tableMaxOutput});
  const maxTokens = resolveMaxTokens({explicitMaxTokens, maxOutput, hasThinking: Boolean(protocol && thinkingEffort !== 'off')});
  return {kind, providerKind, baseUrl, toolDiscovery, promptCacheKey, ...(streamThoughts !== undefined ? {streamThoughts} : {}), cacheRetention, ...(cacheTtl !== undefined ? {cacheTtlMs: Math.round(cacheTtl * 1000)} : {}), api: provider.api ?? config.providers[provider.name]?.api,
    model, thinkingEffort, reasoningSoftCap,
    ...(protocol ? {
      thinkingProtocol: protocol,
      thinkingLevels: declared?.thinking_levels ?? (
        protocol === 'deepseek'
          ? ['auto', 'off', 'low', 'high', 'max']
          : protocol === 'anthropic-adaptive' && (model.startsWith('claude-opus-') || aliasModel?.id.startsWith('claude-opus-'))
            ? ['auto', 'off', 'low', 'medium', 'high', 'max']
            : protocol === 'reasoning-effort' && (official || config.catalogs[provider.name]?.mirror !== undefined || tableHit?.confidence === 'alias')
              ? ['auto', ...(thinkingHint(tableHit) ?? ['off', 'low', 'medium', 'high'])]
              : ['auto', 'off', 'low', 'medium', 'high']
      ),
    } : {}),
    key: keyEnv ? env[keyEnv] ?? '' : '',
    temperature: provider.temperature, maxTokens, ...(explicitMaxTokens !== undefined ? {explicitMaxTokens} : {}), ...(maxOutput !== undefined ? {maxOutput} : {}), timeoutMs: provider.timeout * 1000,
    ...(provider.name === 'deepseek' && url.hostname === 'api.deepseek.com' ? {thinkingControl: true} : {})};
}
