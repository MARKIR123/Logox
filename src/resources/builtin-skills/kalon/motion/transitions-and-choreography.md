---
name: transitions-and-choreography
description: "Use when animating changes between views or many elements at once: page and route transitions, shared-element morphs, list reorder, staggered entrances, modal and drawer motion"
actors: [kalon, techne]
---

# Transitions and Choreography

Iron law: in a multi-element transition one thing leads; everything else supports it or stays still. The user's eye should follow a single path.

## 1. Choose the transition type
- **Hierarchical** (drill into a detail): the tapped element expands into the new view (shared element / container transform); back reverses it.
- **Lateral** (tabs, steps, carousel): horizontal slide in the direction of travel; short distance.
- **Unrelated views**: fade-through (out, then in) or a quick cross-fade; no spatial claim.
- **Overlays**: modals scale/fade in from the centre or the trigger; drawers and sheets slide from their edge; dismissal reverses.
- **Lists**: items animate position on reorder, filter and insert (FLIP / layout animation); removed items collapse their space.

## 2. Implement with the project's stack
Check what exists first (see `motion-principles`). Options:
- View Transitions API: `document.startViewTransition(update)` for same-document changes and `@view-transition { navigation: auto; }` for cross-document; name shared elements with `view-transition-name`; feature-detect and fall back to an instant update.
- React with Motion: `AnimatePresence` for exit, `layout`/`layoutId` for shared elements and reorder.
- Framework router transitions (Vue `<Transition>`, Svelte `transition:`/`animate:flip`).
- GSAP timelines for long, sequenced choreography.

## 3. Timing
- Entire transition 200-400 ms for views; overlays 150-250 ms.
- Stagger lists by 20-40 ms per item and cap the total (stagger only the first ~6-8 visible items).
- Outgoing content leaves faster than incoming arrives; overlap them slightly rather than running sequentially.
- Same easing family throughout one transition.

## 4. Continuity and state
Preserve scroll position and focus across transitions; move focus to the new view's heading or the dialog; restore focus on close. Do not animate content the user is reading. Interrupting a transition (fast back/forward) must land in a consistent state.

## 5. Reduced motion
Replace spatial movement with a cross-fade or instant change under `prefers-reduced-motion: reduce`; keep the state change itself obvious.

## Verify
Record or step through the transition at normal and slowed speed (browser animation inspector), interrupt it mid-way, and check reduced motion and focus behaviour.

## Failure modes
- Everything moving at once with different easings.
- Page transitions that delay content by 600 ms+.
- Shared elements that jump because their aspect ratio changes without handling.
- Exit animations that block the next navigation.
