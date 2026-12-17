import stringWidth from 'string-width';
import {clipLine} from '../terminal/text.js';

/** Most pending rows shown above the composer; older ones stay queued and are hidden. */
export const PENDING_VISIBLE_MAX = 3;
const BADGE = 'Queued · ', RESTORED_BADGE = 'Restored · ';
const SEND = 'Send now', RESTORED_SEND = 'Send';
const EDIT = 'Edit';

export interface PendingRowLayout {
  /** Muted message text (with the target prefix), already clipped to its column. */
  readonly left: string;
  /** Gap between the text and the controls. */
  readonly gap: number;
  readonly badge: string;
  readonly send: {readonly text: string; readonly x0: number; readonly x1: number} | undefined;
  readonly edit: {readonly text: string; readonly x0: number; readonly x1: number} | undefined;
}

/** What a row's controls say; the layout drops them as the terminal narrows. */
export interface PendingRowSpec {
  readonly badge: string;
  readonly send: string;
  /** Whether the row has the `Edit` control (the user's own queued messages; mailbox items cannot be edited). */
  readonly edit: boolean;
}
const QUEUED_SPEC: PendingRowSpec = {badge: BADGE, send: SEND, edit: true};
/** A held mailbox item: `Held · Send now`, no `Edit`. */
export const MAILBOX_SPEC: PendingRowSpec = {badge: 'Held · ', send: SEND, edit: false};

/**
 * One pending row: `<text clipped>   Queued · Send now  Edit` (`Restored · Send  Edit` for a message loaded from a previous session; a mailbox item `Held · Send now`). Controls drop out as the terminal narrows (badge first, then `Send now`, then `Edit`)
 * so the text keeps at least a few columns; x ranges are screen columns for mouse hit-testing.
 */
export function pendingRowLayout(width: number, text: string, target?: string, restored = false): PendingRowLayout {
  const flat = (target ? '→ ' + target + ' · ' : '') + text.replace(/\s*\n\s*/g, ' ↵ ').trim();
  return specRowLayout(width, flat, restored ? {badge: RESTORED_BADGE, send: RESTORED_SEND, edit: true} : QUEUED_SPEC);
}
/** The same row for any spec; `flat` is the already flattened text. */
export function specRowLayout(width: number, flat: string, spec: PendingRowSpec): PendingRowLayout {
  const SEND_LABEL = spec.send;
  const variants: Array<{badge: string; send: boolean; edit: boolean}> = [
    {badge: spec.badge, send: true, edit: spec.edit}, {badge: '', send: true, edit: spec.edit},
    ...(spec.edit ? [{badge: '', send: false, edit: true}] : []), {badge: '', send: false, edit: false},
  ];
  const minText = 6;
  const pick = variants.find(variant => {
    const controls = stringWidth(variant.badge) + (variant.send ? stringWidth(SEND_LABEL) : 0) + (variant.edit ? (variant.send ? 2 : 0) + stringWidth(EDIT) : 0);
    return width - controls - (controls ? 2 : 0) >= Math.min(minText, stringWidth(flat))
  }) ?? variants[variants.length - 1]!;
  const sendWidth = pick.send ? stringWidth(SEND_LABEL) : 0;
  const editWidth = pick.edit ? stringWidth(EDIT) : 0;
  const controls = stringWidth(pick.badge) + sendWidth + (pick.edit ? (pick.send ? 2 : 0) + editWidth : 0);
  const textWidth = Math.max(0, width - controls - (controls ? 2 : 0));
  const left = clipLine(flat, textWidth);
  const gap = Math.max(0, width - stringWidth(left) - controls);
  let x = stringWidth(left) + gap + stringWidth(pick.badge);
  const send = pick.send ? {text: SEND_LABEL, x0: x, x1: x + sendWidth} : undefined;
  x += sendWidth + (pick.send && pick.edit ? 2 : 0);
  const edit = pick.edit ? {text: EDIT, x0: x, x1: x + editWidth} : undefined;
  return {left, gap, badge: pick.badge, send, edit};
}
