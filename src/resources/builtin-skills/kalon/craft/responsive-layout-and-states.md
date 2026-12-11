---
name: responsive-layout-and-states
description: "Use when building or fixing a frontend screen or component that must work across screen sizes and in non-ideal states: empty, loading, error, long content, many items, slow network, keyboard use"
actors: [kalon, techne]
---

# Responsive Layout and States

Iron law: a screen is done when every size in the project's range and every state in its matrix has been seen in the browser, not when the ideal desktop mock matches.

## 1. Layout strategy
- Content-first: decide what must be visible on the smallest screen, then add.
- Intrinsic layouts before breakpoints: flex-wrap, `grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr))`, `clamp()` for type and spacing, `min()`/`max()` for widths.
- Container queries (`@container`) for components that live in containers of different widths; viewport media queries for page structure.
- Use the project's breakpoints; add one only for a real layout change.
- Touch targets ≥ 24 px (44 px preferred); no hover-only functionality.

## 2. The state matrix
For each data-driven view, design and build:
- **Loading**: skeleton matching the final layout, or inline spinner for short actions; no layout jump when data arrives.
- **Empty**: explains why and offers the next action (create, import, clear filters); distinguishes "nothing yet" from "no results for this filter".
- **Error**: says what failed in plain words and how to recover (retry, check connection, contact); keeps user input.
- **Partial**: some items failed or still loading.
- **Overflow**: very long names and words (`overflow-wrap: anywhere`, truncation with full text available via title or expansion), many items (pagination or virtualisation), huge numbers.
- **Offline / slow**: optimistic updates with rollback, or clear pending states.
- **Permissions**: disabled or hidden with explanation.

## 3. Keyboard and focus
Logical Tab order matching visual order; visible focus; Escape closes overlays and returns focus to the trigger; modals trap focus; skip links on long pages.

## 4. Images and media
Responsive images (`srcset`/`sizes`, modern formats), fixed aspect ratios (`aspect-ratio`) to avoid layout shift, alt text, lazy loading below the fold.

## 5. Verify
Resize through the range (not only at breakpoints, look for awkward widths in between); test each state by forcing it (mock data, throttled network, error responses); screenshot the matrix; check layout shift on load.

## Failure modes
- Designing only the populated, fast, desktop state.
- Breakpoints chosen by device names instead of where the layout breaks.
- Spinners that replace the whole page for a small update.
- Empty states that are just "No data".
