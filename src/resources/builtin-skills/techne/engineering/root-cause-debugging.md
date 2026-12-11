---
name: root-cause-debugging
description: Use when a bug, failing test, crash, wrong output or regression must be fixed; before proposing any fix, and again when a fix did not hold
actors: [techne, aletheia]
---

# Root-Cause Debugging

Iron law: no fix before a command that goes red on this exact symptom. Reading code to build a theory before that command exists is the failure this skill prevents.

## 1. Build the loop (most of the work)
Find one agent-runnable command that drives the real failing path and asserts the reported symptom. Try these seams in order: failing test → CLI run with a fixture and a diff against expected output → script against the running service → replay of a captured payload or log → minimal harness that calls the one function with mocked neighbours → bisection between a good and a bad state (`git bisect run <loop>`). Scripts go in your scratchpad, not the project.
- Tighten it: seconds not minutes; assert the specific symptom, not "no crash"; pin time, seeds, network and temp dirs.
- Flaky bug: raise the reproduction rate (loop 100×, parallel runs, stress, narrowed timing windows) until it fails often enough to test against.
- No loop possible: stop and report what you tried and what you need (environment access, a captured artifact, permission to instrument). Do not continue on a guess.
Done when: you have run the command, it fails, and the failure is the reported one, not a neighbouring one.

## 2. Minimise
Cut inputs, callers, config and steps one at a time, re-running after each cut. Stop when every remaining element is load-bearing. Read the full error and stack trace; check what changed recently (`git log -p` on the failing path, dependency and config diffs) and a similar path that works, and list every difference.

## 3. Hypothesise
Write 2–4 ranked hypotheses, each with a prediction: "If X is the cause, changing Y makes it pass / Z makes it worse." A hypothesis without a prediction is discarded. When several modules meet, log what enters and leaves each boundary once to find where good data turns bad, then trace that value back to its origin.

## 4. Probe
Test one hypothesis per run, changing one variable. Tag temporary logs with a unique prefix (`[dbg-<4 chars>]`) so cleanup is one grep. Performance: measure a baseline first, then bisect or profile; never fix speed without numbers.

## 5. Fix at the source
1. Turn the minimised repro into a regression test at a seam that exercises the real call pattern; watch it fail for the expected reason.
2. Fix where the bad value or state originates, not where it surfaces. No unrelated changes in the same edit.
3. Watch the test pass, re-run the original un-minimised loop, then the suite around the change.
If no honest seam exists for a test, say so in the report: that is a finding.

## 6. Close
- Remove every tagged log and throwaway harness.
- Report: the loop command and its before/after output, the confirmed cause in one sentence, the fix location, the tests run with results. Name what you did not verify.

## Stop rules
- Two fixes failed: return to step 1; the loop or the hypothesis is wrong.
- Three fixes failed, or each fix surfaces a new failure elsewhere: stop fixing. The design is the problem; report the coupling you found and ask before restructuring.
- Investigation ends at an external or timing cause: state the evidence, add the handling (timeout, retry, clear error) and a probe for next time. Most "no root cause" endings are unfinished investigations; check that yours is not.

## Failure modes
- Fixing a neighbouring failure that the loop happened to hit. Compare the symptom text before trusting a green run.
- A test that passes before the fix: it does not reach the bug. Move the seam.
- Stacking a second fix on an unverified first one. Revert and test one change at a time.
- Wrapping the symptom (null check, try/catch, retry) without knowing why the value is wrong.
- Leaving debug output or harness files in the project.

Adapted from obra/superpowers `systematic-debugging` and mattpocock/skills `diagnosing-bugs` (both MIT).
