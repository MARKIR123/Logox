import {defineTool} from '../../metadata.js';
import {READ_ACTOR_DESCRIPTION} from './prompt.js';
import {z} from 'zod';

export const readActorSchema = z.strictObject({
  ownerId: z.string().min(1),
  activityId: z.string().optional(),
});

export type ReadActorArgs = z.infer<typeof readActorSchema>;

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'ReadActor', category: 'orchestration', loading: 'eager', roles: 'director', terminalVisibility: 'card', description: 'Inspect persona details of a specific actor'};
export const tool = defineTool({metadata, schema: readActorSchema, description: READ_ACTOR_DESCRIPTION});
