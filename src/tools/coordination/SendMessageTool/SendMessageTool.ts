import {defineTool} from '../../metadata.js';
import {diagnoseSendMessage} from './diagnostic.js';
import {z} from 'zod';
import {SEND_MESSAGE_DESCRIPTION} from './prompt.js';
import type {ToolDefinition} from '../../../runtime/messages.js';

export const sendMessageSchema = z.strictObject({
  to: z.string().min(1).describe('Recipient actor, logox, or all'),
  message: z.string().trim().min(1).max(4000).describe('Message, blocker report, consultation, or intervention'),
  type: z.enum(['inform', 'ask', 'reply', 'withdraw']).optional(),
  about: z.literal('work').optional().describe('Only with ask: request a result from current work or a coordination decision from Logox.'),
  mode: z.enum(['queue', 'interrupt']).optional().describe('Interrupt only for an urgent direct correction, not a question.'),
  summary: z.string().max(200).optional().describe('Short communication label'),
});

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'SendMessage', category: 'coordination', loading: 'eager', roles: 'all', terminalVisibility: 'notice', description: 'Deliver message to director or peer actor'};
export const tool = defineTool({metadata, schema: sendMessageSchema, description: SEND_MESSAGE_DESCRIPTION, diagnose: diagnoseSendMessage});
export const sendMessageTool: ToolDefinition = tool.definition;
