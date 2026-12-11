---
name: safe-refactoring
description: "Use when restructuring code without changing behaviour: splitting a file, moving or renaming symbols, extracting modules, removing duplication, changing internal interfaces"
actors: [techne]
---

# Safe Refactoring

Iron law: a refactor changes structure, never behaviour. Every step ends compiling and green; a step that needs a behaviour change stops and becomes a separate task.

## 1. Pin the behaviour
- Find the tests that cover the code to move (grep the test tree for its exported names; run them). Record the pass count.
- Coverage thin: add characterization tests first that record current outputs, including odd ones. Do not fix bugs you find; list them.
- Record the baseline of the wider suite now, so pre-existing failures are not blamed on you later.

## 2. Map the blast radius
- List every importer and call site (`grep -rn` for the symbol and its re-exports, including tests, docs, config and string references such as dynamic imports or registry keys).
- Note public surfaces: exported API, CLI flags, file formats, persisted keys. Those keep their names or get a deliberate migration (out of scope unless asked).
- Check docs or signposts that cite file paths or symbols; they move with the code.

## 3. Move in small, mechanical steps
- One kind of change per step: move, then rename, then simplify. Never move and edit logic in the same step.
- Move code verbatim first; adjust only imports. Diff the moved block against the original to prove it is unchanged.
- Update importers directly. Avoid compatibility re-export shims unless external users depend on the old path; a shim left behind becomes a second source of truth.
- After each step: type check, run the pinned tests. Red means revert the step, not patch forward.

## 4. Watch for hidden behaviour
- Module load order and side effects at import time (registrations, singletons, polyfills).
- Identity: a moved singleton or cache instantiated twice; `instanceof` across duplicated modules.
- Closures that captured `this` or module state now captured differently.
- Visibility: a private helper made public to cross a module boundary; keep its contract narrow and document it.
- Circular imports introduced by the split; check the import graph is still a DAG.

## 5. Close
- Delete dead code the move exposed only if no caller remains (grep again).
- Run the full suite and compare with the baseline: same failures, no new ones.
- Report: what moved where (old → new), any symbol whose visibility changed, the baseline and final pass counts, and bugs found but not fixed.

## Failure modes
- "While I'm here" fixes mixed into the move: reviewers cannot tell structure from behaviour. Separate commits.
- Trusting the type checker alone: string-keyed lookups, reflection and tests that import by path are invisible to it.
- Big-bang rewrites that stay red for many steps; nothing localises the break.
- Leaving both old and new copies after a partial move.

Draws on Martin Fowler's *Refactoring* (small behaviour-preserving steps).
