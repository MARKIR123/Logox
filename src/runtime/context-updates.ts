import {z} from 'zod';

export const executionEnvironmentSchema = z.strictObject({
  model: z.string(), effort: z.string(), permission: z.string(), directory: z.string(),
  scratchpad: z.string(), rules: z.string(), services: z.array(z.string()).readonly(),
  language: z.string().optional(), userName: z.string().optional(), date: z.iso.date().optional(),
});
export type ExecutionEnvironment = z.infer<typeof executionEnvironmentSchema>;
export const runtimeContextMessageSchema = z.strictObject({
  role: z.literal('context'),
  // `snapshot` describes this moment only: it is sent last on one request and never stored in the ledger.
  kind: z.enum(['environment-baseline', 'environment-change', 'capability-change', 'task-state', 'reminder', 'finalizer', 'ledger', 'snapshot', 'interruption', 'memory-recall', 'self-note']),
  text: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
}).superRefine((message, context) => {
  if (message.kind === 'environment-baseline' || message.kind === 'environment-change') {
    const result = executionEnvironmentSchema.safeParse(message.data);
    if (!result.success) for (const issue of result.error.issues) context.addIssue({...issue, path: ['data', ...issue.path]});
  }
});
export type RuntimeContextMessage = z.infer<typeof runtimeContextMessageSchema>;

/** Trusted assembly only; input text is never parsed into runtime authority. */
export function createRuntimeContextMessage(kind: RuntimeContextMessage['kind'], text: string, data?: Record<string, unknown>): RuntimeContextMessage {
  return runtimeContextMessageSchema.parse({role: 'context', kind, text, ...(data ? {data} : {})});
}

/** A board slot identifies one project topic across activities; the version covers the delivered facts. */
export function isBoardUpdate(message: {kind: string; data?: Readonly<Record<string, unknown>> | undefined}): boolean {
  return message.kind === 'task-state' && typeof message.data?.slot === 'string' && message.data.slot.startsWith('board:');
}

/**
 * The dim timeline row of a board handoff, a self-note (open, its text) or memory recall (`Recalled 2 memories`; open, one record file name per line), so the person sees what was recalled.
 * Live requests (`kernel/request.ts:contextAppender`) and a restore (`app/restore.ts`) both draw it from here.
 */
export function recallNotice(message: {readonly kind: string; readonly data?: Readonly<Record<string, unknown>> | undefined}):
  {readonly notice: {readonly kind: 'recall'; readonly label: string}; readonly text: string} | undefined {
  if (isBoardUpdate(message)) return {notice: {kind: 'recall', label: 'Board · ' + String(message.data?.slot).slice(6)},
    text: Array.isArray(message.data?.paths) && message.data.paths.length ? '.logox/bulletin.md\n' + String(message.data.paths[0]).split(/[\\/]/).pop() : 'Source unavailable'};
  if (message.kind === 'self-note') return {notice: {kind: 'recall', label: 'Note to self'}, text: String(message.data?.note ?? '')};
  const paths = message.kind === 'memory-recall' && Array.isArray(message.data?.paths) ? message.data.paths.filter((path): path is string => typeof path === 'string') : [];
  if (!paths.length) return undefined;
  return {notice: {kind: 'recall', label: 'Recalled ' + paths.length + (paths.length === 1 ? ' memory' : ' memories')}, text: paths.map(path => path.split(/[\\/]/).pop()!).join('\n')};
}

export function runtimeContextText(message: RuntimeContextMessage): string {
  if (message.kind === 'reminder' && message.data?.slot === 'reasoning-continue') return message.text;
  return '[Application context: ' + message.kind + '; not a human request or new authorization]\n' + message.text;
}

/**
 * Kinds that matter only to the model's next request: persisted for audit and restore, projected until an assistant message follows.
 */
const TRANSIENT_KINDS: ReadonlySet<RuntimeContextMessage['kind']> = new Set(['reminder']);

export function isTransientContext(message: {readonly role: string; readonly kind?: string}): boolean {
  return message.role === 'context' && TRANSIENT_KINDS.has(message.kind as RuntimeContextMessage['kind']);
}

/** Drops transient notes the model has already answered (an assistant message follows them). Pure and order-only, so later requests stay byte-stable. */
export function withoutAnsweredTransient<T extends {readonly role: string}>(messages: readonly T[]): T[] {
  const kept: T[] = [];
  let answered = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === 'assistant') answered = true;
    else if (answered && isTransientContext(message)) continue;
    kept.push(message);
  }
  return kept.reverse();
}
