import {createHash} from 'node:crypto';
import {z} from 'zod';
import {networkNoticeSchema} from './retry-notice.js';

export const receiptId = (receipt: string) => createHash('sha256').update(receipt).digest('hex');

export const systemPresentationSchema = z.enum(['timeline', 'status', 'panel', 'silent', 'welcome']);
export type SystemPresentation = z.infer<typeof systemPresentationSchema>;

export const telemetryActionSchema = z.enum(['compaction', 'offload', 'undo', 'feedback', 'rework']);
export type TelemetryAction = z.infer<typeof telemetryActionSchema>;

export const systemEventSchema = z.strictObject({version: z.literal(1), id: z.string().uuid(),
  sessionId: z.string().min(1), ownerId: z.string().min(1), time: z.number().finite(),
  kind: z.enum(['command_result', 'command_error', 'model_error', 'environment_change', 'task_notice']),
  action: telemetryActionSchema.optional(),
  text: z.string(), activityId: z.string().optional(),
  presentation: systemPresentationSchema.optional(), title: z.string().optional(),
  networkNotice: networkNoticeSchema.optional(),
  /** Display-only correspondence, keyed by plugin and external message. Never a collaboration input. */
  externalReport: z.strictObject({source: z.string().min(1), sender: z.string().min(1), key: z.string().min(1),
    replyTo: z.strictObject({activityId: z.string().min(1), callId: z.string().min(1), receiptId: z.string().length(64).optional()}).optional()}).optional(),
  /** Machine facts for later diagnosis (a retried network failure's timings and byte counts). Kept in `events.json`, never drawn, never sent to a model. */
  diagnostic: z.string().max(600).optional(),
  /** Ephemeral welcome flag: true when the project has a prior session to resume from the welcome hairline. */
  reentry: z.boolean().optional()});
export type SystemEvent = z.infer<typeof systemEventSchema>;

/** Legacy messages remain visible; only explicitly routed system events leave the timeline. */
export function isTimelineMessage(message: {readonly role: string; readonly systemPresentation?: SystemPresentation | undefined}): boolean {
  return message.role !== 'system' || message.systemPresentation === undefined || message.systemPresentation === 'timeline';
}
