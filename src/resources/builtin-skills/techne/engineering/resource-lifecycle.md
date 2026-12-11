---
name: resource-lifecycle
description: "Use when code acquires something that must be released or cancelled: child processes, timers, intervals, event listeners, subscriptions, sockets, file handles, locks, temp files, background tasks"
actors: [techne, aletheia]
---

# Resource Lifecycle

Iron law: every acquisition names its owner and its release, and the release runs on every exit path: success, error, cancel and shutdown.

## 1. Inventory
For the code you touch, list each resource it creates: what it is, who owns it (object, function scope, session), and where it is released. Anything without a release site is a leak until proven otherwise.

## 2. Tie release to scope
- Function scope: `try { … } finally { release() }`, `using`/`await using` with disposables, context managers, `defer`.
- Object scope: one `dispose()`/`close()` that releases everything the object acquired, idempotent (safe to call twice), and called by the object's owner.
- Long-lived services: register cleanup with the lifecycle that created them (session end, component unmount, process shutdown). React: return a cleanup from `useEffect`.
- Prefer APIs that bind the resource to a signal: `AbortSignal` for fetch, timers and listeners (`addEventListener(..., {signal})`), `once` listeners.

## 3. Cancellation
- Every long operation accepts a cancel signal and checks it between steps and before side effects.
- Cancelling stops children: kill child processes (and their process group where children spawn children), abort in-flight requests, clear timers.
- After cancel, no callback writes state: guard late results with the signal or a generation counter.
- Timeouts are cancellation with a reason; report which one fired.

## 4. Errors
- Partial acquisition: if step 3 of 4 fails, release steps 1-2.
- Release errors must not mask the original error; log or aggregate them.
- Writes that must not be half-done: write to a temp file and rename atomically; use transactions.

## 5. Prove it in tests
- Assert cleanup, not just results: no listeners left, timers cleared (fake timers report pending ones), child process exited, temp dir empty, handle count back to baseline.
- Test the error and cancel paths, not only success.
- Run the suspect test in a loop and watch for growth (memory, open handles, `process._getActiveHandles()`-style checks, `lsof`/Task Manager counts).

## Failure modes
- `setInterval` or listeners registered in a constructor with no matching removal.
- Killing a shell but not the process it started.
- A finally block that awaits something that can hang.
- Late async results writing into state that belongs to a newer request.
- Tests that pass while the process stays alive afterwards (the runner hangs at exit: a handle leaked).
