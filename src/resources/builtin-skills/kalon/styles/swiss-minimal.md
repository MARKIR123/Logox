---
name: swiss-minimal
description: Use when a design should feel precise, calm and information-first (tools, documentation, portfolios, data products) or the brief says minimal, clean, Swiss or international style
actors: [kalon]
---

# Swiss / Minimal Style

Order through grid, type and white space; decoration is removed until only structure carries meaning.

## Fits / does not fit
- Fits: documentation, developer tools, dashboards with restraint, portfolios, editorial landing pages, anything where content must lead.
- Does not fit: playful consumer brands, children's products, contexts that need warmth or emotion first; minimal can read as cold or unfinished without strong type.

## Defining traits
- **Grid**: a visible-in-effect column grid (12 columns or a modular grid); everything snaps to it; asymmetric layouts are welcome.
- **Type**: one neo-grotesque or grotesque family (Helvetica Neue, Inter, Söhne-like), strong size contrast between levels, flush-left ragged-right text, tight heading leading.
- **Colour**: near-white and near-black plus at most one accent used sparingly for action or emphasis.
- **Shape**: square or very small radii (0-4 px); hairline rules (1 px) to structure, not boxes.
- **Depth**: none; no shadows, no gradients.
- **Space**: generous, consistent margins; white space is the main separator.
- **Motion**: minimal and functional: short fades, position changes that explain layout shifts.
- **Imagery**: photography or diagrams cropped to the grid; no ornamental illustrations.

## Tokens
```css
:root {
  --font: "Inter", "Helvetica Neue", Arial, sans-serif;
  --c-bg: #fafafa; --c-text: #111; --c-muted: #6b6b6b; --c-rule: #d9d9d9; --c-accent: #e63312;
  --radius: 2px; --rule: 1px solid var(--c-rule);
  --space: 8px; --gutter: calc(var(--space) * 3); --margin: clamp(24px, 6vw, 96px);
  --shadow: none;
}
.grid { display: grid; grid-template-columns: repeat(12, 1fr); column-gap: var(--gutter); padding-inline: var(--margin); }
```

## Do
- Let size and position create hierarchy; use weight sparingly.
- Align text baselines and left edges across columns.
- Use the accent for one thing per screen.

## Do not
- Add cards, shadows or icons to "fill" white space.
- Centre everything; Swiss layouts are mostly left-aligned.
- Use thin grey text for body copy (contrast fails).

## Common failures
Emptiness without hierarchy (all text the same size), grids broken by one-off elements, and minimal styling on top of cluttered content; minimal style requires editing the content first.
