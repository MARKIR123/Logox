---
name: palette-construction
description: "Use when choosing or fixing colours: a new palette, a theme, dark mode, semantic status colours, or text and UI contrast problems"
actors: [kalon]
---

# Palette Construction

Iron law: every colour has a role, and every text and UI pairing passes a measured contrast check in every theme.

## 1. Roles before hues
Define roles first: `bg`, `surface` (1-2 levels), `border`, `text` (primary, secondary, disabled), `accent` (primary action, focus), and semantic `success`, `warning`, `danger`, `info`. Product palettes rarely need more than one accent; a second accent must have a distinct job.

## 2. Build ramps in a perceptual space
- Work in OKLCH (or OKLab): equal lightness steps look equal; HSL lightness does not.
- One seed per hue → a ramp of 9-11 steps (50…950) with lightness spread evenly and chroma peaking in the middle steps, falling at the ends.
- Neutrals: tint them slightly toward the accent or the brand's temperature (chroma ~0.005-0.02); pure greys look dead next to colour.
- Low-saturation (muted, Morandi-like) palettes: keep chroma low across the ramp but keep lightness contrast; muted is a chroma decision, never a contrast decision.

## 3. Assign ramp steps to roles
- Light theme: `bg` from the lightest neutral, text from the 800-950 steps, accent at the step that passes 4.5:1 on `bg` for text use, 3:1 for fills and borders.
- Semantic colours: same lightness level across success, warning, danger and info so none shouts louder by accident; pair each with an icon or text, never colour alone.
- Keep a token per role (`--color-text`, `--color-accent`, `--color-danger-bg`), never raw hex in components.

## 4. Dark theme is its own design
Do not invert. Use a dark neutral (not #000) for `bg`, raise surfaces by lightness rather than shadow, lower accent chroma slightly to avoid glow, and re-check every pairing; colours that pass in light often fail in dark.

## 5. Measure
Compute contrast for every text/background and UI/background pairing in each theme with a script (WCAG 2 ratio; optionally APCA for large text). Thresholds: 4.5:1 body text, 3:1 large text (≥ 24 px, or ≥ 18.66 px bold), icons, borders that convey state, focus rings. Also check colour-blind simulations (deuteranopia, protanopia) for semantic pairs.

## Snippet
```css
:root {
  --color-bg: oklch(0.98 0.005 250);
  --color-surface: oklch(0.95 0.008 250);
  --color-text: oklch(0.25 0.02 250);
  --color-text-muted: oklch(0.45 0.02 250);
  --color-accent: oklch(0.55 0.15 250);
  --color-danger: oklch(0.55 0.18 25);
}
@media (prefers-color-scheme: dark) {
  :root { --color-bg: oklch(0.18 0.01 250); --color-surface: oklch(0.23 0.012 250);
          --color-text: oklch(0.93 0.01 250); --color-accent: oklch(0.72 0.12 250); }
}
```

## Evidence for the report
The role table with values per theme, the contrast results (pairing, ratio, pass/fail), and screenshots in both themes.

## Failure modes
- Picking pleasant swatches, then discovering text fails contrast.
- A different accent on every page.
- Status shown by colour alone.
- Dark mode by `filter: invert()` or by swapping two variables.
