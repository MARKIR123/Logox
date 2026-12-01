export const CANCEL_ACTOR_TOOL_NAME = 'CancelActor';

export const CANCEL_ACTOR_DESCRIPTION =
  'Cancel a stuck tool call or an entire actor activity. Scope "tool" kills the blocked tool process tree and returns the reason to the actor. Scope "activity" cancels a running, queued or paused task. Set activity_id to select a specific task.';
