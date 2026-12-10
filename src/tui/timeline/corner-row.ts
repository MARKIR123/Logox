import {cast} from '../../actors/ensemble.js';
import {ownerColor, ownerStyle, type ActorStyles} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {pushPeerBody} from './peer-message.js';
import type {createBuilder, FrameWrap} from './scene.js';
import {SEPARATOR} from './scene.js';
import {CORNER_INDENT, hostFrame, indented, pushCornerRow} from './corner-core.js';

export {CORNER, CORNER_INDENT, pushCornerRow, pushCornerText} from './corner-core.js';
export {faultFoldId, pushCornerFault, type CornerFault} from './tool-card.js';

type Builder = ReturnType<typeof createBuilder>;

/**
 * A speaker's reply drawn under the row it answers: `  ⎿ <Name> · reply`, then the Markdown body capped at 12 rows with the shared `… N more lines` expander
 * (fold `<id>-more`), indented under the name.
 */
export function pushCornerBlock(builder: Builder, block: {id: string; from: string; tag: string; body: string; expanded: boolean; frame?: FrameWrap | undefined; roles?: ActorStyles | undefined}): void {
  const roles = block.roles ?? cast, f = hostFrame(builder, block.frame);
  const style = ownerStyle(block.from, roles), color = ownerColor(block.from, roles);
  pushCornerRow(builder, block.id, [{text: style ? style.symbol + ' ' + style.name : block.from, color, bold: true, selectionKey: block.id + ':name', selectionOffset: 0},
    {text: SEPARATOR, color: palette.muted, separator: true}, {text: block.tag, color: palette.muted}], f);
  pushPeerBody(builder, {id: block.id, body: block.body, expanded: block.expanded, color, frame: indented(f, CORNER_INDENT + 2)});
}

