import {useCallback, useMemo, useState} from 'react';
import type {StatusbarSnapshot} from '../../config/statusbar-preferences.js';
import {uiSettings} from '../../config/ui-settings.js';
import type {PortfolioActivities} from '../../demo/portfolio.js';
import type {DemoSceneState} from '../../demo/scene.js';
import {isRunnable} from '../../runtime/activity-status.js';
import type {Interaction, Activity, RuntimeSnapshot} from '../../runtime/contracts.js';
import {messageFrame} from '../../runtime/message-frame.js';
import type {NoticeBoard, NoticeTone, PersistentNotice} from '../../runtime/notices.js';
import type {StageStatus} from '../../runtime/stage-status.js';
import type {ActorStyles} from '../appearance/actor-style.js';
import type {PillFact} from './pill-facts.js';
import {useAttentionFacts, useShellJobs, type ShellJobsSource} from './use-active-pills.js';
import {useFooterClock} from './use-footer-clock.js';
import {usePersistentNotices} from './use-persistent-notices.js';

export interface FooterSource {
  getStatus: ((ownerId: string) => StageStatus) | undefined;
  currentView: string; structureRev: number; themeVersion: number; statusRevision: string | number | undefined;
  layout: StatusbarSnapshot | null | undefined; snapshot: RuntimeSnapshot; sessionId: string;
  shellJobs: ShellJobsSource | undefined; noticeBoard: NoticeBoard | undefined; backgroundWaiting: number; roles: ActorStyles;
  demoScene: boolean; own: boolean; request: Interaction | undefined; scenario: PortfolioActivities | undefined;
  pending: readonly Interaction[]; activities: readonly Activity[]; scene: DemoSceneState;
  notice: string; noticeTone: NoticeTone; closing: boolean;
}

/** No geometry or profile decoration crosses into facts, including on a status refresh. */
export function useFooterFacts({getStatus, currentView, structureRev, themeVersion, statusRevision, layout, snapshot, sessionId,
  shellJobs, noticeBoard, backgroundWaiting, roles, demoScene, own, request, scenario, pending, activities, scene, notice, noticeTone, closing}: FooterSource) {
  const [now, tick] = useState(() => Date.now());
  const reading = useMemo(() => {
    if (!getStatus) return;
    const {symbol, color, ...status} = getStatus(currentView);
    return {status, decoration: {...(symbol !== undefined ? {symbol} : {}), ...(color !== undefined ? {color} : {})}};
  }, [getStatus, currentView, structureRev, themeVersion, now, statusRevision]);
  useFooterClock(Boolean(reading?.status.cache && layout?.modules.some(module => module.id === 'cache' && module.enabled)), tick);
  const {jobs, running, pill} = useShellJobs(demoScene ? undefined : shellJobs);
  const actors = useAttentionFacts(snapshot, sessionId);
  // Only the hovered actor needs a transcript lookup and a second status read.
  const actorDetail = useCallback((actor: PillFact) => {
    const activity = snapshot.activities.find(item => item.activityId === actor.id);
    const asked = actor.state === 'approval' ? snapshot.interactions.find(item => item.sessionId === sessionId && item.status === 'pending' && item.kind === 'permission' && item.ownerId === actor.ownerId) : undefined;
    const startedAt = messageFrame(snapshot).forActivity(actor.id).find(message => message.time !== undefined)?.time;
    return {title: activity?.taskTitle ?? activity?.title, detail: activity?.detail, tool: asked?.kind === 'permission' ? asked.tool : undefined,
      startedAt, context: getStatus?.(actor.ownerId).context};
  }, [snapshot, sessionId, getStatus]);
  const local = usePersistentNotices({board: demoScene ? undefined : noticeBoard, snapshot, sessionId, roles});
  const persistent = useMemo<readonly PersistentNotice[]>(() => backgroundWaiting ? [{
    id: 'background-sessions', kind: 'pending', at: 0, tone: 'warning',
    parts: [{text: backgroundWaiting + (backgroundWaiting === 1 ? ' session needs input' : ' sessions need input') + ' · Ctrl+R', action: {kind: 'command', name: 'resume'}}],
  }, ...local] : local, [backgroundWaiting, local]);
  const fallback = !reading && demoScene && !own && !notice ?
    request && request.activityId === scenario?.techne ? 'approval' : request && request.activityId === scenario?.kalon ? 'answer' :
    pending.length ? 'pending' : activities.some(item => item.kind !== 'anamnesis' && isRunnable(item.status)) ? 'working' :
    scene.style && scene.runtime?.kalon === 'completed' ? 'complete' : 'ready' : undefined;
  const runningJobs = useMemo(() => pill, [running, pill?.oldestMs]);
  const facts = {status: reading?.status, hasStatus: Boolean(getStatus), now, currentView, own, demoScene, fallback, pending: pending.length,
    notice, noticeTone, persistent, closing, newlineEnter: uiSettings().enterKey === 'newline', actors, actorDetail, jobs, running, runningJobs} as const;
  return {facts, appearance: {decoration: reading?.decoration, layout, themeVersion}};
}
export type FooterProjection = ReturnType<typeof useFooterFacts>;
export type FooterFacts = FooterProjection['facts'];
