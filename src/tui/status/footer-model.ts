// Classic fallback strings and notification treatments.
import {demoRoles} from '../../demo/scene.js';
import {ownerHeader} from '../appearance/actor-style.js';
import {usedPercent} from './statusbar.js';
import {JOBS_PILL_ID, type ActivePillItem} from './actor-pills.js';
import type {FooterFacts} from './footer-facts.js';
import type {FooterView} from './footer-shell.js';
import {footerHints, jobsHoverDetail, notificationSegments, pillDetail, widgetDetail, type NoteSegment, type Notice} from './notification-line.js';
import {noticeRow, type NoticeRow} from './notice-line.js';
import {stageActorLabel} from '../theater/director.js';

export function statusLeftText({notice, status, demoScene, own, currentView, fallback, pending}: FooterFacts, {roles}: FooterView): string {
  if (notice || status) return notice;
  if (!demoScene) return `${own ? `${ownerHeader(currentView, roles)} · Own thread` : '◈ Logox'} · ${pending ? pending + ' pending' : 'Stage ready'}`;
  if (own) {
    const role = demoRoles[currentView as keyof typeof demoRoles];
    return `${role.symbol} ${role.name} · ${role.role} · Own thread`;
  }
  switch (fallback) {
    case 'approval': return '◈ Logox · Techne awaiting approval';
    case 'answer': return '◈ Logox · Kalon awaiting answer';
    case 'pending': return '◈ Logox · ' + pending + ' pending';
    case 'working': return '◈ Logox · Working';
    case 'complete': return '◈ Logox · Round complete · Anamnesis sorting candidates';
    default: return '◈ Logox · Stage ready';
  }
}

export function footerKeyLabel({own, closing, width}: {own: boolean; closing: boolean; width: number}): string {
  const backLabel = own ? 'Esc Back to Logox  ' : '';
  const keysLabel = closing
    ? 'Closing…'
    : own
      ? 'Enter Send'
      : 'Enter Send · Shift+Enter Newline · @actor Switch';
  const footerKeys = width < 32
    ? own ? 'Esc Back · Enter Send' : 'Enter Send · ^J Newline'
    : width < 60
      ? own ? 'Esc Back to Logox · Enter Send' : 'Enter Send · Shift+Enter Newline'
      : backLabel + keysLabel;
  return footerKeys;
}

/** Row 2: its segments and, when the persistent notice is what it shows, that notice's row plan (the clickable regions). */
export interface FooterNote {readonly segments: NoteSegment[]; readonly notice?: NoticeRow | undefined}

export function footerNoteSegments(facts: FooterFacts, view: FooterView, activePills: readonly ActivePillItem[], noticeInline: boolean): FooterNote {
  const {jobs, notice, noticeTone, status: footerStatus, own, closing, persistent, newlineEnter} = facts;
  const {hoveredPill, roles, hoveredWidget, windowColor, width, footerHeight, queuedHere, menuHeight, hoveredNotice, theaterHover} = view;
  if (footerHeight < 2) return {segments: []};
  /** Row 2: a held notice, else the detail of the hovered widget or pill, else the persistent notice, else faint key hints. */
  const pillHoverDetail = (): NoteSegment[] | undefined => {
    const owner = theaterHover?.id ?? hoveredPill;
    if (!owner) return undefined;
    const openHint = theaterHover ? 'double-click to open' : undefined;
    const pill = activePills.find(item => item.ownerId === owner);
    if (!pill) {
      if (!theaterHover) return undefined;
      const stage = stageActorLabel(theaterHover.fact);
      return pillDetail({symbol: roles[owner]?.symbol ?? '◈', name: roles[owner]?.name ?? owner, color: roles[owner]?.color, stage}, openHint);
    }
    if (pill.ownerId === JOBS_PILL_ID) return jobsHoverDetail(jobs ?? [], Date.now(), windowColor);
    const actor = facts.actors.find(item => item.id === pill.id);
    if (!actor) return;
    const {detail, title, tool, startedAt: first, context} = facts.actorDetail(actor);
    const stage = actor.state === 'question' ? 'Awaiting your answer' : actor.state === 'approval' ? 'Awaiting approval' + (tool ? ' · ' + tool : '')
      : detail?.split('\n')[0]?.replace(/^Failure reason: /, '').trim() || 'Failed';
    const percent = context ? usedPercent({context}) : undefined;
    return pillDetail({symbol: roles[pill.ownerId]?.symbol ?? '◈', name: roles[pill.ownerId]?.name ?? pill.ownerId, color: roles[pill.ownerId]?.color,
      title, stage, ...(first !== undefined ? {elapsedMs: Date.now() - first} : {}), ...(percent !== undefined ? {contextPercent: percent} : {})}, openHint);
  };
  const noteNotice: Notice | undefined = notice && !noticeInline ? {text: notice, tone: noticeTone} : undefined;
  const hoverDetail = hoveredPill || theaterHover ? pillHoverDetail() : hoveredWidget && footerStatus ? widgetDetail(hoveredWidget, footerStatus, windowColor, width) : undefined;
  const top = facts.demoScene ? undefined : persistent[0];
  const row = top && !noteNotice && !hoverDetail?.length ? noticeRow({top, total: persistent.length, width, hovered: hoveredNotice, hoverColor: windowColor}) : undefined;
  const segments = notificationSegments({notice: noteNotice, detail: hoverDetail, ...(row ? {persistent: row.segments} : {}),
    hints: footerHints({own, queued: queuedHere, menu: Boolean(menuHeight), closing, width, newlineEnter})}, width);
  return {segments, notice: row};
}
