export const PLAN_TOOL_NAME = 'Plan';

export const PLAN_DESCRIPTION = `Director: Add each new request to the open plan (\`add\`), even a simple one. With no open plan, create one in the same reply as your first action for multi-step work, delegation or an explicit user request for a plan. Otherwise skip Plan entirely: answer directly or use the needed tool and answer. If the work becomes multi-step, plan then.

One plan at a time: phases, steps and tasks (three levels), each with an owner, dependencies, acceptance checks and evidence. Accept only on evidence; use \`close\` in the same reply as your final answer once every node is settled and nothing runs. After closing, \`add\` reopens the plan; \`create\` starts the next one.

- Node ids are positional (\`1\`, \`1.2\`); \`after\` in \`create\`/\`add\` may name a sibling in the same call by title.
- Link work to the plan: pass \`node\` when you dispatch with Actor or Automa; a node's status then follows that work by itself. You never set running, done or failed. An Actor task without \`node\` becomes a top-level node of the open plan (created if none is open).
- Companions may split the node they own into sub-steps for themselves or for Automa, and accept those sub-steps; the Director accepts top-level nodes and closes the plan.
- People read and edit the plan file under .logox/plans/; ids in its comments stay fixed.`;
