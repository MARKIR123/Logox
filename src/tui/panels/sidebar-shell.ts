import type {TaskGraph} from '../../runtime/task-graph.js';
import type {PlanePane, SideSegment} from '../terminal/terminal-plane.js';
import type {PlanAct} from './plan-goals.js';
import type {ListModel, ListView} from './sidebar-pages.js';
import type {HeaderTarget, SidebarTabsState, TabMenuState} from './sidebar-tabs.js';
import type {TeamLayout, TeamView} from './team-sidebar.js';

/** The viewed session only. The plan page can show a different act from the live graph. */
export interface SidebarFacts {
  readonly tabs: SidebarTabsState;
  readonly plan: PlanAct | undefined;
  readonly graph: TaskGraph | undefined;
  readonly teamView: TeamView;
  readonly view: ListView;
  readonly focused: boolean;
  /** 0..1 while the keyboard arrives or leaves. */
  readonly focusLevel?: number | undefined;
  readonly headerFocused: boolean;
  readonly headerHover: HeaderTarget | undefined;
  readonly tabMenu: TabMenuState | undefined;
}

type Lines = readonly (readonly SideSegment[])[];
/** Preserve these cell positions: the existing tab, replay, graph and list controllers own all interactions. */
export interface SidebarArea {
  readonly width: number; readonly height: number;
  readonly overlay: boolean; readonly windowColor: string;
  readonly classic: Lines;
  readonly layout: TeamLayout | undefined;
  readonly page: ListModel | undefined;
}
export interface SidebarDrawing {
  readonly lines: Lines;
  /** Optional overlay only; samples are local to the panel, including the blur margin. */
  readonly paint?: PlanePane['paint'] | undefined;
}
export type SidebarShell = (facts: SidebarFacts, area: SidebarArea) => SidebarDrawing;
export const classicSidebar: SidebarShell = (_facts, area) => ({lines: area.classic});

export function sidebarPane({paint}: SidebarDrawing, {overlay, width, height}: Pick<SidebarArea, 'overlay' | 'width' | 'height'>, timelineWidth: number): PlanePane | undefined {
  if (!overlay || !paint || timelineWidth < width || height < 1) return;
  const x = timelineWidth - width;
  return {x, y: 0, width, height, paint: behind => paint((col, row) => behind(x + col, row))};
}
