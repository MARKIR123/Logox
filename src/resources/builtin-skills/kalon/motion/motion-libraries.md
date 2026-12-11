---
name: motion-libraries
description: "Use when choosing or wiring an animation technology: CSS transitions and keyframes, Web Animations API, Motion (Framer Motion), GSAP, Lottie/dotLottie, View Transitions, CSS scroll-driven animations"
actors: [kalon, techne]
---

# Motion Libraries

First read the project (`package.json`, existing animation code). Use what it already has; add a library only for a need the stack cannot meet, and state the need. Facts below were checked against official docs in 2026-12; confirm versions in the lockfile.

## Choosing
| Need | Use |
|---|---|
| Hover, focus, state changes, simple enter/exit | CSS transitions/keyframes (0 KB) |
| JS control of one-off animations (pause, reverse, finished promise) without a library | Web Animations API `el.animate()` |
| React: exit animations, layout/shared-element, gestures, springs | Motion (`motion`, import from `motion/react`) |
| Long sequenced timelines, SVG morph/draw, text splitting, scroll-pinned storytelling, any framework | GSAP (+ plugins) |
| Designer-made illustrative animation (After Effects export) | Lottie / dotLottie |
| View or route changes, shared-element morph with little JS | View Transitions API |
| Scroll-linked progress, reveal, parallax without scroll listeners | CSS scroll-driven animations (`animation-timeline`) |

## Facts that matter
- **Motion**: package `motion` (formerly `framer-motion`); `import { motion, AnimatePresence } from "motion/react"`. Size: full `motion` component ~33 KB gzip; `m` + `LazyMotion` ~5 KB initial (+ ~24 KB `domAnimation` features); `useAnimate` mini ~3 KB. Reduced motion: `<MotionConfig reducedMotion="user">` disables transform/layout animation site-wide while opacity and colour still animate; `useReducedMotion()` for custom cases.
- **GSAP**: free for all users including all plugins (ScrollTrigger, SplitText, MorphSVG…) under GSAP's Standard "No Charge" licence since 2025; not an OSI licence; prohibited only for building tools that compete with Webflow's visual animation builder. `npm install gsap`; `gsap.registerPlugin(ScrollTrigger)`. Reduced motion via `gsap.matchMedia()` with `(prefers-reduced-motion: no-preference)`.
- **Lottie**: `lottie-web` (MIT) renders JSON with svg/canvas/html renderers; dotLottie (`.lottie`, zipped, smaller, several animations per file) with the LottieFiles web player. Lazy-load, provide a static poster, pause or show the first frame under reduced motion, give loops > 5 s a pause control.
- **View Transitions**: same-document `document.startViewTransition(update)`; cross-document `@view-transition { navigation: auto; }`; Baseline (newly available) since 2025-10 (Chrome/Edge 111+, Safari 18+, Firefox 144+). Feature-detect: `if (!document.startViewTransition) update();`.
- **Scroll-driven animations**: `animation-timeline: scroll()` / `view()`; Baseline 2026 (newly available); declare `animation-timeline` after the `animation` shorthand; guard with `@supports (animation-timeline: scroll())` and keep a static final state as fallback.

## Minimal patterns
```css
.card { transition: transform 200ms cubic-bezier(0.2, 0, 0, 1), opacity 150ms linear; }
@media (prefers-reduced-motion: reduce) { .card { transition: opacity 150ms linear; } }
```
```jsx
import { motion, AnimatePresence } from "motion/react";
<AnimatePresence>{open && <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} />}</AnimatePresence>
```
```js
gsap.matchMedia().add("(prefers-reduced-motion: no-preference)", () => {
  gsap.from(".hero h1", { y: 24, opacity: 0, duration: 0.6, ease: "power3.out" });
});
```

## Failure modes
- Two animation libraries doing the same job in one app.
- A library added for a hover effect.
- Animating layout properties (`width`, `top`) instead of `transform`.
- No reduced-motion path because the library "handles it" (most do not by default).
