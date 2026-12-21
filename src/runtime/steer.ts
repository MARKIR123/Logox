import {STEER_NOT_DISPATCHED} from '../prompts/runtime/interruption.js';
import type {ActorContext} from '../actors/ensemble.js';
import type {ToolResult} from '../tools/types.js';

/** Abort only this pre-dispatch interaction, never the activity or an operation already in flight. */
export function untilSteer(context: Pick<ActorContext, 'signal' | 'subscribeInbox' | 'steerPending'>) {
  const stop = new AbortController();
  const check = () => {if (context.steerPending?.()) stop.abort();};
  const unsubscribe = context.subscribeInbox?.(check);
  check();
  return {signal: AbortSignal.any([context.signal, stop.signal]), dispose: () => unsubscribe?.()};
}

export function skippedForSteer(): ToolResult {
  return {text: STEER_NOT_DISPATCHED, isError: true, disposition: 'skipped', unexecuted: true};
}
