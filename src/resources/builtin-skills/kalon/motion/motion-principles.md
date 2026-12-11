---
name: motion-principles
description: "Use when adding or reviewing any animation or transition: choosing what moves, durations, easing, the animation library, and reduced-motion behaviour"
actors: [kalon, techne]
---

# Motion Principles

Iron law: every animation explains a change of state (where something came from, went, or what happened). If removing it loses no information, remove it.

## 1. Use the project's motion stack
Before choosing anything, read the project: `package.json` dependencies, existing animation code, design tokens, the component library's motion API. Use what is there: CSS transitions/keyframes, Web Animations API, Motion (`motion`, import from `motion/react`), GSAP, Lottie, the View Transitions API, or a TUI frame loop. Add a library only when the existing stack cannot express the need (layout and exit animation in React → Motion; long sequenced timelines, SVG morphing, scroll storytelling → GSAP; designer-authored illustrations → Lottie/dotLottie), and say why in the report.

## 2. Decide what moves
- Feedback to an action (press, toggle, submit): immediate, small.
- Entering and leaving elements: show origin and destination.
- Layout changes (reorder, expand, filter): animate position so the eye can follow.
- One orchestrated moment per page (load or key reveal) at most; scattered fade-ups on every section read as template.

## 3. Duration by distance and size
Small controls 100-150 ms; expanding panels and toasts 200-300 ms; large or full-screen transitions 300-500 ms; never block input for longer. Reference scales: Material 3 short 50-200, medium 250-400, long 450-600 ms; IBM Carbon 70 / 110 / 150 / 240 / 400 / 700 ms. Exits are faster than entrances (about 70-80 % of the entrance).

## 4. Easing by direction
- Entering: decelerate (fast start, soft landing), e.g. `cubic-bezier(0, 0, 0, 1)` or Material emphasized decelerate `(0.05, 0.7, 0.1, 1)`.
- Exiting: accelerate, e.g. `(0.3, 0, 1, 1)`.
- Moving on screen: standard `(0.2, 0, 0, 1)`.
- Springs for direct manipulation and interruptible motion (drag, gestures); keep bounce low in productive UI.
- Linear only for progress, colour and opacity loops.
Put durations and curves in tokens (`--motion-duration-short`, `--motion-ease-enter`) and reuse them.

## 5. Performance
Animate `transform` and `opacity`; avoid animating `width`, `height`, `top`, `left`, `box-shadow`, `filter` on large areas. Use FLIP or the library's layout animation for size changes. Check in the browser's performance panel for dropped frames on a throttled CPU.

## 6. Reduced motion and control
Honour `prefers-reduced-motion: reduce`: drop translation, scale, parallax and auto-playing loops; keep opacity and colour changes. Libraries: Motion `<MotionConfig reducedMotion="user">` or `useReducedMotion()`; GSAP `gsap.matchMedia()` with `(prefers-reduced-motion: no-preference)`. Anything that moves for more than 5 s needs a pause control. Animations must be interruptible: a new action cancels the old animation instead of queueing.

## Failure modes
- Animation as decoration on every hover and section.
- Durations that make the user wait (anything over 500 ms on a frequent action).
- Adding a motion library for one hover effect.
- Testing only with motion enabled.
