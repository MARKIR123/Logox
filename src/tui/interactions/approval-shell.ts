import {dressApproval, retroApproval, retroApprovalSheet} from '../retro/approval.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import type {SceneRow} from '../timeline/scene.js';
import {faintColor} from '../appearance/colors.js';
import {familyPart} from '../appearance/family.js';
import {palette} from '../appearance/theme.js';
import type {ApprovalModel} from './approval-view.js';
import type {QuestionArea, QuestionLayout} from './question-shell.js';

/** Decorative marks take one cell. No request, labels, shortcut keys or actions enter this interface. */
export interface ApprovalPaint {
  readonly marks: {readonly selected: string; readonly risk: string; readonly command: string; readonly caret: string; readonly prompt: string; readonly prev: string; readonly next: string};
  readonly accent: string; readonly text: string; readonly muted: string; readonly scope: string;
  readonly warning: string; readonly error: string; readonly hint: string; readonly caret: string;
}
export type ApprovalShell = (accent: string) => ApprovalPaint;
export const classicApproval: ApprovalShell = accent => ({
  marks: {selected: '❯', risk: '▲', command: '$', caret: '▌', prompt: '›', prev: '‹', next: '›'},
  accent, text: palette.fg, muted: palette.muted, scope: palette.path, warning: palette.warning, error: palette.error,
  hint: faintColor(), caret: palette.accent,
});
export const approvalShell = familyPart(classicApproval, retroApproval);
/** What the finished rows of a standalone request stand on. It may repaint rows from `first` on, never move, add or drop one. */
export type ApprovalDress = (rows: SceneRow[], first: number, width: number, owner: string, roles?: ActorStyles) => void;
export const approvalDress = familyPart<ApprovalDress | undefined>(undefined, dressApproval);
/** Only what the sheet shows. `text` and `cursor` are the note of a denial; `shortcuts` says whether the letter keys answer now. */
export interface ApprovalFacts {
  readonly model: ApprovalModel; readonly actorName: string; readonly selected: number; readonly noting: boolean; readonly text: string; readonly cursor: number;
  readonly error: string; readonly focused: boolean; readonly shortcuts: boolean; readonly multi?: {readonly index: number; readonly total: number} | undefined;
}
/** The request as a pane over the composer. Nothing comes back when the area cannot hold the whole command: the host then keeps the card in the conversation. */
export type ApprovalSheet = (facts: ApprovalFacts, area: QuestionArea) => QuestionLayout | undefined;
export const approvalSheet = familyPart<ApprovalSheet | undefined>(undefined, retroApprovalSheet);
