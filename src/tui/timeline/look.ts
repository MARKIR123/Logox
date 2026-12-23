/**
 * How a theme family draws the blocks of the timeline. `stage.ts` decides what is there, in which order, and keeps caching, folds and approvals; a look only
 * turns the finished data of one block into rows. Only blocks that really differ between families are listed; everything else is shared.
 *
 * A look must keep the block's ids (`messageId`, folds, jump targets), draw on `context.builder` as it is at that moment, and add no space around the block:
 * `speaker-blocks.ts` owns the gaps.
 */
import {familyPart} from '../appearance/family.js';
import {getToolUI} from '../../tools/ui-registry.js';
import type {ActorActivityContext} from '../../tools/orchestration/ActorTool/UI.js';
import type {ImageAttachment} from '../../context/images.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import {retroLook} from '../retro/look.js';
import type {FrameWrap, RowBuilder} from './scene.js';
import type {Synopsis} from '../../context/synopsis.js';
import {roundFooterText} from '../appearance/animation.js';
import {palette} from '../appearance/theme.js';

/** Shared until a family supplies a different drawing. No message or runtime lookup here. */
export function pushSynopsis(target: RowBuilder, id: string, synopsis: Synopsis, isOpen: boolean, rail: string, frame?: FrameWrap): void {
  const text = 'Synopsis' + (synopsis.title ? ' · ' + synopsis.title : '');
  target.pushOrdinaryCard({id, kind: 'Tool', title: text, expandable: true, bodyLines: [synopsis.summary], open: isOpen, railColor: rail,
    titleSegments: [{text, color: isOpen ? palette.fg : palette.muted, italic: true, selectionKey: id + ':title', selectionOffset: 0}],
    ...(frame ? {parentFrame: frame} : {})});
}

export function drawRoundFooter(target: RowBuilder, id: string, status: 'completed' | 'failed' | 'cancelled', elapsed: number, endAt: number, rail: string) {
  const tone = status === 'failed' ? palette.error : palette.muted;
  target.pushProse(id + '-footer', roundFooterText(status, elapsed, endAt), rail, 'body', undefined, undefined, tone);
}

export interface TimelineLook {
  /** Everything said about a dispatch belongs to its block: the projection then works out what goes where (`exchanges.ts`), and `stage.ts` leaves those messages out. */
  readonly grouped: boolean;
  /** One dispatch in the Director's window, with everything said about it. */
  dispatch(context: ActorActivityContext): void;
  /** How people speak in a window, where that differs from a name row with the words below it. */
  readonly speech?: SpeechLook;
  /** Marks where a grouped message arrived when something else stands between it and its block. */
  received(builder: RowBuilder, note: ReceivedNote, roles: ActorStyles): void;
}
export interface SpeechLook {
  /** What the person said, as one block: its first row takes the place of the name row (`turnStart`, message buttons, the pinned row). */
  person(builder: RowBuilder, words: {readonly id: string; readonly text: string; readonly clock: string; readonly attachments?: readonly ImageAttachment[] | undefined}, roles: ActorStyles): void;
  /** One message of the window's owner. A round has no name row then; its thinking still opens it. */
  owner(builder: RowBuilder, words: {readonly id: string; readonly text: string; readonly clock: string; readonly owner: string}, roles: ActorStyles): void;
  /** What the newest round waits for, as its last row until the footer takes its place. */
  waiting(builder: RowBuilder, id: string, label: string): void;
}
export interface ReceivedNote {readonly id: string; readonly from: string; readonly title: string; readonly time?: number | undefined; readonly target: string; readonly openFold: string}

const classic: TimelineLook = {
  grouped: false,
  dispatch: context => getToolUI('Actor').renderActivity?.(context),
  received() {},
};
export const timelineLook = familyPart<TimelineLook>(classic, retroLook);
