import type {ActorStyles} from '../appearance/actor-style.js';
import {speakerHeaderId} from './fold-id.js';
import {pushSpeakerHeader} from './peer-message.js';
import type {FrameWrap, RowBuilder} from './scene.js';

interface Surface {
  roles: ActorStyles;
  frame?: FrameWrap;
  breakout?: boolean;
}

type Draw = () => void;

/**
 * Reserve the opening (name and grouped thinking) until the round is known. Leading inputs precede it.
 * After the first visible contribution, an input interrupts the speaker and the next contribution resumes
 * with just the name. A card's title already names its actor until an input takes the floor.
 */
export function speakerBlocks(builder: RowBuilder, surface: Surface) {
  const {rows} = builder;
  const {frame} = surface;
  const start = rows.length;
  let speaker: string | null = null;
  let opening: {who: string; id: string; at: number; afterInput: boolean; spoken: boolean} | undefined;

  function begin(who: string, id: string) {
    if (!frame) builder.pushBlank();
    opening = {who, id, at: rows.length, afterInput: false, spoken: false};
    speaker = who;
  }

  function separate() {
    if (rows.length > start && rows.at(-1)?.tone !== 'spacer') builder.pushBlank('', frame);
  }

  function incoming(draw: Draw, newSection = false) {
    if (newSection) builder.pushBlank();
    else separate();
    draw();
    if (opening && !opening.spoken) {
      opening.at = rows.length;
      opening.afterInput = true;
    } else {
      speaker = null;
    }
  }

  function gap(card: boolean) {
    const last = rows.at(-1);
    if (!last || last.tone === 'spacer' || opening?.at === rows.length) return;
    if (last.bg || !last.action || (last.action.owner && !card)) builder.pushBlank(builder.surfaceColor);
  }

  function place(draw: Draw) {
    gap(true);
    draw();
  }

  function speak(who: string, id: string, draw: Draw, spacing?: 'card' | 'prose') {
    const before = rows.length;
    if (speaker !== who) {
      separate();
      pushSpeakerHeader(builder, {...surface, id: speakerHeaderId(id), who});
    } else if (spacing) gap(spacing === 'card');
    const body = rows.length;
    draw();
    if (rows.length === body) {
      rows.length = before;
      return;
    }
    speaker = who;
    if (opening) opening.spoken = true;
  }

  /** Only detach this round's suffix. Earlier rounds and the settled prefix are never shifted. */
  function finish(draw: Draw) {
    if (!opening) return;
    const {who, id, at, afterInput, spoken} = opening;
    opening = undefined;
    const suffix = rows.splice(at);
    if (afterInput) {
      separate();
      if (frame) pushSpeakerHeader(builder, {...surface, id: speakerHeaderId(id), who});
    }
    const before = rows.length;
    draw();
    if (!spoken && rows.length === before) rows.length = at;
    for (const row of suffix) rows.push(row);
  }

  return {begin, incoming, speak, place, finish};
}
