import type {Message} from '../../runtime/contracts.js';
import {isWakeBatch, parsePeerEnvelope} from '../../runtime/envelope.js';
import {automaNotice, inputKind} from '../../runtime/provenance.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import {expanderId, noticeFoldId, speakerHeaderId} from './fold-id.js';
import {isFailureNotice, pushNoticeRow, systemNoticeLabel} from './notice-row.js';
import {incomingEnvelopes, peerTags, pushPeerMessage, pushSpeakerHeader, type ReportReceipt} from './peer-message.js';
import type {FrameWrap, RowBuilder} from './scene.js';

interface Surface {
  roles: ActorStyles;
  frame?: FrameWrap;
  breakout?: boolean;
  /** A windowed surface records these draws in speaker order. */
  defer?: (id: string, draw: (target: RowBuilder) => void, estimate?: number, flags?: {speaker: boolean}) => void;
  blockGap?: (previous: number, kind: 'card' | 'prose' | 'separate') => (() => void) | undefined;
}

type Draw = () => void;

/** Deliveries include wake batches stored as actor inputs, but never a person's own text. */
export function isDelivery(message: Message): boolean {
  if (message.notice) return true;
  if (message.role !== 'user') return false;
  const kind = inputKind(message);
  return kind === 'collaboration' || kind === 'collaboration_interrupt' || (kind === 'actor' && isWakeBatch(message.text));
}

/**
 * Reserve the opening (name and grouped thinking) until the round is known. Leading inputs precede it.
 * After the first visible contribution, an input interrupts the speaker and the next contribution resumes
 * with just the name. A card's title already names its actor.
 */
export function speakerBlocks(builder: RowBuilder, surface: Surface) {
  const {rows} = builder;
  const {frame} = surface;
  const start = rows.length;
  let speaker: string | null = null;
  let opening: {at: number; afterInput: boolean; spoken: boolean} | undefined;

  function emit(id: string, draw: (target: RowBuilder) => void, speaker = false) {
    if (surface.defer) surface.defer(id, draw, 1, {speaker});
    else draw(builder);
  }

  function begin(who: string) {
    if (!frame) builder.pushBlank();
    opening = {at: rows.length, afterInput: false, spoken: false};
    speaker = who;
  }

  function separate(): (() => void) | undefined {
    if (rows.length > start && rows.at(-1)?.tone !== 'spacer') {
      if (!frame) {
        const deferred = surface.blockGap?.(rows.length - 1, 'separate');
        if (deferred) return deferred;
      }
      builder.pushBlank('', frame);
    }
    return undefined;
  }

  function incoming(draw: Draw, newSection = false) {
    let deferred: (() => void) | undefined;
    if (newSection) builder.pushBlank();
    else deferred = separate();
    const before = rows.length;
    draw();
    if (rows.length > before) deferred?.();
    if (opening && !opening.spoken) {
      opening.at = rows.length;
      opening.afterInput = true;
    } else {
      speaker = null;
    }
  }

  function gap(card: boolean): (() => void) | undefined {
    const last = rows.at(-1);
    if (!last || last.tone === 'spacer' || opening?.at === rows.length) return undefined;
    const deferred = surface.blockGap?.(rows.length - 1, card ? 'card' : 'prose');
    if (deferred) return deferred;
    if (!card || last.bg || last.band?.rail || !last.action) builder.pushBlank(builder.surfaceColor);
    return undefined;
  }

  function place(draw: Draw) {
    const deferred = gap(true);
    const before = rows.length;
    draw();
    if (rows.length > before) deferred?.();
  }

  /** A wake can mix system events and speakers. Only a speaker breaks out of the current rail. */
  function deliver(message: Message, options: {
    rail: string;
    noticeFrame?: FrameWrap;
    open?: ((id: string) => boolean) | undefined;
    receipt?: (body: string) => ReportReceipt | undefined;
    /** Takes over one message that is already shown elsewhere; false leaves it to be drawn here. */
    claim?: ((id: string) => boolean) | undefined;
  }) {
    const {rail, noticeFrame, open, receipt, claim} = options;
    const notice = (id: string, label: string, text: string) => place(() => emit(id, target => pushNoticeRow(target, {
      id, label, text, rail: surface.defer ? target.surfaceColor : rail, frame: noticeFrame, shell: message.notice?.kind === 'shell', tone: isFailureNotice(label) ? 'error' : undefined,
      expanded: open?.(noticeFoldId(id)) ?? false, bodyExpanded: open?.(expanderId(id)) ?? false,
    })));
    if (message.notice) {
      return notice(message.id, message.notice.label, message.notice.kind === 'automa' ? parsePeerEnvelope(message.text).body : message.text);
    }
    for (const {id, peer, interrupt} of incomingEnvelopes(message)) {
      if (claim?.(id)) continue;
      const from = (peer.from ?? message.source ?? 'peer').toLowerCase();
      if ((from === 'runtime' || from === 'automa') && !surface.roles[from]) {
        const label = from === 'automa' ? automaNotice(peer.summary).label : systemNoticeLabel(peer.summary ?? peer.body) || 'Runtime';
        notice(id, label, peer.body);
        continue;
      }
      incoming(() => emit(id, target => pushPeerMessage(target, {
        ...surface, id, from, to: peer.report ? undefined : peer.broadcast ? 'all' : message.ownerId, tags: peerTags(peer, interrupt),
        summary: peer.summary, body: peer.body, expanded: open?.(expanderId(id)) ?? false,
        ...(peer.report && receipt ? {report: receipt(peer.body)} : {}),
      }), !frame));
    }
  }

  function speak(who: string, id: string, draw: Draw, spacing?: 'card' | 'prose') {
    const before = rows.length;
    let deferred: (() => void) | undefined;
    if (speaker !== who) {
      deferred = separate();
      emit(speakerHeaderId(id), target => pushSpeakerHeader(target, {...surface, id: speakerHeaderId(id), who}), true);
    } else if (spacing) deferred = gap(spacing === 'card');
    const body = rows.length;
    draw();
    if (rows.length === body) {
      rows.length = before;
      return;
    }
    deferred?.();
    speaker = who;
    if (opening) opening.spoken = true;
  }

  /** Only detach this round's suffix. Earlier rounds and the settled prefix are never shifted. */
  function finish(draw: Draw) {
    if (!opening) return;
    const {at, afterInput, spoken} = opening;
    opening = undefined;
    const suffix = rows.splice(at);
    const deferred = afterInput ? separate() : undefined;
    const before = rows.length;
    draw();
    if (!spoken && rows.length === before) rows.length = at;
    else deferred?.();
    for (const row of suffix) rows.push(row);
  }

  // Save the deferred header position, not the header itself. New thinking and
  // live status still belong at the beginning of the resumed round.
  function checkpoint() {
    return {speaker, opening: opening && {...opening}};
  }
  function resume(saved: ReturnType<typeof checkpoint>) {
    speaker = saved.speaker;
    opening = saved.opening && {...saved.opening};
  }
  return {begin, incoming, deliver, speak, place, finish, checkpoint, resume};
}
