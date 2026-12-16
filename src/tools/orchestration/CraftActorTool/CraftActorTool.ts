import {defineTool} from '../../metadata.js';
import {CRAFT_ACTOR_DESCRIPTION} from './prompt.js';
import {z} from 'zod';

export const craftActorSchema = z.strictObject({
  content: z.string().min(1).max(65536).describe('The whole profile: YAML frontmatter, then the Markdown persona body'),
  scope: z.enum(['project', 'user']).optional().describe('project (default): this project only, .logox/actors/<id>.md; user: every project, ~/.logox/actors/<id>.md'),
});

export type CraftActorArgs = z.infer<typeof craftActorSchema>;

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'CraftActor', category: 'orchestration', roles: 'director', terminalVisibility: 'card', description: 'Create and register a new persistent actor persona'};
export const tool = defineTool({metadata, schema: craftActorSchema, description: CRAFT_ACTOR_DESCRIPTION});
