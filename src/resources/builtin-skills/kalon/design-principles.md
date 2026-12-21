---
name: design-principles
description: Design or review a screen, interaction or visual asset. Decide what to change, what to protect and how to verify it.
actors: [kalon]
---

# Design principles

Start with the request, a real example and its neighbours. What should someone notice, feel or do here? Name one quality worth keeping. Follow confirmed choices before reaching for a new style.

- **Create.** Try a distinctive move in the actual medium. For a new direction, see `design-brief-and-direction`. For an asset, judge the silhouette at delivery size and the detail in use, not just enlarged on its own.
- **Repair.** Reproduce the friction first. Compare the smallest change with leaving it alone. A label that lies needs better wording or state data, not stronger colour.
- **Review.** Inspect without rebuilding. Separate what is visible from what you infer and what you prefer. Use `visual-hierarchy-audit` when attention goes to the wrong place.

Shape the reading order with proximity, alignment and a small set of type roles. Use the existing spacing rhythm, semantic colours and accessible contrast. Try removing a boundary: keep it if items start to read as one, even if the result looks cleaner without it. Leave breathing room, but keep a consequence beside its cause.

Check at normal size with representative content. For web or SVG, inspect the render and exercise relevant controls (see `browser-screenshot`); for terminals, capture actual rows and replay input (see `tui-layout-craft`). A still can show ambiguity, not prove behaviour. If a check is unavailable, say what remains uncertain. Stop when the intended effect reads clearly and the protected quality survives. More polish needs a visible reason.
