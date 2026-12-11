---
name: tui-layout-craft
description: "Use when designing or fixing a terminal user interface: layout in a character grid, borders, colour in terminals, CJK and emoji width, resize, mouse and keyboard, inline images"
actors: [kalon, techne]
---

# TUI Layout Craft

Iron law: every row is computed to the exact cell width of the terminal. Anything that guesses width (string length, padding by characters) breaks on CJK, emoji, or a narrow window.

## 1. Measure in cells
- Use a display-width function (`string-width`, `wcwidth`, the framework's measure), never `.length`. East Asian wide characters and most emoji are 2 cells; combining marks and zero-width joiners are 0; segment by grapheme before slicing.
- Truncate by cells with an ellipsis, never splitting a wide character; wrap by words with hard breaks for long tokens.
- Account for every column: borders, padding, scrollbars, gutters. Write the width budget per region (e.g. sidebar 28, gutter 2, content = width − 30).

## 2. Layout
- Regions with fixed and flexible parts; flexible parts take the remainder and have a minimum; below the minimum, collapse a region (hide sidebar, abbreviate labels) instead of overflowing.
- Re-layout on resize; test the smallest supported size (e.g. 80 × 24) and a wide one.
- One focused region at a time, visibly marked; others dim slightly.

## 3. Hierarchy in a monospace grid
No font sizes: use weight (bold), colour, dim/faint, reverse video, case, spacing and box-drawing structure. Limit to 2-3 emphasis devices per screen. Box-drawing characters (`─│┌┐└┘├┤╭╮`) align only if the font has them; provide an ASCII fallback for limited terminals.

## 4. Colour
- Detect capability: true colour (`COLORTERM=truecolor`), 256, 16, or none (`NO_COLOR`). Degrade gracefully; never encode meaning in colour alone.
- Terminal backgrounds vary: test on dark and light themes; avoid pure black text and saturated blue on dark.
- Keep a small semantic palette (text, muted, accent, success, warning, danger, selection).

## 5. Input
- Keyboard first, with discoverable shortcuts (footer hints); mouse (click, wheel, hover) supported where the terminal reports it, never required.
- Hit-testing maps mouse cells to the same layout used for drawing; one source of geometry.

## 6. Rendering
- Redraw only changed rows; batch writes per frame; avoid flicker (synchronised output where supported).
- Inline images (Sixel, Kitty, iTerm2) only with capability detection and a text or half-block fallback.

## Verify
Screenshot or capture output at several widths, in a CJK-heavy and emoji-heavy sample, with colour disabled, and in at least two terminals (e.g. Windows Terminal and a macOS/Linux terminal).

## Failure modes
- Layout correct in English, broken in Chinese.
- Box borders that drift by one column after an emoji.
- Assuming 256 colours or a dark background.
- Mouse handlers that compute positions differently from the renderer.
