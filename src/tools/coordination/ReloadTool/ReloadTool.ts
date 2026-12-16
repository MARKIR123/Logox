import {defineTool} from '../../metadata.js';
import {RELOAD_DESCRIPTION} from './prompt.js';
import {z} from 'zod';
import type {ToolMetadataInput} from '../../metadata.js';

export const reloadSchema = z.strictObject({});
export const metadata: ToolMetadataInput = {name: 'Reload', category: 'coordination', roles: 'director', loading: 'eager',
  terminalVisibility: 'silent', description: 'Request a Logox restart after this round'};
export const tool = defineTool({metadata, schema: reloadSchema, description: RELOAD_DESCRIPTION});
