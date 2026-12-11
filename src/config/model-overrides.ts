import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {effortSchema, StateFile, type ThinkingEffort} from './model-preferences.js';

export const MODEL_OVERRIDES_FILE = 'model-overrides.json';
export const thinkingProtocolSchema = z.enum(['deepseek', 'anthropic-budget', 'anthropic-adaptive', 'reasoning-effort']);
export type ThinkingProtocol = z.infer<typeof thinkingProtocolSchema>;

/** Per-model user configuration saved from the TUI (`~/.logox/model-overrides.json`). */
export const modelOverrideEntrySchema = z.strictObject({
  alias: z.string().min(1).optional(),
  context_window: z.number().int().min(256).optional(),
  max_output_tokens: z.number().int().positive().optional(),
  thinking_protocol: thinkingProtocolSchema.optional(),
  thinking_levels: z.array(effortSchema).min(1).optional(),
  max_images: z.number().int().positive().optional(),
});
export type ModelOverrideEntry = z.infer<typeof modelOverrideEntrySchema>;
export type ModelOverridePatch = {
  readonly alias?: string | undefined;
  readonly context_window?: number | undefined;
  readonly max_output_tokens?: number | undefined;
  readonly thinking_protocol?: ThinkingProtocol | undefined;
  readonly thinking_levels?: readonly ThinkingEffort[] | undefined;
  readonly max_images?: number | undefined;
};

export const modelOverridesSchema = z.strictObject({
  version: z.literal(1),
  models: z.record(z.string().min(1), modelOverrideEntrySchema),
});
export type ModelOverrides = z.infer<typeof modelOverridesSchema>;

const OVERRIDE_PARAM_KEYS = ['context_window', 'max_output_tokens', 'thinking_protocol', 'thinking_levels', 'max_images'] as const;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const modelOverrideKey = (provider: string, model: string): string => provider + '/' + model;
export function splitOverrideKey(key: string): {provider: string; model: string} | undefined {
  const at = key.indexOf('/');
  if (at <= 0 || at === key.length - 1) return undefined;
  const provider = key.slice(0, at), model = key.slice(at + 1);
  if (FORBIDDEN_KEYS.has(provider) || FORBIDDEN_KEYS.has(model)) return undefined;
  return {provider, model};
}

/** Parses a human-entered token count (`1048576`, `1M`, `1.05m`, `256k`, `200,000`) into a positive integer, or undefined if invalid. */
export function parseTokenCount(text: string): number | undefined {
  const clean = text.trim().replace(/[,\s_]+/g, '');
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(clean);
  if (!match) return undefined;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return undefined;
  const unit = match[2]?.toLowerCase();
  const value = Math.round(unit === 'm' ? base * 1_000_000 : unit === 'k' ? base * 1000 : base);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Extracts only the non-empty override fields; returns undefined when nothing is set. */
export function compactOverrideEntry(entry: ModelOverridePatch): ModelOverrideEntry | undefined {
  const next: Record<string, unknown> = {};
  if (entry.alias?.trim()) next.alias = entry.alias.trim();
  if (entry.context_window !== undefined) next.context_window = entry.context_window;
  if (entry.max_output_tokens !== undefined) next.max_output_tokens = entry.max_output_tokens;
  if (entry.thinking_protocol !== undefined) next.thinking_protocol = entry.thinking_protocol;
  if (entry.thinking_levels?.length) next.thinking_levels = [...entry.thinking_levels];
  if (entry.max_images !== undefined) next.max_images = entry.max_images;
  return Object.keys(next).length ? modelOverrideEntrySchema.parse(next) : undefined;
}

/** Splits an override entry into its `[models."p/m"]` parameter fields (omitting `alias`). */
export function overrideModelParams(entry: ModelOverrideEntry | undefined): Record<string, unknown> {
  if (!entry) return {};
  const params: Record<string, unknown> = {};
  for (const key of OVERRIDE_PARAM_KEYS) {
    if (entry[key] !== undefined) params[key] = entry[key];
  }
  return params;
}

/**
 * Persisted user overrides in `~/.logox/model-overrides.json`.
 * Reads tolerate a missing or corrupt file; writes go through atomic locked `StateFile` and never overwrite corrupt JSON.
 */
export class ModelOverrideStore {
  private readonly file: StateFile<ModelOverrides>;
  constructor(readonly path: string) {
    this.file = new StateFile(path, modelOverridesSchema);
  }
  static inHome(home: string): ModelOverrideStore {
    return new ModelOverrideStore(join(home, '.logox', MODEL_OVERRIDES_FILE));
  }
  readSync(): ModelOverrides {
    try {
      return modelOverridesSchema.parse(JSON.parse(readFileSync(this.path, 'utf8').replace(/^\uFEFF/, '')));
    } catch {
      return {version: 1, models: {}};
    }
  }
  getSync(provider: string, model: string): ModelOverrideEntry | undefined {
    return this.readSync().models[modelOverrideKey(provider, model)];
  }
  async patch(provider: string, model: string, patch: ModelOverridePatch): Promise<ModelOverrideEntry | undefined> {
    const key = modelOverrideKey(provider, model);
    let saved: ModelOverrideEntry | undefined;
    await this.file.update(current => {
      const models = {...(current?.models ?? {})};
      const merged = compactOverrideEntry({...(models[key] ?? {}), ...patch});
      if (merged) models[key] = merged;
      else delete models[key];
      saved = merged;
      return {version: 1, models};
    });
    return saved;
  }
  async clear(provider: string, model: string): Promise<void> {
    const key = modelOverrideKey(provider, model);
    await this.file.update(current => {
      const models = {...(current?.models ?? {})};
      delete models[key];
      return {version: 1, models};
    });
  }
}
