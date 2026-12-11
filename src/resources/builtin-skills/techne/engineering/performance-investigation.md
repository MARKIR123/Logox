---
name: performance-investigation
description: "Use when something is slow, janky, memory-hungry or times out, or when asked to optimise; before changing code for speed"
actors: [techne, aletheia]
---

# Performance Investigation

Iron law: no optimisation without a baseline measurement and a profile that points at the cost. Change one thing, measure again, keep it only if the numbers moved.

## 1. Define the symptom as a number
Which operation, on what input, in what environment, how slow, and what target: "opening a 50 MB log takes 8 s, target < 1 s", "frame time spikes to 80 ms while scrolling", "RSS grows 20 MB per request". Without a target there is no done.

## 2. Build a benchmark loop
A script that runs the operation on a realistic, fixed input and prints the metric: wall time with warm-up and several runs (report median and spread), memory (peak RSS, heap after GC), frame timing, or request latency percentiles (p50/p95/p99). Pin inputs and machine load; note the hardware. Noise above ~5 % makes small wins invisible; increase runs or input size.

## 3. Profile before guessing
- CPU: a sampling profiler (`node --cpu-prof`, browser Performance panel, `py-spy`, `perf`) on the benchmark; read the flame graph for wide frames, not tall ones.
- Memory: heap snapshots before and after N iterations; compare retained objects; look for growing maps, caches without bounds, listeners, closures holding large data.
- I/O and network: count calls and bytes; look for N+1 queries, sequential awaits that could run in parallel, repeated reads of the same file.
- Rendering: long tasks, layout thrashing (read-write-read of layout), re-renders of unchanged components, oversized DOM or rows.

## 4. Fix the biggest cost
Typical wins in order of payoff: do less work (avoid, cache with a bound and invalidation, paginate, virtualise), do it less often (debounce, batch, memoise on stable keys), do it in a better complexity class (index, map lookup instead of scan), do it off the critical path (lazy, background, streaming), then micro-optimise. Keep behaviour identical; tests must still pass.

## 5. Measure again
Same benchmark, same conditions. Report before/after with spread. If the win is under the noise, revert. Check the fix did not move the cost elsewhere (memory for speed, startup for runtime).

## Report
Symptom and target, benchmark command, profile finding (the frame or allocation that dominated), the change, before/after numbers, and remaining hotspots.

## Failure modes
- Optimising code that the profile shows is 2 % of the time.
- Measuring once, cold, on a busy machine.
- Caches with no size limit or invalidation (a memory leak by design).
- Benchmarks on toy input that skip the slow path.
