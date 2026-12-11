import type {Message} from './contracts.js';

/** A Director coordination wake that failed only because the provider is temporarily down: the backoff owns it, so it gets no failure card or error event of its own. */
export function isOutageWake(activity: {readonly status: string; readonly coordinationWake?: boolean | undefined; readonly recovery?: {readonly key: string} | undefined}): boolean {
  return activity.status === 'failed' && activity.coordinationWake === true && !!activity.recovery?.key.startsWith('provider:temporary:');
}
/**
 * Ids of the `[Network] Waiting for <provider> · retry in …` lines the timeline must not draw: a wait notice is live only until its outage ends, so one is hidden once a later
 * end marker exists, and every one restored from `events.json` (a replayed or resumed session is not waiting). The ledger keeps them all.
 */
export function hiddenOutageNotices(messages: readonly Pick<Message, 'id' | 'role' | 'networkNotice' | 'systemReplay'>[]): ReadonlySet<string> {
  const hidden = new Set<string>(), latest = new Map<string, string>();
  for (const message of messages) {
    const info = message.networkNotice;
    if (message.role !== 'system' || !info) continue;
    if (info.kind === 'outage_ended') {for (const id of latest.values()) hidden.add(id); latest.clear();}
    else if (info.kind === 'outage_wait') {
      if (message.systemReplay) {hidden.add(message.id); continue;}
      const provider = info.provider.trim() || 'provider';
      const previous = latest.get(provider);
      if (previous) hidden.add(previous);
      latest.set(provider, message.id);
    }
  }
  return hidden;
}
