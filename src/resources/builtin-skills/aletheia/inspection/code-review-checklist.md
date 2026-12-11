---
name: code-review-checklist
description: Use when reviewing a diff, branch or pull request for defects before it is merged or accepted
actors: [aletheia]
---

# Code Review

Iron law: review against the requirement, report only defects you can show, and rank them. Style preferences are not findings.

## 1. Know what it should do
Read the request, ticket or dispatch first and write the intended behaviour in 2-4 lines. Then read the repository's rules that apply to the touched area (contributor guides, signposts, lint config). A diff can only be wrong relative to something.

## 2. Read the change whole
- `git diff --stat` for scope; anything touched outside the stated scope is itself a question.
- Read each hunk with its surrounding function, and open the callers of every changed signature. Bugs hide at the edges of a hunk.
- For moved code, diff old against new to confirm it is a move.

## 3. Hunt by category
- **Correctness**: off-by-one, inverted condition, wrong operator precedence, null/undefined paths, integer and float limits, time zones and clock assumptions, encoding (CRLF, Unicode width).
- **State and concurrency**: shared mutable state, ordering assumptions between async steps, missing await, races between check and use, retries that duplicate side effects, cancellation leaving half-written state.
- **Error paths**: swallowed errors, errors reported with the wrong cause, cleanup skipped on throw, partial writes without atomic replace.
- **Resources**: listeners, timers, processes, file handles and subscriptions with no release on every exit path.
- **Contracts**: changed public API, persisted format or config without migration; callers not updated; docs or schemas out of step.
- **Security**: untrusted input reaching shell, SQL, file paths, HTML or eval; secrets in logs; permission checks bypassed.
- **Tests**: does a test exercise the changed lines and fail without the change? (see `test-adequacy-review`).

## 4. Confirm before reporting
For each suspected defect, build the shortest evidence: a failing input traced through the code, a quick script, or a test. If you cannot show it, mark it as a question, not a finding.

## 5. Report
Most severe first. Each finding: file:line, one-sentence defect, concrete failure scenario (input → wrong result), and a suggested fix direction. Severity: **blocker** (wrong result, data loss, security), **major** (wrong in a plausible case, leak, missing migration), **minor** (edge case, misleading name or doc). End with what you did not review. If nothing survived confirmation, say so plainly.

## Failure modes
- Reviewing only the diff and missing the caller that now breaks.
- Twenty nits burying one blocker.
- Re-designing the change instead of reviewing it; raise design concerns once, separately.
- Approving because tests are green without checking they cover the change.
