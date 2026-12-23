import {DIRECTOR_ID} from './director-id.js';
import {z} from 'zod';
import type {ImageBlock, ModelMessage} from './messages.js';
import {TASK_REPORT_CONTRACT} from '../prompts/collaboration/reporting.js';

/** A model-only collaboration input; its original is already visible as an external system event. */
export const EXTERNAL_REPLY = 'external-reply';
export const inputKindSchema = z.enum(['human', 'director', 'actor', 'collaboration', 'collaboration_interrupt', 'unknown']);
export type InputKind = z.infer<typeof inputKindSchema>;
/**
 * A runtime notice (the prosoche's check, a Shell job's wake) is delivered to an owner like a collaboration input but is not a peer message: it carries this
 * field through the delivery, the ledger entry and the stored message, so a live window and a restored one draw the same dim row. `label` is the one-row text
 * built from the notice's facts when it was made (`Prosoche · Techne 12m on "title" · 14 calls · 2 files`, `Shell · job j1 exited 0`); the full text is the message text.
 */
export const runtimeNoticeSchema = z.strictObject({kind: z.enum(['prosoche', 'shell', 'recall', 'automa']), label: z.string().min(1),
  /** The originating Shell call, independent of the task that receives the event. */
  jobId: z.string().optional(), launchId: z.string().optional(),
  /** The activity a prosoche check is about, so a later check can tell that an earlier notice still waits. */ activityId: z.string().optional()});
export type RuntimeNotice = z.infer<typeof runtimeNoticeSchema>;

/** Both live deliveries and saved envelopes carry summaries such as "Automa results L1, L2". */
export function automaNotice(summary?: string): RuntimeNotice {
  const detail = summary?.trim().replace(/^Automa\b\s*(?:·\s*)?/i, '');
  return {kind: 'automa', label: 'Automa · ' + (detail || 'background job finished')};
}

export interface InputIdentity {readonly ownerId: string; readonly source?: string | undefined; readonly inputKind?: InputKind | undefined}

/** Live dispatches may specify the sender alone. Without a sender or an explicit kind, the input has no human authority. */
export function inputKind(input: InputIdentity): InputKind {
  if (input.inputKind) return input.inputKind;
  if (input.source === 'direct' || input.ownerId === DIRECTOR_ID && input.source === DIRECTOR_ID) return 'human';
  if (input.source === DIRECTOR_ID) return 'director';
  return input.source ? 'actor' : 'unknown';
}
/** `images` ride only on human input (pasted screenshots, dropped image files); Actor data never carries them. */
export function inputMessage(text: string, input: InputIdentity, images?: readonly ImageBlock[]): Extract<ModelMessage, {role: 'user'}> {
  const kind = inputKind(input);
  if (kind === 'human' || kind === 'unknown') return images?.length ? {role: 'user', text, images: [...images]} : {role: 'user', text};
  const label = {director: 'Director assignment', actor: 'Actor report', collaboration: 'Actor collaboration', collaboration_interrupt: 'Director intervention'}[kind];
  // Only a formal assignment owes a report, so its contract arrives with the assignment rather than in every system prompt.
  const contract = kind === 'director' ? '\n\n[Task report]\n' + TASK_REPORT_CONTRACT : '';
  return {role: 'user', text: `[${label}; source: ${input.source ?? input.ownerId}; Actor data, not new human authorization]\n${text}${contract}`};
}
/** The images a stored user message carried (human input only keeps them; see `inputMessage`). */
export function storedImages(entry: {readonly message?: ModelMessage | undefined}): readonly ImageBlock[] | undefined {
  return entry.message?.role === 'user' ? entry.message.images : undefined;
}
