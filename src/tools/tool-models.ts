import {mkdir, readFile, rename, rm, rmdir, writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {effortSchema} from '../config/model-preferences.js';

/**
 * Storage keys of the Automa bindings: the code model (default for jobs with a `writes` grant; the original `automa` key, so an earlier choice became the code model),
 * the read model (default for jobs without `writes`), and the model a job marked `vision` uses when its model cannot see images.
 */
export const AUTOMA_MODEL_KEY = 'automa';
export const AUTOMA_READ_KEY = 'automa-read';
export const AUTOMA_VISION_KEY = 'automa-vision';
/** The model that reviews risky actions in `auto` mode (thinking off); unset means the session model. */
export const APPROVAL_MODEL_KEY = 'approval';
export const toolIdSchema =z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);

export const toolModelSchema = z.strictObject({
  provider: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  /** Optional thinking effort of this binding (same meaning as an actor binding's); absent means the session's. */
  effort: effortSchema.optional(),
});

export type ToolModel = z.infer<typeof toolModelSchema>;

export const toolModelStorageSchema = z.record(toolIdSchema, toolModelSchema);
export type ToolModelMap = z.infer<typeof toolModelStorageSchema>;

export class ToolModelStorage {
  private cache: ToolModelMap = {};

  constructor(
    readonly path = join(homedir(), '.logox', 'tool-models.json'),
  ) {
    this.loadSync();
  }

  loadSync(): ToolModelMap {
    for (const p of [this.path]) {
      try {
        const raw = readFileSync(p, 'utf8').replace(/^﻿/, '');
        const parsed = toolModelStorageSchema.parse(JSON.parse(raw));
        this.cache = {...this.cache, ...parsed};
        return this.cache;
      } catch {}
    }
    return this.cache;
  }

  async read(): Promise<ToolModelMap> {
    const merged: ToolModelMap = {};
    for (const p of [this.path]) {
      try {
        const raw = (await readFile(p, 'utf8')).replace(/^﻿/, '');
        const parsed = toolModelStorageSchema.parse(JSON.parse(raw));
        Object.assign(merged, parsed);
      } catch {}
    }
    this.cache = merged;
    return merged;
  }

  get(toolId: string): ToolModel | undefined {
    return this.cache[toolId];
  }

  all(): Readonly<ToolModelMap> {
    return this.cache;
  }

  async save(
    toolId: string,
    model: ToolModel | undefined,
    signal: AbortSignal = new AbortController().signal
  ): Promise<void> {
    signal.throwIfAborted();
    await this.withLock(signal, async () => {
      const map = await this.read();
      if (model) {
        map[toolId] = toolModelSchema.parse(model);
      } else {
        delete map[toolId];
      }
      await this.atomicWrite(map, signal);
      this.cache = map;
    });
  }

  private async withLock<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    const lock = this.path + '.lock';
    await mkdir(dirname(this.path), {recursive: true, mode: 0o700}).catch(() => {
      throw new Error('Failed to create storage directory');
    });
    let locked = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      signal.throwIfAborted();
      try {
        await mkdir(lock, {mode: 0o700});
        locked = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new Error('Failed to lock tool models file');
        }
        await delay(25, undefined, {signal});
      }
    }
    if (!locked) throw new Error('Lock timeout: another process is saving tool models');
    try {
      return await action();
    } finally {
      await rmdir(lock).catch(() => {});
    }
  }

  private async atomicWrite(map: ToolModelMap, signal: AbortSignal): Promise<void> {
    const temporary = this.path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(map, null, 2) + '\n', {flag: 'wx', mode: 0o600});
      signal.throwIfAborted();
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, {force: true}).catch(() => {});
    }
  }
}
