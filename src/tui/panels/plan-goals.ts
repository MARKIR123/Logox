/** The stage replays dispatches; Plan counts the authored leaves. Only resolve the act being read. */
import type {Delegation} from '../../runtime/delegations.js';
import {leafCounts, workPhase, type DerivedPlan, type LeafProgress} from '../../runtime/plan.js';
import type {ActModel, ProgrammeAct, ProgrammeTask} from '../../runtime/team-acts.js';

export interface PlanAct extends ProgrammeAct {
  readonly planId?: string;
  readonly execution?: readonly Delegation[];
}

export function goalProgress(nodes: DerivedPlan['nodes']): LeafProgress {
  const statuses = new Map(nodes.filter(node => node.status !== 'abandoned').map(node => [node.id, node.status]));
  return leafCounts(nodes.filter(node => statuses.has(node.id) && !node.children.some(id => statuses.has(id))), statuses);
}

/** Use links before roots. A shared root identifies a plan, never the step that hired a worker. */
export function planAct(model: ActModel, index: number, delegations: readonly Delegation[], current: DerivedPlan | undefined,
  forRoot: (root: string) => DerivedPlan | undefined): PlanAct | undefined {
  const act = model.acts[index] ?? model.acts.at(-1);
  if (!act) return undefined;
  const ids = new Set(act.span.works);
  const work = delegations.filter(item => ids.has(item.id));
  const roots = new Set(work.map(item => item.rootId));
  const linked = current?.nodes.some(node => model.nodeAct.get(node.id) === act.index);
  const plan = linked ? current : roots.size === 1 ? forRoot(work[0]!.rootId) : undefined;
  const nodes = (plan?.nodes ?? []).filter(node => node.status !== 'abandoned' && (!linked || model.nodeAct.get(node.id) === act.index));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const named = new Set<string>();
  const tasks = nodes.map((node): ProgrammeTask => {
    for (const link of node.links) named.add(link.activityId ?? link.automaJob!);
    let depth = 0;
    for (let id = node.parent; id && byId.has(id); id = byId.get(id)?.parent) depth++;
    return {id: node.id, title: node.title, owner: node.owner, depth, status: node.status,
      after: node.after.map(id => plan?.nodes.find(other => other.id === id)?.title ?? 'an earlier step'),
      workers: node.links.filter(link => link.automaJob).length, forked: !!node.forked,
      ...(node.took !== undefined ? {took: node.took} : {})};
  });
  const execution = work.filter(item => !named.has(item.id));
  const progress = goalProgress(nodes);
  const status = progress.failed ? 'failed' : progress.done === progress.total && progress.total ? 'done'
    : nodes.some(node => node.status === 'running') || progress.done ? 'running' : 'pending';
  return {index: act.index, title: plan?.title ?? 'No plan for this act', ...(plan ? {planId: plan.id} : {}),
    progress, status, open: act.span.closedAt === undefined, tasks, execution};
}

export function executionStatus(item: Delegation) {
  const phase = workPhase(item.status, item.unfinished);
  return phase === 'completed' ? 'done' : phase;
}
