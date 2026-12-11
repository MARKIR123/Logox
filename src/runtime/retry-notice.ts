import {z} from 'zod';
import type {ProviderError} from '../providers/http.js';

export const retryInfoSchema = z.strictObject({
  attempt: z.number().int().positive(),
  max: z.number().int().nonnegative(),
  reason: z.string().optional(),
  waitMs: z.number().nonnegative().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
});
export type RetryInfo = z.infer<typeof retryInfoSchema>;

const retryNoticeSchema = retryInfoSchema.extend({kind: z.literal('retry')});
const outageWaitSchema = z.strictObject({kind: z.literal('outage_wait'), provider: z.string(), waitMs: z.number().nonnegative()});
const outageEndSchema = z.strictObject({kind: z.literal('outage_ended')});
export const networkNoticeSchema = z.discriminatedUnion('kind', [retryNoticeSchema, outageWaitSchema, outageEndSchema]);
export type NetworkNotice = z.infer<typeof networkNoticeSchema>;
export type RetryNotice = z.infer<typeof retryNoticeSchema>;
export type OutageWaitNotice = z.infer<typeof outageWaitSchema>;
type OutageNotice = OutageWaitNotice | z.infer<typeof outageEndSchema>;

/** The display cause on the retry status line. Interrupted steps keep their own concise cause. */
export function retryNoticeReason(interruption: string | undefined, status: number | undefined): string {
  if (interruption !== undefined) return interruption[0]!.toUpperCase() + interruption.slice(1);
  return 'Service unavailable' + (status ? ' (HTTP ' + status + ')' : '');
}

/** The live report shows the cause and any displayed wait hint. The audit event has a shorter line. */
export function formatRetryNotice(info: RetryInfo, style: 'detail' | 'audit' = 'detail'): string {
  const counter = ` (${info.attempt}/${info.max})`;
  if (style === 'audit') return '[Network] Retrying' + counter;
  const cause = info.reason ? info.reason + ' · ' : '';
  const wait = info.waitMs === undefined ? '' : ' in ' + Math.ceil(info.waitMs / 1000) + 's';
  return '[Network] ' + cause + 'Retrying' + wait + counter;
}

export function formatOutageNotice(info: OutageNotice): string {
  if (info.kind === 'outage_ended') return '[Network] Outage wait ended';
  const delay = info.waitMs < 60_000 ? Math.round(info.waitMs / 1000) + 's' : Math.round(info.waitMs / 60_000) + 'm';
  return '[Network] Waiting for ' + info.provider + ' · retry in ' + delay;
}

export function formatTransportFailure(phase: 'connection' | 'stream', reason: string): string {
  return (phase === 'stream' ? '[Network] Stream interrupted: ' : '[Network] Connection failed: ') + reason;
}

/** A final non-provider error can end an attempt after an earlier retry. */
export function retryFailureReason(error: unknown): string | undefined {
  const text = error instanceof Error ? error.message : String(error);
  const first = text.split('\n').map(line => line.trim()).find(Boolean);
  return first?.replace(/^\[Network\]\s*/i, '').replace(/^Failure reason:\s*/i, '').trim() || undefined;
}

/** Public-safe timing and transport evidence stored on the retry audit event. */
export function retryDiagnostic(error: Pick<ProviderError, 'diagnostic' | 'message'>, info: RetryInfo, streamed: boolean): string {
  const d = error.diagnostic, seconds = (ms: number) => (ms / 1000).toFixed(1) + 's';
  const parts = ['Retry ' + info.attempt + '/' + info.max,
    ...(info.provider || info.model ? [[info.provider, info.model].filter(Boolean).join('/')] : []),
    ...(d?.phase ? ['phase ' + d.phase] : []), ...(d?.status !== undefined ? ['HTTP ' + d.status] : []), ...(d?.code ? ['code ' + d.code] : []),
    ...(d?.elapsedMs !== undefined ? ['elapsed ' + seconds(d.elapsedMs)] : []),
    ...(d?.progressIdleMs !== undefined ? ['idle since progress ' + seconds(d.progressIdleMs)] : []),
    ...(d?.elapsedMs !== undefined ? [d.transportIdleMs === undefined ? 'no data received' : 'idle since data ' + seconds(d.transportIdleMs)] : []),
    ...(d?.receivedBytes !== undefined ? [d.receivedBytes + ' bytes received'] : []),
    'output ' + (streamed ? 'streamed before the failure' : 'none before the failure'),
    ...(d?.requestId ? ['request ' + d.requestId] : []), error.message.split('\n')[0]!.slice(0, 160)];
  return parts.join('; ').slice(0, 600);
}
