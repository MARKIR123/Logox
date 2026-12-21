---
name: team
description: Choose a role and model for delegation or a second opinion. For model preferences use setup-team.
---

# Choose complementary help

## 1. Start from the missing judgment
What could change the decision? A clear typo needs one editor, not a panel. If the user asks only for a recommendation, give it without dispatching. The `/team` command controls the sidebar, not model selection.

## 2. Separate responsibility from capability
- Choose an owner by domain, context and access. A role is not a model. Check relevant project preferences (such as `[[model-collaboration]]` if present); don't require a profile or a setup interview. Prefer a concrete success in similar work to a generic reputation. Look for a blind spot the reviewer can challenge.
- Check the candidate against required inputs, data boundaries, time and cost. `ListActors` shows workload and, when known, the selected `taskModel` for the displayed activity. Match its ID. Check `switchedFrom`: a mixed run may not meet an independence requirement. An idle `nextModel`, a default or an installed CLI is only a candidate. Verify the actual assignment from the runtime or worker receipt. If missing, say unknown. Different actors on one model can offer different perspectives, not a different-model check.
- Actor dispatch names a colleague; it cannot pin a model. Automa selects a configured route, not an arbitrary model; route and write grants are independent. Do not change bindings or send data outside the approved scope to obtain diversity.

## 3. Make the smallest useful handoff
State who, why, what they must challenge and the acceptance check. For execution use the existing dispatch workflow. Give reviewers the same evidence without your favored answer. Keep review read-only and ownership disjoint. Compare findings against the artifact, not by vote. A confirmed minority finding matters.

## 4. Check the result against the request
Example: a design lead normally uses Cedar but yesterday ran on Ash. For a second opinion distinct from Ash, propose the lead **if** Cedar is available. Check the actual run before claiming independence. If it also runs on Ash, label the requirement unmet; offer another verified route or ask whether a same-model review suffices. Never count a second role as proof. Stop when the decision has enough evidence. Use `setup-team` to revise a durable preference, not to record every assignment.
