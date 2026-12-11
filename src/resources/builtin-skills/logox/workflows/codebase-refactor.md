---
name: codebase-refactor
description: "Use when a refactor spans several modules or needs more than one companion: plan the steps, split ownership, keep the tree green between steps"
actors: [logox]
---

# Refactor Orchestration

Iron law: the tree stays buildable and green after every merged step, and no step mixes structure changes with behaviour changes.

## 1. Recon and baseline
Map the area (`codebase-recon` for unfamiliar code): modules involved, importers, public surfaces, tests that cover them. Run the full suite and record the baseline, including pre-existing failures. Write the target structure in a few lines (what moves where and why), and confirm it with the user if it changes public surfaces.

## 2. Plan small steps
Order the work as independent, mergeable steps, each ending green: extract a module, move callers, delete the old path. Prefer one owner per step. Parallel steps only when their file sets do not overlap (`owns`), and never two steps touching the same importers at once.

## 3. Brief each step
For each dispatch (usually Techne): the step's exact scope (what moves, what stays), the files it owns, "no behaviour change" as an explicit constraint, the instruction to follow `safe-refactoring`, and acceptance:
- type check clean;
- the pinned tests and the full suite match the baseline;
- moved code diffs verbatim against the original except imports;
- signposts and docs that cite moved paths are updated.
Bugs found during the move are reported, not fixed in the same step.

## 4. Merge one step at a time
Check each report against its acceptance and the runtime record; run the suite yourself when steps touched shared files. Merge or accept before the next dependent step starts. Isolated workers (worktrees or branches) are merged with their diffs applied onto the current tree, then verified there.

## 5. Close
Delete dead paths and shims once no caller remains; run the full suite against the baseline; report the old → new map, the visibility changes, the bugs found but not fixed, and the final suite result.

## Failure modes
- One big step that stays red for a long time.
- Two companions moving overlapping code concurrently.
- "Cleanup" behaviour changes slipping into a move.
- Accepting a step on the type check alone.
