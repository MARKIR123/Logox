import type {DerivedPlan} from '../../runtime/plan.js';

/** What the timeline needs of the plan board: a plan of this session by id with live statuses (`src/store/plans.ts:PlanBoard.mine`, which never reads files). */
export interface LivePlans {mine(id: string): DerivedPlan | undefined}

let source: LivePlans | undefined;

/** The application hands over the session's plan board; a Plan card reads the plan from it at render time. `undefined` detaches (the card then shows what its call returned). */
export function setLivePlans(next: LivePlans | undefined): void {source = next;}

/** The plan as it stands now, or undefined when no board is attached or the plan is not this session's. */
export function livePlan(id: string): DerivedPlan | undefined {return source?.mine(id);}
