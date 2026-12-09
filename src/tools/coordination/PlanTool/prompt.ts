export const PLAN_TOOL_NAME = 'Plan';

export const PLAN_DESCRIPTION = `The plan is the unit of work of this session: phases, steps and tasks (three levels), each with an owner, dependencies, acceptance checks and evidence. One plan is open at a time. Create it when you start doing work (same reply as your first action); a new request becomes new nodes (add); accept a node only on evidence; close it with \`close\` once every node is settled and nothing runs, in the same reply as your final answer. A closed plan reopens when you add nodes; the next plan is created after the close.

- Node ids are positional (\`1\`, \`1.2\`); \`after\` in \`create\`/\`add\` may name a sibling in the same call by title.
- Link work to the plan: pass \`node\` when you dispatch with Actor or Automa; a node's status then follows that work by itself. You never set running, done or failed. An Actor task without \`node\` becomes a top-level node of the open plan (created if none is open).
- Companions may split the node they own into sub-steps for themselves or for Automa, and accept those sub-steps; the Director accepts top-level nodes and closes the plan.
- People read and edit the plan file under .logox/plans/; ids in its comments stay fixed.`;
