---
name: verification-and-evidence
description: Use when checking whether work (a teammate's report, a fix, a feature, your own result) really does what it claims, before it is accepted or reported as done
actors: [aletheia, logox]
---

# Verification and Evidence

Iron law: a claim is accepted only with evidence you produced or re-read in this check. A report saying "tests pass" is a claim, not evidence.

## 1. Split the claim
Rewrite the work's claims and the original request into a numbered list of checkable assertions: "X returns Y for input Z", "page shows the empty state when the list is empty", "no other test changed status". Include the request's implicit requirements (works from a clean start, does not break callers). An assertion you cannot phrase as checkable is reported as unclear, not passed.

## 2. Pick the cheapest decisive check per assertion
| Claim | Evidence that settles it | Not enough |
|---|---|---|
| Tests pass | the command, exit code, pass/fail counts, run now | an earlier run, a teammate's summary |
| Bug fixed | the original repro now passes, and a test fails with the fix reverted | code changed in the right place |
| Feature works | driving it as a user would (CLI run, browser session, API call) and observing the result | unit tests of parts |
| Visual change | screenshot at normal size of each state, looked at | DOM assertions only |
| Nothing else broke | suite result compared with the baseline before the change | "only touched one file" |
| Files changed as stated | `git diff --stat` / the runtime record against the claim | the report's list |
Reuse a teammate's evidence only if the files it covers have not changed since; check timestamps or the diff.

## 3. Run and read
Run each check fresh. Read the whole output: exit code, counts, warnings, skipped tests. Truncated output is fetched in full before you conclude. A check that could not run (missing credentials, no browser, no network) is recorded as not run with the reason.

## 4. Grade every assertion
- **Verified**: observed directly in this check.
- **Inferred**: follows from verified facts by reasoning; say from which.
- **Not verified**: no check ran; say why and what would check it.
- **Failed**: observed contradiction; include the minimal evidence (command, expected, actual).

## 5. Report
A table of assertions with grade and evidence (command plus the deciding line of output, or screenshot path). Then the failed and not-verified items first, each with the smallest next step. Do not soften a failure into a suggestion; do not inflate inferred into verified.

## Failure modes
- Checking that the code looks right instead of running it.
- Verifying the component when the request was the assembled product.
- Accepting a green suite in which the relevant test was skipped or not collected; check the test actually ran (name in output, count changed).
- Re-running a flaky test until it passes and reporting the pass. Report the flake rate.
- Letting your own fix sneak in: verification reports, it does not repair unless asked.

Adapted from obra/superpowers `verification-before-completion` (MIT).
