import {defineTool} from '../../metadata.js';
import {diagnoseSendMessage} from './diagnostic.js';
import {z} from 'zod';
import {SEND_MESSAGE_DESCRIPTION} from './prompt.js';
import type {ToolDefinition} from '../../../runtime/messages.js';

export const sendMessageSchema = z.strictObject({
  to: z.string().min(1).describe('Recipient actor, logox, or all'),
  message: z.string().trim().min(1).max(4000).describe('Message, blocker report, consultation, or intervention'),
  type: z.enum(['inform', 'ask', 'reply', 'withdraw']).optional().describe('inform (default): one way. ask: you need an answer before finishing. reply: final answer. withdraw: close your own open asks to this recipient.'),
  mode: z.enum(['queue', 'interrupt']).optional(),
  summary: z.string().max(200).optional().describe('Short communication label'),
  wake: z.boolean().optional().describe('Set true only if an idle recipient (teammate or Director) must start a turn now to act on this message (default false: it waits in the inbox)'),
});

export const metadata: import('../../metadata.js').ToolMetadataInput = {name: 'SendMessage', category: 'coordination', loading: 'eager', roles: 'all', terminalVisibility: 'notice', description: 'Deliver message to director or peer actor'};
export const tool = defineTool({metadata, schema: sendMessageSchema, description: SEND_MESSAGE_DESCRIPTION, diagnose: diagnoseSendMessage});
export const sendMessageTool: ToolDefinition = tool.definition;
