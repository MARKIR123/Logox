import {readFile, rm, writeFile} from 'node:fs/promises';
import {replaceFile} from '../store/replace-file.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {withFileLock} from '../store/file-lock.js';

export const effortSchema = z.enum(['auto', 'off', 'low', 'medium', 'high', 'max']);
export type ThinkingEffort = z.infer<typeof effortSchema>;

const NON_ZERO_EFFORTS: readonly ThinkingEffort[] = ['low', 'medium', 'high', 'max'];
/** Lowest non-zero thinking effort a model declares (`low`, else the next smallest), or `undefined` when it declares none. */
export function minimalThinkingEffort(levels: readonly ThinkingEffort[] | undefined): ThinkingEffort | undefined {
  return NON_ZERO_EFFORTS.find(level => levels?.includes(level));
}
/**
 * The thinking level a model id names itself (`<family>-low|medium|high|max`, `-extra-low` counts as low, `-xhigh` is the family's top level and counts as max).
 * Such a model is one fixed level of its family, so that level is its effort: a separately chosen effort (the session's, inherited by every actor) must not contradict the name.
 */
export function effortInName(model: string): ThinkingEffort | undefined {
  const tier = /-(extra-low|low|medium|high|xhigh|max)$/.exec(model.toLowerCase())?.[1];
  return tier === undefined ? undefined : tier === 'extra-low' ? 'low' : tier === 'xhigh' ? 'max' : tier as ThinkingEffort;
}
const TRAILING_MODEL_TAG = /^(?:free|batch|exacto|extended|thinking|online|nitro|floor|beta|auto|latest|instruct|chat|base|text|vision|cloud|preview|fp\d+|bf\d+|int\d+|q\d[\w.-]*|\d+(?:\.\d+)?[bmk](?:[-_].*)?)$/i;
const ROUTING_NAMESPACE = /^(?:global|intl|overseas|domestic|default|cn|us|eu|ap|sg|jp|hk|tw|uk|de|fr|kr|in|au|ca)$/i;
/**
 * Strips leading gateway routing namespaces (`global:deepseek-v4.1-flash` -> `deepseek-v4.1-flash`) for display,
 * while leaving Ollama/OpenRouter trailing tags (`llama3:8b`, `claude-opus-4.5:free`) untouched.
 */
export function displayModelName(model: string): string {
  let value = model.trim();
  for (;;) {
    const at = value.indexOf(':');
    if (at <= 0) break;
    const prefix = value.slice(0, at);
    const rest = value.slice(at + 1);
    if (!rest || !/^[a-z][a-z_]{0,15}$/i.test(prefix) || TRAILING_MODEL_TAG.test(rest)) break;
    if (!ROUTING_NAMESPACE.test(prefix) && !/[-\d./]/.test(rest)) break;
    value = rest;
  }
  return value;
}
/**
 * Maps one provider's model ids to clean display labels: strips routing namespaces unless two distinct models in the
 * same provider would collapse to the same label (in which case both keep their raw id so they stay distinguishable).
 */
export function displayModelNames(models: readonly string[]): ReadonlyMap<string, string> {
  const counts = new Map<string, number>();
  const stripped = new Map<string, string>();
  for (const model of models) {
    if (stripped.has(model)) continue;
    const label = displayModelName(model);
    stripped.set(model, label);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const [model, label] of stripped) labels.set(model, counts.get(label)! > 1 ? model : label);
  return labels;
}
/** Compact human-readable context window (`1000000` -> `1M`, `1048576` -> `1.05M`, `262144` -> `262k`, unknown -> `?`). */
export function formatContextWindow(value: number | undefined): string {
  return value === undefined ? '?' : value >= 1_000_000 ? +(value / 1_000_000).toFixed(2) + 'M' : value >= 1000 ? Math.round(value / 1000) + 'k' : String(value);
}
/** How a model and its thinking level are shown: `<model> · <level>`. A model id that names its level shows its family once (`claude-x-medium` -> `claude-x · medium`), never the level twice. */
export function modelLabel(model: string, effort?: string): string {
  const clean = displayModelName(model);
  const named = /^(.+)-(extra-low|low|medium|high|xhigh|max)$/i.exec(clean);
  if (named) return named[1] + ' · ' + named[2]!.toLowerCase();
  return effort && effort !== 'none' ? clean + ' · ' + effort : clean;
}

export function isOpenAiReasoningModel(id: string): boolean {
  const clean = id.toLowerCase();
  if (clean.includes('chat-latest') && !clean.includes('gpt-5.2')) return false;
  if (/^o[1-9](?:-|$)/.test(clean)) return true;
  if (/^gpt-[5-9]/.test(clean)) return true;
  if (/(?:sol|luna|astra|terra|codex|daybreak|realtime)/.test(clean)) return true;
  return false;
}

export const preferenceSchema = z.strictObject({version: z.literal(1),
  provider: z.string().min(1).max(256), model: z.string().max(1024), effort: effortSchema});
export type ModelPreference = z.infer<typeof preferenceSchema>;
/** Standalone state file; re-read under lock and never overwritten when corrupted. */
export class StateFile<T> {
  constructor(readonly path: string, private readonly schema: z.ZodType<T>) {}
  async read(): Promise<T | undefined> {
    let content: string;
    try {content = await readFile(this.path, 'utf8');}
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw new Error('Cannot read state file: ' + this.path);}
    try {return this.schema.parse(JSON.parse(content));}
    catch {throw new Error('State file format is invalid; original file preserved: ' + this.path);}
  }
  async save(value: T): Promise<void> {
    await this.update(() => value);
  }
  async update(transform: (current: T | undefined) => T | Promise<T>): Promise<void> {
    await withFileLock(this.path, async () => {
      const temporary = this.path + '.' + randomUUID() + '.tmp';
      try {
        const parsed = this.schema.parse(await transform(await this.read()));
        await writeFile(temporary, JSON.stringify(parsed) + '\n', {flag: 'wx', mode: 0o600});
        await replaceFile(temporary, this.path);
      } catch (error) {
        throw new Error('Failed to save state; current selection and original file preserved: ' + this.path, {cause: error});
      } finally {await rm(temporary, {force: true}).catch(() => {}); }
    });
  }
}
