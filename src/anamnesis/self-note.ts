/**
 * The self-note: a harvest may leave one thought for the same actor's next request. It is stored beside the journals, delivered once as a
 * `self-note` context message with the first later human message or brief, and replaced or cleared by that actor's next harvest.
 */
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';
import type {HistoryEntry} from '../store/journal.js';
import {createRuntimeContextMessage, type RuntimeContextMessage} from '../runtime/context-updates.js';
import {looksSecret} from './operations.js';
import {SELF_NOTE_HEADER} from './prompts.js';

/** A longer answer is not a note; it is dropped, never cut in the middle of a thought. */
export const SELF_NOTE_MAX_CHARS = 400;
const NOTHING = /^[(["']*(?:none|nothing|empty|n\/a|-+)[)\]"'.]*$/i;
/** The `<note>` block of a harvest answer. Only a closed block counts. */
export function parseSelfNote(answer: string): string | undefined {
  const text = /<note>([\s\S]*?)<\/note>/i.exec(answer)?.[1]?.trim().replace(/\s+/g, ' ');
  return text && text.length <= SELF_NOTE_MAX_CHARS && !NOTHING.test(text) && !looksSecret(text) ? text : undefined;
}

const notesSchema = z.strictObject({version: z.literal(1), notes: z.record(z.string(), z.strictObject({at: z.number().int().nonnegative(), text: z.string().min(1)}))});
type Notes = z.infer<typeof notesSchema>['notes'];

export class SelfNotes {
  private readonly file: StateFile<z.infer<typeof notesSchema>>;
  private loaded: Promise<Notes> | undefined;
  constructor(private readonly directory: string) {
    this.file = new StateFile(join(directory, 'self-notes.json'), notesSchema);
  }
  /** Read once per session; an unreadable file holds no note. */
  private load(): Promise<Notes> {
    return this.loaded ??= this.file.read().then(state => state?.notes ?? {}, () => ({}));
  }
  /** What the latest harvest of `owner` left; nothing clears an older note that was never delivered. */
  async set(owner: string, text: string | undefined, at = Date.now()): Promise<void> {
    if (!text && !(await this.load())[owner]) return;
    await mkdir(this.directory, {recursive: true});
    let next: Notes = {};
    await this.file.update(current => {
      const {[owner]: _, ...others} = current?.notes ?? {};
      next = text ? {...others, [owner]: {at, text}} : others;
      return {version: 1, notes: next};
    });
    this.loaded = Promise.resolve(next);
  }
  /**
   * The note for this request of `owner`: only once a person or the Director has written since the look back, and until the history holds it
   * (other callers may assemble a request without sending it).
   */
  async next(owner: string, entries: readonly HistoryEntry[]): Promise<RuntimeContextMessage | undefined> {
    const note = (await this.load())[owner];
    if (!note) return undefined;
    if (entries.some(entry => entry.message?.role === 'context' && entry.message.kind === 'self-note' && entry.message.data?.at === note.at)) {
      await this.set(owner, undefined).catch(() => {});
      return undefined;
    }
    const asked = entries.findLast(entry => entry.role === 'user' && (entry.inputKind === 'human' || entry.inputKind === 'director'));
    if (!asked?.time || asked.time <= note.at) return undefined;
    return createRuntimeContextMessage('self-note', SELF_NOTE_HEADER + '\n' + note.text, {at: note.at, note: note.text});
  }
}
