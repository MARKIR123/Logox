import {mkdir, rename, rm, writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {ProviderRegistry} from './registry.js';
import {detectEffortLevels} from '../config/model-grouping.js';
import {displayModelName} from '../config/model-preferences.js';
import {modelMarkStore, type ModelMarkStore} from './model-marks.js';

export const discoveredModelSchema = z.object({
  provider: z.string().min(1),
  id: z.string().min(1),
  window: z.number().int().positive().optional(),
  maxOutput: z.number().int().positive().optional(),
  thinkingLevels: z.array(z.string()).optional(),
  isOffline: z.boolean().optional(),
  lastSeen: z.number().optional(),
});
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;

const cacheSchema = z.object({
  version: z.literal(1),
  updatedAt: z.number(),
  models: z.array(discoveredModelSchema),
});

export class ModelPool {
  private readonly store: {models: DiscoveredModel[]; saving?: Promise<void>};
  private get models() {return this.store.models;}
  private set models(value: DiscoveredModel[]) {this.store.models = value;}

  constructor(
    private readonly registry?: ProviderRegistry,
    readonly cachePath = join(homedir(), '.logox', 'models-store.json'),
    shared?: ModelPool,
  ) {
    this.store = shared?.store ?? {models: []};
    if (!shared) this.loadCacheSync();
  }

  /** Only provider visibility, capacity and network operations depend on the project. */
  forRegistry(registry: ProviderRegistry) {
    return new ModelPool(registry, this.cachePath, this);
  }

  /** The tier and vision marks beside this pool's store (`model-tiers.json`); one instance per directory. */
  get marks(): ModelMarkStore {return modelMarkStore(dirname(this.cachePath));}

  setMockModels(models: DiscoveredModel[]): void {
    this.models = [...models];
  }

  /** Drop one provider's cached models, for example after its record was deleted. */
  forget(provider: string): void {
    this.models = this.models.filter(item => item.provider !== provider);
  }

  /** Current registry capacity takes precedence over cached measurements. */
  private hydrate(item: DiscoveredModel): DiscoveredModel {
    if (!this.registry) return item;
    try {
      const cap = this.registry.capacity(item.provider, item.id);
      return {...item, window: cap.window, ...(cap.maxOutput ? {maxOutput: cap.maxOutput} : {})};
    } catch {
      return item;
    }
  }

  /** Hide unlisted providers without rewriting the cache while the registry syncs. */
  private visible(): DiscoveredModel[] {
    if (!this.registry) return this.models;
    const listed = new Set(this.registry.names());
    return this.models.filter(item => listed.has(item.provider)).map(item => this.hydrate(item));
  }

  snapshot(): readonly DiscoveredModel[] {
    return this.visible();
  }

  loadCacheSync(): DiscoveredModel[] {
    if (this.store.saving) return this.models;
    try {
      const content = readFileSync(this.cachePath, 'utf8');
      const parsed = cacheSchema.parse(JSON.parse(content.replace(/^﻿/, '')));
      this.models = parsed.models;
      return this.models;
    } catch {}

    return this.models;
  }

  async loadCache(): Promise<DiscoveredModel[]> {
    return this.loadCacheSync();
  }

  async saveCache(): Promise<void> {
    const write = (this.store.saving ?? Promise.resolve()).catch(() => {}).then(() => this.writeCache());
    this.store.saving = write;
    try {await write;}
    finally {if (this.store.saving === write) delete this.store.saving;}
  }

  private async writeCache(): Promise<void> {
    await mkdir(dirname(this.cachePath), {recursive: true, mode: 0o700});
    const temporary = this.cachePath + '.' + randomUUID() + '.tmp';
    const payload = cacheSchema.parse({
      version: 1,
      updatedAt: Date.now(),
      models: this.models,
    });
    try {
      await writeFile(temporary, JSON.stringify(payload, null, 2) + '\n', {flag: 'wx', mode: 0o600});
      await rename(temporary, this.cachePath);
    } finally {
      await rm(temporary, {force: true}).catch(() => {});
    }
  }

  async list(signal?: AbortSignal): Promise<DiscoveredModel[]> {
    if (!this.visible().length && this.registry) {
      return await this.refresh(signal);
    }
    return this.visible();
  }

  private modelCapacity(name: string, modelId: string): {window?: number; maxOutput?: number} {
    try {
      const cap = this.registry?.capacity(name, modelId);
      if (cap) return {window: cap.window, ...(cap.maxOutput ? {maxOutput: cap.maxOutput} : {})};
    } catch {}
    return {};
  }

  /** Syncs one provider's models, replacing only that provider's entries so other projects' cached providers remain intact. */
  async syncProvider(name: string, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    if (!this.registry) return this.models;
    const timeoutSignal = AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(5000),
    ]);
    try {
      const result = await this.registry.modelsFor(name, timeoutSignal);
      const next: DiscoveredModel[] = [];
      for (const modelId of result) {
        const {window, maxOutput} = this.modelCapacity(name, modelId);
        const levels = detectEffortLevels(modelId, name);
        next.push({
          provider: name,
          id: modelId,
          ...(window ? {window} : {}),
          ...(maxOutput ? {maxOutput} : {}),
          thinkingLevels: levels.length ? [...levels] : undefined,
          isOffline: false,
          lastSeen: Date.now(),
        });
      }
      this.models = [...this.models.filter(m => m.provider !== name), ...next];
      await this.saveCache().catch(() => {});
    } catch {}
    return this.visible();
  }

  async refresh(signal?: AbortSignal): Promise<DiscoveredModel[]> {
    if (!this.registry) return this.models;
    const names = this.registry.names();
    const discovered: DiscoveredModel[] = [];
    const previousByProvider = new Map<string, DiscoveredModel[]>();
    for (const m of this.models) {
      const list = previousByProvider.get(m.provider) ?? [];
      list.push(m);
      previousByProvider.set(m.provider, list);
    }

    await Promise.allSettled(names.map(async name => {
      const timeoutSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(5000),
      ]);
      try {
        const result = await this.registry!.modelsFor(name, timeoutSignal);
        for (const modelId of result) {
          const {window, maxOutput} = this.modelCapacity(name, modelId);
          const levels = detectEffortLevels(modelId, name);
          discovered.push({
            provider: name,
            id: modelId,
            ...(window ? {window} : {}),
            ...(maxOutput ? {maxOutput} : {}),
            thinkingLevels: levels.length ? [...levels] : undefined,
            isOffline: false,
            lastSeen: Date.now(),
          });
        }
      } catch {
        // Provider unreachable: retain cached models marked as offline
        const cached = previousByProvider.get(name) ?? [];
        for (const prev of cached) {
          discovered.push({...prev, isOffline: true});
        }
      }
    }));

    if (discovered.length) {
      const refreshed = new Set(names);
      this.models = [...this.models.filter(m => !refreshed.has(m.provider)), ...discovered];
      await this.saveCache().catch(() => {});
    }
    return this.visible();
  }

  resolveShorthand(modelOrShorthand: string, activeProvider: string): {provider: string; model: string} {
    const trimmed = modelOrShorthand.trim();
    if (!trimmed) throw new Error('Please specify a model name');

    // 1. Direct qualified form: provider/model
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      const provider = trimmed.slice(0, slashIdx);
      const model = trimmed.slice(slashIdx + 1);
      const own = this.visible().filter(m => m.provider === provider);
      if (!own.some(m => m.id === model)) {
        const displayMatches = own.filter(m => displayModelName(m.id) === model);
        if (displayMatches.length === 1) return {provider, model: displayMatches[0]!.id};
      }
      return {provider, model};
    }

    // 2. Search pool (exact id first, then stripped display name for colon-prefixed gateway ids)
    const exactMatches = this.visible().filter(m => m.id === trimmed);
    const matches = exactMatches.length ? exactMatches : this.visible().filter(m => displayModelName(m.id) === trimmed);
    if (matches.length === 1) {
      return {provider: matches[0]!.provider, model: matches[0]!.id};
    }
    if (matches.length > 1) {
      const activeMatch = matches.find(m => m.provider === activeProvider);
      if (activeMatch) {
        return {provider: activeMatch.provider, model: activeMatch.id};
      }
      const candidates = matches.map(m => `'${m.provider}/${m.id}'`).join(' or ');
      throw new Error(`Ambiguous model '${trimmed}'. Please specify ${candidates}.`);
    }

    // 3. Fallback: if not in discovered pool, assign to activeProvider
    return {provider: activeProvider, model: trimmed};
  }
}
