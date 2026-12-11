---
name: reproduction-harness
description: Use when given a bug report, flaky failure or user complaint to reproduce, before anyone diagnoses or fixes it; produces a script the fixer can run
actors: [aletheia, techne]
---

# Reproduction Harness

Iron law: the deliverable is one command that fails on the reported symptom every time (or at a stated rate), runs unattended in seconds, and needs nothing but the repository.

## 1. Pin the report
Write the symptom exactly as reported: input, steps, expected, actual, environment (OS, runtime version, config, data). Missing facts that matter are asked for once, in one message, with your best guess stated.

## 2. Reproduce as reported
Follow the steps literally first, in a clean state (fresh checkout or temp directory, default config). Capture the full output. If it does not reproduce, vary one environment factor at a time (version, OS path separators, line endings, locale, time zone, terminal width, network, permissions) and record each attempt.

## 3. Shrink it into a harness
Move from manual steps to the smallest automated seam that still fails: a test case → a CLI call with a fixture file and an output diff → a script that calls one function with recorded input → a replay of a captured request or log. Place it in your scratchpad unless asked to add it to the project's tests.
- Remove inputs, steps and config one at a time, re-running after each; keep only what is needed for the failure.
- Assert the reported symptom precisely (message text, wrong value, timing threshold), so a different failure does not count as a reproduction.
- Make it deterministic: fixed seeds, frozen clock, temp dirs, no shared global state, no reliance on test order.

## 4. Intermittent failures
Loop the harness N times and report the failure rate. Raise it by adding parallel runs, CPU stress, shorter timeouts or injected delays around the suspect step; note which lever changed the rate, since that points at the cause. Report the rate and the loop command.

## 5. Hand over
Report: the command, its output on the current code (the failing assertion), the minimal input, the environment it needs, the attempts that did not reproduce, and the failure rate if intermittent. Add what you observed about the cause only as observations with evidence; diagnosis is the fixer's unless you were asked for it.

## Failure modes
- A harness that fails for a different reason than the report (missing fixture, wrong path). Compare symptom text.
- Over-mocking until the bug disappears.
- Depending on your machine: absolute paths, local config, cached data, a running service you forgot.
- Stopping at "cannot reproduce" without listing what was tried.
