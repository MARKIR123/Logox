---
name: bento-grid
description: "Use when a page should present several features, stats or items as a compact mosaic of tiles of different sizes (product feature sections, personal dashboards, portfolios), or the brief says bento"
actors: [kalon]
---

# Bento Grid

A tight mosaic of rounded tiles of varied spans on one grid; each tile holds one idea, and size signals importance.

## Fits / does not fit
- Fits: product feature overviews, landing-page highlight sections, personal or profile pages, summary dashboards, app home screens.
- Does not fit: long-form reading, sequential flows, data tables; more than ~12 tiles turns into noise.

## Defining traits
- **Grid**: CSS grid with 4-6 columns on desktop and fixed row height or auto rows; tiles span 1-3 columns and 1-2 rows; consistent gap (12-20 px).
- **Hierarchy**: the hero tile is the largest (2 × 2); secondary tiles 2 × 1 or 1 × 2; small tiles 1 × 1. One message per tile.
- **Tile style**: generous radius (16-28 px), surface colour slightly off the page background, padding 20-32 px, subtle border or none; a few tiles may use accent fills or imagery.
- **Content mix**: a headline and one supporting element (icon, number, mini chart, screenshot, short animation) per tile.
- **Type**: one sans family; tile titles medium weight; big numbers for stats.
- **Motion**: light hover lift or inner element motion; staggered entrance at most once.

## Tokens
```css
:root { --bento-gap: 16px; --bento-radius: 24px; --bento-pad: 24px; --tile-bg: oklch(0.97 0.005 250); --tile-border: 1px solid oklch(0.9 0.01 250); }
.bento { display: grid; grid-template-columns: repeat(4, 1fr); grid-auto-rows: 180px; gap: var(--bento-gap); }
.tile { background: var(--tile-bg); border: var(--tile-border); border-radius: var(--bento-radius); padding: var(--bento-pad); overflow: hidden; }
.tile--hero { grid-column: span 2; grid-row: span 2; }
.tile--wide { grid-column: span 2; }
@media (max-width: 720px) { .bento { grid-template-columns: repeat(2, 1fr); } .tile--hero { grid-column: span 2; } }
```

## Do
- Plan the spans on paper so the mosaic closes without holes (`grid-auto-flow: dense` only if order does not matter).
- Keep reading order sensible on mobile (single or two columns, hero first).
- Vary tile content types, not tile styles.

## Do not
- Put paragraphs in tiles.
- Give every tile a different colour.
- Let tile heights be driven by content so the grid becomes ragged.

## Common failures
Holes in the grid at certain widths, a mosaic with no clear hero, and tiles stuffed with text.
