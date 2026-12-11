---
name: tdd-workflow
description: Use when adding behaviour or fixing a bug in code that has (or can have) automated tests, before writing the implementation
actors: [techne]
---

# Test-Driven Workflow

Iron law: a test you have not seen fail for the expected reason proves nothing. Write it, run it, read the failure, then write code.

## When it applies
- New behaviour, bug fixes, changed contracts: yes.
- Pure renames, moves, formatting, config values, generated code: no test-first; rely on the type check and existing suite (see `safe-refactoring`).
- Exploratory spikes: allowed in the scratchpad; the spike is thrown away and the real code is written test-first.

## Cycle
1. **Pick the seam.** Test at the outermost level that still runs in seconds and observes the behaviour a caller sees: public function, command, HTTP handler, rendered output. Testing a private helper pins the implementation, not the behaviour.
2. **Red.** Write one test for one behaviour, named as a sentence ("expired token returns 401"). Run only that test. The failure must be an assertion about the missing behaviour, not an import error, typo or missing fixture; fix those and re-run until the failure is the right one.
3. **Green.** Write the least code that passes. Hard-coding is acceptable for one test; the next test forces the generalisation. No options, hooks or abstractions the tests do not demand.
4. **Refactor.** With the test green, remove duplication and clarify names in code and test. Re-run after each step. Behaviour changes are not refactoring: they start a new red.
5. **Widen.** Run the test file, then the narrowest suite that covers callers. Commit or checkpoint at green.

## Choosing what to test next
Order: the simplest happy path → each boundary (empty, one, many, maximum, invalid) → each error path a caller handles → interaction with persistent state or time. Stop when a new test would not change the code.

## Assertions that catch bugs
- Assert on outputs and observable effects (returned value, written file, emitted event), not on calls to collaborators, unless the call is the contract.
- One behaviour per test; several asserts are fine if they describe that one behaviour.
- Use real collaborators when they are fast and deterministic; fake only network, clock, randomness and slow I/O. A mock that returns what the code expects can hide the bug.
- Prove a regression test: revert or break the fix, see it fail, restore.

## Evidence for the report
Name the tests added, show the red run's failing assertion and the green run's pass count, and list behaviours left untested and why.

## Failure modes
- The test passed on first run: it tests nothing new or the wrong path. Break the code deliberately to see it fail.
- Writing several tests before any code: the batch hides which one drives which change. One red at a time.
- Snapshot tests accepted without reading the snapshot.
- Testing through so many layers that a failure does not say what broke; add a narrower test at the failing layer.
- Weakening an assertion to make it pass. Fix the code or state why the expectation was wrong.

Adapted from obra/superpowers `test-driven-development` (MIT).
