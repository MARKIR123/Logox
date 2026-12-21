---
name: tui-layout-craft
description: Design or repair terminal layouts, cell widths, compact states, keyboard focus, mouse targets and resize behaviour.
actors: [kalon, techne]
---

# Terminal layout craft

## Spend cells on distinctions
Sketch the narrowest useful row with real labels, values, actions and outcomes. Reserve the part that distinguishes neighbours before clipping shared text. If “Archive local” and “Archive remote” both become “Archive…”, move the scope forward or onto another line **before** activation. A long path can wait for expansion if the visible part already identifies the target.

Use proximity and shared columns for comparison. Put help beside the current choice; a separate pane earns its width when someone must consult both regions at once. On short screens protect the selected row and its action before optional detail. Drop repeated counts and decoration before warnings. If a row already shows everything, do not offer an empty expansion.

## Draw and hit-test once
- Budget cells for markers, borders, padding, gutters and scrollbar. Measure visible text with the renderer's width function, not string length. Wrap words and split long tokens at grapheme boundaries. Test wide text, combining marks and joined emoji.
- Derive paint and mouse regions from the same layout after wrapping, scrolling and resize. Clipped controls lose their targets; check the last visible cell and the gap beside it.
- Distinguish keyboard focus, saved choice and hover. Park the pointer over B while moving focus to A. Enter should act on A unless the interface deliberately moves focus with the pointer. Keep shortcuts out of text entry. Open a detail, return and check the original item, scroll and draft.

## Verify the transition
Capture the actual renderer wide and just either side of the first collision. Replay keys and supported clicks, then shrink and grow with the selection near the bottom. Look for stale cells, jumping content and hidden recovery actions. Batch redraws; avoid replacing text someone is reading just to announce progress.

Use semantic colours with a non-colour cue. Check affected themes and reduced colour; fall back to text for unsupported glyphs or inline images. A simulated terminal can prove row budgets and input routing, not font coverage, image protocols or flicker. Check affected real terminals when available and name any untested assumptions. Stop when the same task survives the transition without guessing.
