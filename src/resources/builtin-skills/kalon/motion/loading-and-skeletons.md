---
name: loading-and-skeletons
description: "Use when designing waiting: page and component loading, skeleton screens, spinners and progress bars, optimistic updates, long-running jobs"
actors: [kalon, techne]
---

# Loading and Skeletons

Iron law: match the indicator to the expected wait, and never let the layout jump when content arrives.

## 1. Pick by duration
- **< 300 ms**: show nothing; a flash of spinner feels slower than none. Delay indicators ~200-300 ms before showing them.
- **300 ms - 2 s**: skeleton for content areas (known layout), inline spinner for actions (in the button, keeping its width).
- **2-10 s**: skeleton or spinner plus a short status ("Loading 3 of 12 files").
- **> 10 s or unknown**: determinate progress bar if progress is measurable, otherwise a status with elapsed time, and the option to cancel or continue in the background with a notification.
Once shown, keep an indicator visible for at least ~400 ms to avoid flicker.

## 2. Skeletons
- Mirror the real layout: same boxes, sizes and spacing, so swapping in content causes no shift.
- Neutral blocks in the surface colour, slightly darker or lighter; text lines at varying widths; no fake text.
- Optional shimmer: a subtle gradient sweep, 1.2-2 s per cycle, linear; disabled under reduced motion (static blocks are fine).
- Load progressively: show what you have (header, cached data) and skeleton only the missing part.

## 3. Optimistic updates
For actions likely to succeed (like, rename, reorder): update the UI immediately, send the request, and on failure roll back with a clear message and a retry. Do not use it for irreversible or costly actions (payments, deletes without undo).

## 4. Errors and timeouts
Every loading state has an exit: success, error with retry, or timeout with explanation. Keep partially loaded content visible when one part fails.

## 5. Accessibility
`aria-busy="true"` on the region while loading; announce completion or failure politely (`aria-live="polite"`); spinners have an accessible name ("Loading results"); do not move focus when content arrives unless the user asked for it.

## Verify
Throttle the network (Slow 3G / custom latency) and CPU in devtools; check each duration band, layout shift (Lighthouse CLS or visual comparison), reduced motion, and the error path.

## Failure modes
- Full-page spinners for small updates.
- Skeletons that do not resemble the final layout (a shift anyway).
- Infinite spinners with no timeout or error.
- Progress bars that jump to 90 % and wait.
