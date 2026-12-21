import {defineTool} from '../../metadata.js';
import {ACTOR_DESCRIPTION} from './prompt.js';
import {z} from 'zod';
import {parseExpectMinutes} from './expect.js';

export const taskSpecSchema = z.strictObject({
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'lowercase letters, digits and hyphens, at most 32').optional().describe('Short handle for `after` in this or later calls (e.g. "draw-assets")'),
  ownerId: z.string().describe('Target actor ID (e.g. techne, kalon, aletheia)'),
  title: z.string().trim().min(1).max(120).optional().describe('3-8 word main task title for the actor card and roster'),
  prompt: z.string().trim().min(1).describe('The briefing for a colleague who has not seen your conversation'),
  owns: z.array(z.string().trim().min(1)).max(32).optional().describe('Paths or globs (relative to the project) this task may change; other actors editing them get a coordination note'),
  acceptance: z.array(z.string().trim().min(1).max(400)).max(12).optional().describe('Checks that define done'),
  after: z.array(z.string().trim().min(1)).max(8).optional().describe('Task `id` from this or your earlier calls, `#position` in this call, or an earlier activity ID. Never an actor name'),
  node: z.string().trim().min(1).max(40).optional().describe('Plan node id this task carries out (see Plan): the node\'s status follows this work. Rework or a retry of a node\'s work passes the same node (an accepted node reopens, the card continues); a new request gets a new node'),
  expect: z.string().trim().refine(value => parseExpectMinutes(value) !== undefined, 'Use minutes or hours, e.g. "45m" or "2h"').optional().describe('Expected duration ("45m", "2h"); the runtime first checks on slow work after it'),
  resumeTask: z.string().optional().describe('Activity ID from ReadActor or a dispatch receipt. Continue failed or cancelled work, or requeue a paused assignment. Only propose resuming deliberately stopped work when the user requests it. Actor asks them to confirm the specific task.'),
});
export type TaskSpec = z.infer<typeof taskSpecSchema>;

export const actorSchema = z.strictObject({
  tasks: z.array(taskSpecSchema).max(16).default([]),
  resumeBatch: z.string().optional().describe('Batch ID from a dispatch receipt. Requeue its paused assignments. Use tasks[].resumeTask for ended activities.'),
  continueAct: z.boolean().optional().describe('Rare: true when this first dispatch of a new round is the same piece of work as the last act on the team stage (a follow-up fix, the next step the user asked for in discussion): the act reopens instead of a new one starting. Ignored mid-act'),
  briefCheck: z.enum(['skip']).optional().describe('Set to "skip" to dispatch without the runtime brief check (it runs once before a multi-task batch with `after` dependencies or shared paths, flagging only obvious blockers). Omit it normally.'),
}).refine(input => input.tasks.length > 0 || Boolean(input.resumeBatch), 'Specify at least one task or a batch to resume');

export type ActorArgs = z.infer<typeof actorSchema>;

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'Actor', category: 'orchestration', loading: 'eager', roles: 'director', terminalVisibility: 'card', description: 'Dispatch tasks to ensemble actors'};
export const tool = defineTool({metadata, schema: actorSchema, description: ACTOR_DESCRIPTION});
