import {z} from 'zod';
import type {ToolMetadataInput} from '../../metadata.js';

export const reloadSchema = z.strictObject({});
export const metadata: ToolMetadataInput = {name: 'Reload', category: 'coordination', roles: 'director', loading: 'eager',
  terminalVisibility: 'card', description: 'Request a Logox restart after this round'};
