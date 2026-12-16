import {defineTool} from '../../metadata.js';
import {CANCEL_ACTOR_DESCRIPTION} from './prompt.js';
import {isDirector} from '../../../runtime/director-id.js';
import {z} from 'zod';
import type {ToolResult} from '../../types.js';

export const cancelActorSchema = z.strictObject({
  actor: z.string().min(1).describe('Target actor name: "techne", "kalon", or "aletheia"'),
  scope: z.enum(['tool', 'activity']).describe('"tool" to abort only a running tool command, "activity" to cancel a running, queued, or paused task'),
  tool_id: z.string().optional().describe('Optional specific tool call ID to abort (defaults to current running tool)'),
  activity_id: z.string().optional().describe('For scope "activity", target this exact activity. Omit to cancel the running activity or the first queued or paused one.'),
  reason: z.string().trim().min(1).max(2000).describe('Specific reason for cancellation, passed to the actor so it knows why the tool was terminated'),
});

export type CancelActorArgs = z.infer<typeof cancelActorSchema>;

export function executeCancelActor(
  args: CancelActorArgs,
  context: {
    caller: string;
    cancelTool: (actorId: string, toolId?: string, reason?: string) => {success: boolean; message: string};
    cancelActivity: (actorId: string, reason?: string, activityId?: string) => {success: boolean; message: string};
  },
): ToolResult {
  if (!isDirector(context.caller) && context.caller !== 'director') {
    return {
      text: 'Permission denied: Only Director Logox can cancel actor execution. Use SendMessage to inform Logox which activity should stop and why.',
      isError: true,
      disposition: 'denied',
    };
  }

  const {actor, scope, tool_id, activity_id, reason} = args;

  if (scope === 'tool') {
    const outcome = context.cancelTool(actor, tool_id, reason);
    return {
      text: outcome.success ? outcome.message : outcome.message + ' Use ListActors to confirm the actor and current activity. Use tool_id only when you have the active tool call ID.',
      isError: !outcome.success,
    };
  }

  if (scope === 'activity') {
    const outcome = context.cancelActivity(actor, reason, activity_id);
    return {
      text: outcome.success ? outcome.message : outcome.message + ' Use ListActors to find the actor and pass its live activity ID as activity_id.',
      isError: !outcome.success,
    };
  }

  return {
    text: `Unsupported cancellation scope: ${scope}. Set scope to "tool" or "activity".`,
    isError: true,
  };
}

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'CancelActor', category: 'orchestration', loading: 'eager', roles: 'director', terminalVisibility: 'card', description: 'Cancel a running, queued, or paused actor task'};
export const tool = defineTool({metadata, schema: cancelActorSchema, description: CANCEL_ACTOR_DESCRIPTION});
