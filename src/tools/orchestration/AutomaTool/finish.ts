import {z} from 'zod';
import {argumentFixes, invalidToolJson} from '../../tool-errors.js';

/** The worker's structured exit. `parseFinish()` reads it leniently; the schema states the shape models are asked for. */
export const finishSchema = z.strictObject({
  status: z.enum(['done', 'blocked', 'failed']).describe('done, blocked or failed'),
  summary: z.string().trim().min(1).max(600).describe('The answer or what you did, in one or two sentences'),
  evidence: z.array(z.string().min(1).max(300)).max(20).optional().describe('One item per fact: path:line, or a command with its key output'),
  notVerified: z.array(z.string().min(1).max(300)).max(12).optional().describe('What you did not check, could not do, or left outside your brief'),
  question: z.string().trim().min(1).max(600).optional().describe('Only with status blocked: the one question your dispatcher must answer'),
}).superRefine((value, context) => {
  if (value.status === 'blocked' && !value.question) context.addIssue({code: 'custom', path: ['question'],
    message: '`question` is required when status is "blocked": put the one question there, or use status "done" or "failed"'});
});

export type FinishArgs = z.infer<typeof finishSchema> & {readonly overflow?: string};

/** Keep the bounded receipt, but save a readable answer if it would discard a field or list item.
 * Never copy unknown arguments or a filler question from a non-blocked result. */
export function preview(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1).trimEnd() + '…' : value;
}

/** Only an unusable status or empty summary needs another turn. */
export function parseFinish(raw: string): {readonly ok: true; readonly value: FinishArgs} | {readonly ok: false; readonly text: string} {
  let args: unknown;
  try {args = JSON.parse(raw);} catch {return {ok: false, text: 'Finish refused: ' + invalidToolJson('Finish')};}
  const full: Record<string, unknown> = {};
  let clipped = false;
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const input = args as Record<string, unknown>;
    const status = typeof input.status === 'string' ? input.status.trim().toLowerCase() : input.status;
    const summary = typeof input.summary === 'string' ? input.summary.trim() : input.summary;
    const out: Record<string, unknown> = {status};
    const field = (key: string, value: unknown, limit?: number) => {
      full[key] = value;
      if (typeof value === 'string' && !limit) {
        clipped ||= value.length > 600;
        out[key] = preview(value, 600);
      } else if (Array.isArray(value) && limit) {
        const items = value.filter(item => typeof item === 'string' && item.trim());
        full[key] = items;
        clipped ||= items.length > limit || items.some(item => item.length > 300);
        out[key] = items.slice(0, limit).map(item => preview(item.trim(), 300));
      } else out[key] = value;
    };
    field('summary', summary);
    if (input.evidence !== undefined) field('evidence', input.evidence, 20);
    if (input.notVerified !== undefined) field('notVerified', input.notVerified, 12);
    if (status === 'blocked') field('question', typeof input.question === 'string' && input.question.trim() || summary);
    args = out;
  }
  const parsed = finishSchema.safeParse(args);
  if (parsed.success) return {ok: true, value: clipped ? {...parsed.data, overflow: JSON.stringify(full, null, 2)} : parsed.data};
  return {ok: false, text: 'Finish refused: ' + argumentFixes('Finish', parsed.error.issues, args) + ' Send Finish again with those fields corrected.'};
}
