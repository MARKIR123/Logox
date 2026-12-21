import {z} from 'zod';
import {attachmentsSchema, taskOriginSchema} from './contracts.js';
import {inputKindSchema, runtimeNoticeSchema} from './provenance.js';

export const submitDeliverySchema = z.discriminatedUnion('mode', [
  /** Enter: a running target keeps the message in the pending list until its round ends (or Send now steers it); an idle target starts a round. */
  z.strictObject({attachments: attachmentsSchema, mode: z.literal('queue')}),
  /** Ctrl+T and Send now: join an exact running activity at its next step boundary. */
  z.strictObject({attachments: attachmentsSchema, mode: z.literal('steer'), activityId: z.string().min(1)}),
]);
export type SubmitDelivery = z.infer<typeof submitDeliverySchema>;

export const deliveryKindSchema = z.enum(['human_steer', 'failure', 'help', 'collaboration', 'report']);
export type DeliveryKind = z.infer<typeof deliveryKindSchema>;
export const deliverySchema = z.strictObject({
  id: z.string().min(1), sessionId: z.string().min(1), ownerId: z.string().min(1),
  source: z.string().min(1), sourceActivityId: z.string().optional(), rootActivityId: z.string().optional(),
  targetActivityId: z.string().optional(), kind: deliveryKindSchema, inputKind: inputKindSchema,
  attachments: attachmentsSchema, text: z.string().min(1), time: z.number(), origin: taskOriginSchema.optional(),
  status: z.enum(['pending', 'delivered', 'cancelled']), recipientActivityId: z.string().optional(), deferredUntilHuman: z.boolean().optional(),
  /** A report can join the next active step, but cannot by itself wake the owner or prolong a closing round until the root is released. */
  hold: z.literal('root').optional(),
  /** An inbox note (a teammate's `inform` to an idle recipient): read at the owner's next step boundary, whatever starts that activity; it never wakes the owner. */
  passive: z.literal(true).optional(),
  /** A runtime notice (prosoche check, Shell job): it reaches the owner as its own row and is never a peer message (`provenance.ts:runtimeNoticeSchema`). */
  notice: runtimeNoticeSchema.optional(),
  /** What a report is about, for the mailbox row and the Director's report block: the task title and the plan node it carries out (absent on other kinds). */
  title: z.string().optional(), planNode: z.string().optional(),
  /** Observed at handoff, not a live availability verdict. Project the options only when the Director reads the failure. */
  providerInterruption: z.strictObject({
    category: z.enum(['quota', 'temporary', 'authentication', 'model_missing']),
    resetAt: z.number().positive().max(8640000000000000).optional(),
    paused: z.array(z.string()).optional(),
  }).optional(),
  successorId: z.string().optional(), recoveryGrantActivityId: z.string().optional(),
  /** Ordinal of the drain that delivered it (milliseconds, strictly increasing per drain): items delivered together share it, a later drain has a larger one. */
  deliveredAt: z.number().optional(),
});
export type Delivery = z.infer<typeof deliverySchema>;
export type DeliveryInput = Omit<Delivery, 'sessionId' | 'status' | 'time' | 'id'> & {id?: string; time?: number};
export const deliveryPriority: Record<DeliveryKind, number> = {human_steer: 0, failure: 1, help: 1, collaboration: 2, report: 3};
