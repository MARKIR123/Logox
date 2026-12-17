import {z} from 'zod';
import type {SessionSummary} from '../session-hub.js';

export const workspaceKeySchema = z.string().regex(/^[A-Za-z0-9-]+(~[0-9a-f]{10})?$/);
export const workspaceStateSchema = z.enum(['registered', 'history-only', 'missing']);
export type WorkspaceState = z.infer<typeof workspaceStateSchema>;
export const hostStateSchema = z.enum(['cold', 'opening', 'active', 'closing', 'failed']);
export type HostState = z.infer<typeof hostStateSchema>;

const text = z.string().min(1);
const count = z.int().nonnegative();
export const workspaceEntrySchema = z.strictObject({
  key: workspaceKeySchema, path: text, name: z.string().trim().min(1).max(100),
  lastOpenedAt: z.number(), pinned: z.boolean().optional(), hidden: z.boolean().optional(),
}).readonly();
export type WorkspaceEntry = z.infer<typeof workspaceEntrySchema>;

export const workspaceSummarySchema = z.strictObject({
  key: workspaceKeySchema, path: text.optional(), name: text, state: workspaceStateSchema,
  host: hostStateSchema, pinned: z.boolean(), lastOpenedAt: z.number().optional(),
  open: count, running: count, waiting: count, backgroundJobs: count, error: z.string().optional(),
}).readonly();
export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

export interface WorkspaceSessionSummary extends SessionSummary {
  readonly workspaceKey: string;
  readonly pinned: boolean;
}
export const workspaceSessionSummarySchema = z.strictObject({
  workspaceKey: workspaceKeySchema, pinned: z.boolean(), id: text, title: z.string(),
  created: z.number(), updated: z.number(), persistent: z.boolean(),
  state: z.enum(['available', 'opening', 'open', 'closing', 'failed']),
  active: count, queued: count, pendingApprovals: count, pendingQuestions: count,
  busy: z.boolean(), waiting: z.boolean(), error: z.string().optional(),
}).readonly();

export const needsYouItemSchema = z.strictObject({
  workspaceKey: workspaceKeySchema, sessionId: text, interactionId: text,
  kind: z.enum(['permission', 'question']), summary: z.string(),
}).readonly();
export type NeedsYouItem = z.infer<typeof needsYouItemSchema>;

const sessionAddress = {workspaceKey: workspaceKeySchema, sessionId: text};
export const workspaceHubEventSchema = z.discriminatedUnion('type', [
  z.strictObject({type: z.literal('snapshot.changed'), revision: count,
    changedWorkspaces: z.array(workspaceKeySchema).readonly(), needsYouCount: count}),
  z.strictObject({type: z.literal('session.needs_you'), ...sessionAddress, item: needsYouItemSchema}),
  z.strictObject({type: z.literal('session.needs_you_resolved'), ...sessionAddress, interactionId: text}),
  z.strictObject({type: z.literal('session.turn_settled'), ...sessionAddress, busy: z.boolean()}),
  z.strictObject({type: z.literal('host.evicted'), workspaceKey: workspaceKeySchema, reason: z.enum(['idle', 'lru', 'closed'])}),
]).readonly();
export type WorkspaceHubEvent = z.infer<typeof workspaceHubEventSchema>;

export const workspaceHubSnapshotSchema = z.strictObject({
  revision: count, workspaces: z.array(workspaceSummarySchema).readonly(),
  needsYou: z.array(needsYouItemSchema).readonly(), issues: z.array(z.string()).readonly(),
}).readonly();
export type WorkspaceHubSnapshot = z.infer<typeof workspaceHubSnapshotSchema>;

export const workspaceHubErrorCodeSchema = z.enum([
  'SESSION_NOT_FOUND', 'SESSION_CLOSING', 'SESSION_IN_USE', 'SESSION_FAILED', 'HUB_CLOSED',
  'WORKSPACE_NOT_FOUND', 'WORKSPACE_MISSING', 'WORKSPACE_HISTORY_ONLY', 'WORKSPACE_BUSY', 'HOST_FAILED', 'HOST_LIMIT',
]);
export type WorkspaceHubErrorCode = z.infer<typeof workspaceHubErrorCodeSchema>;
export class WorkspaceHubError extends Error {
  constructor(readonly code: WorkspaceHubErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkspaceHubError';
  }
}
