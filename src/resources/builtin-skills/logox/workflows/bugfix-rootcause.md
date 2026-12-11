---
name: bugfix-rootcause
description: "Use when a reported bug or failing behaviour needs a team fix: who reproduces, who fixes, and what evidence closes it"
actors: [logox]
---

# Bugfix Orchestration

Iron law: no fix is dispatched before a reproduction command exists, and the bug is closed only when that same command passes.

## 1. Triage (you)
- Restate the symptom precisely: input, expected, actual, environment.
- Small and local (one file, obvious seam, you can reproduce in a minute): handle it yourself with `root-cause-debugging`. The rest of this workflow is for bugs that are unclear, intermittent, cross-module or need parallel work.

## 2. Reproduce (Aletheia)
Dispatch Aletheia with the symptom and its context and ask for the `reproduction-harness` deliverable: one command that fails on the reported symptom, the minimal input, the failure rate if intermittent, and the attempts that did not reproduce. Acceptance: the command and its failing output on current code. If it cannot be reproduced, ask the user for the missing facts the report names before going further.

## 3. Diagnose and fix (Techne)
Dispatch Techne with the harness command verbatim, the files it touches, and the constraint to follow `root-cause-debugging` from step 3 (hypotheses) onward. Acceptance:
- the harness command passes;
- a regression test at an honest seam fails with the fix reverted and passes with it;
- the suite around the change has no new failures against the baseline;
- the report names the confirmed cause in one sentence.
Diagnosis and fix stay with one owner; splitting them loses the evidence trail.

## 4. Verify (you, or Aletheia when risky)
Run the harness yourself. For a high-risk fix (data, security, concurrency, wide blast radius) dispatch Aletheia with `verification-and-evidence` and `test-adequacy-review` on the regression test. Otherwise accept on the runtime record plus your own harness run.

## 5. When it does not converge
- Two fix attempts failed: the hypothesis or the harness is wrong. Ask Techne for the ranked hypotheses and what each probe showed before allowing another attempt.
- Three failed attempts, or every fix breaks something else: stop fixing. Treat it as a design problem; bring the coupling to the user with options.
- External or timing cause confirmed: accept handling (timeout, retry, clear error) plus instrumentation, and say so to the user.

## 6. Close
Tell the user: the cause, the fix location, the harness and regression test, what was verified, and what remains unverified.

## Failure modes
- Dispatching "fix bug X" with no repro; the fixer reproduces something else.
- Accepting "should be fixed now".
- Letting the reproducer also fix: independence of the repro is what makes the close trustworthy.
- Closing on the minimised repro without re-running the original scenario.
