import {ownerColor} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {clipLine} from '../terminal/text.js';
import {calculatePillsWidth, layoutPills} from './actor-pills.js';
import {FooterBar} from './footer-bar.js';
import {footerKeyLabel, footerNoteSegments, statusLeftText} from './footer-model.js';
import type {FooterShell} from './footer-shell.js';
import {statusbarLayout} from './statusbar.js';

/** Right-dock attention first, then admit widgets in the remaining space. */
export const classicFooter: FooterShell = {
  height: (rows, hasStatus) => rows < 2 ? 0 : hasStatus && rows >= 8 ? 2 : 1,
  pills: ({facts}, {roles, width}) => layoutPills(facts.actors, roles, width, facts.runningJobs, Math.max(0, width - 14)),
  status({facts, appearance}, {width, hoveredWidget}, pills) {
    const room = Math.max(0, width - calculatePillsWidth(pills) - (pills.length ? 1 : 0));
    return facts.status ? statusbarLayout({...facts.status, ...appearance.decoration}, room, appearance.layout?.modules,
      appearance.layout ?? undefined, {hovered: hoveredWidget, now: facts.now}) : {parts: [], regions: [], width: 0};
  },
  plan({facts}, view, activePills, footerLayout) {
    const {width, footerHeight, roles, windowColor, hoveredPill, menuHeight} = view;
    const {notice, hasStatus, own, currentView, demoScene, closing} = facts;
    const noticeInline = Boolean(notice) && (!hasStatus || footerHeight < 2);
    const pillsWidth = calculatePillsWidth(activePills);
    const statusLeft = statusLeftText(facts, view);
    const statusLeftColor = notice ? windowColor : own ? ownerColor(currentView, roles) : palette.muted;
    const footerStatusText = facts.status && !noticeInline ? footerLayout.parts.map(part => part.text).join('')
      : clipLine(statusLeft, Math.max(0, width - pillsWidth - (activePills.length ? 1 : 0)));
    const keys = menuHeight ? width < 45 ? 'Arrows select · Tab complete · Esc close' : 'Arrows select · Tab complete · Enter confirm · Esc close'
      : footerKeyLabel({own, closing, width});
    const footerNote = footerNoteSegments(facts, view, activePills, noticeInline);
    const bar = footerHeight > 0 && <FooterBar height={footerHeight} width={width} hasStatus={hasStatus} noticeInline={noticeInline} demoScene={demoScene} notice={notice}
      statusLeft={statusLeft} statusLeftColor={statusLeftColor} statusText={footerStatusText} layout={footerLayout} pills={activePills} pillsWidth={pillsWidth}
      hoveredPill={hoveredPill} keys={keys} note={footerNote.segments}/>;
    return {bar, activePills, footerLayout, footerNote, noticeInline, footerStatusText};
  },
};
