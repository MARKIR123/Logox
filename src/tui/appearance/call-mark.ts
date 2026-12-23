/**
 * The mark in front of a tool call. Retro Modern keeps one square and lets fill, colour and light tell the state: `▫` has not started, `▪` did or is running,
 * red is a failure, and only a running one is lit (`row-presentation.ts:decorateRow` breathes it). Classic has one block for every state.
 */
import {palette} from '../../config/theme-palette.js';
import {familyPart} from './family.js';

export const TOOL_MARK = '▮';
/** The mark a tool record really shows. */
export const toolMark = familyPart(TOOL_MARK, '▪');
const openMark = familyPart(TOOL_MARK, '▫');
const stateful = familyPart(false, true);

export interface CallState {readonly state: string; readonly waiting?: string | undefined}
export const callMark = ({state}: CallState): string => state === 'queued' || state === 'waiting' ? openMark() : toolMark();
/** The colour a state gives the mark at rest; undefined leaves it to the row. A call held up by a retry waits for the network, any other for the person. */
export function callMarkColor({state, waiting}: CallState, lit?: string): string | undefined {
  if (state === 'failed') return palette.error;
  if (!stateful()) return undefined;
  if (state === 'waiting' && !/retry/i.test(waiting ?? '')) return palette.highlight;
  return state === 'running' ? lit : undefined;
}
