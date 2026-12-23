import {useMemo, type ReactNode} from 'react';
import type {StatusbarId} from '../../config/statusbar-preferences.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import type {ActorFact} from '../theater/director.js';
import type {ActivePillItem} from './actor-pills.js';
import type {FooterProjection} from './footer-facts.js';
import type {FooterNote} from './footer-model.js';
import type {statusbarLayout} from './statusbar.js';

export interface FooterView {
  width: number; footerHeight: number; roles: ActorStyles; windowColor: string;
  hoveredPill: string | null; hoveredWidget: StatusbarId | null; hoveredNotice: string | null;
  menuHeight: number; queuedHere: number;
  theaterHover: {readonly id: string; readonly fact: ActorFact | undefined} | undefined;
}
export interface FooterPlan {
  activePills: readonly ActivePillItem[];
  footerLayout: ReturnType<typeof statusbarLayout>;
  footerNote: FooterNote;
  noticeInline: boolean;
  footerStatusText: string;
  bar: ReactNode;
}
/** Pure planning stages; switching shells never changes the hook order. The view and the mouse router share one plan. */
export interface FooterShell {
  height(rows: number, hasStatus: boolean): number;
  pills(data: FooterProjection, view: FooterView): FooterPlan['activePills'];
  status(data: FooterProjection, view: FooterView, pills: FooterPlan['activePills']): FooterPlan['footerLayout'];
  plan(data: FooterProjection, view: FooterView, pills: FooterPlan['activePills'], layout: FooterPlan['footerLayout']): FooterPlan;
}

export function useFooterLayout(shell: FooterShell, data: FooterProjection, view: FooterView) {
  const {facts: f, appearance: a} = data;
  const pills = useMemo(() => shell.pills(data, view), [shell, f.actors, f.runningJobs, view.roles, view.width, a.themeVersion]);
  const status = useMemo(() => shell.status(data, view, pills),
    [shell, pills, f.status, f.now, a.layout, a.decoration, a.themeVersion, view.width, view.hoveredWidget, view.windowColor]);
  return useMemo(() => shell.plan(data, view, pills, status),
    [shell, pills, status, f.currentView, f.own, f.demoScene, f.fallback, f.pending, f.notice, f.noticeTone, f.persistent, f.closing, f.newlineEnter,
      f.actorDetail, f.jobs, view.footerHeight, view.hoveredPill, view.hoveredNotice, view.menuHeight, view.queuedHere, view.theaterHover?.id, view.theaterHover?.fact]);
}
