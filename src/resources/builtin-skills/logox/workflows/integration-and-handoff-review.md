---
name: integration-and-handoff-review
description: "Use when several companions have delivered parts of one request and you must decide whether the whole is done: before reporting to the user or dispatching more work"
actors: [logox]
---

# Integration and Handoff Review

Iron law: the user asked for the whole. Parts that each pass their own checks are not done until the assembled result passes the original request's acceptance.

## 1. Collect what each part claims
For each report: the claims, the acceptance items you set, the runtime record (changed files, outside-owns writes, commands with exit codes). Mark each acceptance item as evidenced, claimed only, or missing.

## 2. Check the seams
- Files: did two tasks touch the same file or a shared config? Do the edits agree? Look at the combined diff, not each part's.
- Interfaces: names, shapes and units used on both sides of every boundary (API fields, events, CSS tokens, component props) match.
- Assumptions: each part's stated assumptions are compatible (one assumed an empty container, another filled it).
- Leftovers: scratch files, debug logs, temporary flags, TODOs introduced by the parts.

## 3. Run the whole
Build from clean, run the full suite, and exercise the end-to-end path the user cares about (CLI run, page in a browser, API call). This is the check no single part could run. Compare the suite with the baseline from before the work.

## 4. Decide
- All acceptance evidenced and the whole passes: report to the user with the evidence.
- A seam fails: send it to the owner of the side that is wrong with the failing evidence; if ownership is unclear, decide it, then dispatch.
- Risky or wide change (data, security, concurrency, many files): dispatch Aletheia for an independent check with `verification-and-evidence`; otherwise do not add review by routine.
- Claims without evidence: ask the owner for the evidence or run the check yourself; do not report them as done.

## 5. Report to the user
What was delivered, how the whole was verified (commands and results), what was not verified, and open risks. One voice: the user should not have to read every companion's report.

## Failure modes
- Forwarding companions' reports as the answer.
- Accepting each part on its own tests and never running the assembled product.
- Missing a conflict because each part's diff looked fine alone.
- Dispatching a fix to the wrong side of a seam.
