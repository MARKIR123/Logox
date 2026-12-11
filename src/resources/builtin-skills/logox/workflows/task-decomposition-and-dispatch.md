---
name: task-decomposition-and-dispatch
description: "Use when a request may be too large, parallel or specialised for you to do alone, before the first Actor dispatch: decide whether to delegate, how to split, and how to brief"
actors: [logox]
---

# Task Decomposition and Dispatch

Iron law: never delegate understanding. You know what done looks like before anyone starts, and every brief carries it.

## 1. Do it yourself or dispatch?
Do it yourself when one capable engineer would finish it in one sitting and nothing runs in parallel. Dispatch when parts are independent and can run at once, when a part needs a specialty (visual design → Kalon, implementation → Techne, verification or research → Aletheia), or when the work is too large for one context. Fan-out exploration (search, read, summarise many files) goes to Automa, not companions.

## 2. Understand first
Read enough to name: the files and modules involved, the interfaces between parts, the commands that build and test, and the acceptance evidence for the whole. If you cannot write the acceptance for the whole request, you are not ready to split it.

## 3. Split by artifact, not by activity
- Each task owns a set of files (`owns`) no concurrent task writes. Shared files get one writer; others hand it data or patches.
- Cut along interfaces that already exist (module, endpoint, component). A task whose output is "analysis for another task" usually belongs inside that task.
- Order with `after` only where one task consumes another's output; everything else runs in parallel.
- Prefer 2-4 substantial tasks over many small ones; each dispatch costs a cold start.

## 4. Brief like a colleague
Each brief is self-contained: the actor has not seen this conversation.
- **Goal**: the outcome in one or two sentences and why it matters.
- **Context**: the files, functions and decisions already made, with paths; constraints from the user verbatim.
- **Boundaries**: what it owns, what it must not touch, who else works nearby (the runtime lists teammates).
- **Acceptance**: 1-5 checkable items, each a command with an expected result or an observable behaviour. Put them in `acceptance`, not only in prose.
- Leave the how to the specialist unless a decision is already made; then state the decision and its reason.

## 5. While they work
Do not poll. Reports, failures, asks and stall notices wake you; failure and stall notices list the valid recovery calls. Use `ListActors` when you need the current state, `SendMessage` to steer one actor, and answer asks promptly: a waiting actor is a blocked task.

## 6. Accept on evidence
Check each report against its acceptance items and the runtime record (changed files, commands with exit codes). Re-run only what the record does not settle or what crosses task boundaries: the assembled build, the end-to-end path, the full suite. Send rework to the original owner with the failing evidence; dispatch independent review (Aletheia) when the risk justifies it, not by routine.

## Failure modes
- Splitting before understanding, then discovering the parts do not fit.
- Two tasks editing the same file "carefully".
- Acceptance written as "works correctly" or "looks good".
- Redirecting a running task twice: the second redirect means the recon was missing; stop and recon.
- Accepting a component as done when the user asked for the assembled product.
