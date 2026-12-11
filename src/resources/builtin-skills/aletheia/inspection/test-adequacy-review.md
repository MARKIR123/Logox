---
name: test-adequacy-review
description: Use when judging whether a set of tests would actually catch a regression in the code they claim to cover, for new tests in a change or an existing suite
actors: [aletheia, techne]
---

# Test Adequacy Review

Iron law: a test is adequate only if breaking the behaviour it names makes it fail. Coverage percentages do not show that; mutations do.

## 1. Map behaviours to tests
List the behaviours the code promises (from the request, docs, public API). For each, find the test that should catch its breakage. Behaviours with no test are the first finding.

## 2. Mutate and watch
For each important behaviour, make one deliberate break in a scratch copy or a reverted-after edit, and run its tests:
- flip a condition (`<` → `<=`, `&&` → `||`), return early, drop a call, swap two arguments, return a constant, skip an await, remove an error branch.
A mutation that leaves every test green is a gap. Record mutation → expected failing test → actual result. Always restore the code and confirm with a diff that the tree is clean.

## 3. Read the assertions
- Asserts something observable and specific (exact value, error type and message, written content), not "is defined", "did not throw" or "called once" alone.
- Snapshot tests: read the snapshot; a large unread snapshot passes anything that matches yesterday.
- Mocks: does the mock return what production returns, including errors and slow paths? A mock that mirrors the implementation's own assumptions cannot fail.
- Time, randomness, network, file system: pinned or controlled, else flaky; flaky tests are inadequate tests.

## 4. Check that tests run at all
- The test is collected (appears in the runner output; count changes when it is removed).
- Not skipped, `only`-filtered or guarded by an environment variable that CI lacks.
- Async tests await their assertions; a forgotten await passes vacuously.

## 5. Report
A table: behaviour → test → mutation tried → caught (yes/no). Then the gaps, each with the smallest test that would close it (seam, input, assertion). State which mutations you did not try. Do not write the missing tests unless asked; give them to the owner.

## Failure modes
- Equating line coverage with protection.
- Mutating in the real tree and forgetting to restore; always diff afterwards.
- Judging a test by its name rather than its assertions.
- Demanding tests for trivial glue while the risky branch stays untested; prioritise by consequence of failure.
