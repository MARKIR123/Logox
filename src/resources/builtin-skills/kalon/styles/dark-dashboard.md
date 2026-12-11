---
name: dark-dashboard
description: "Use when designing a dense, data-heavy interface in a dark theme: monitoring and analytics dashboards, trading or ops consoles, developer tools, admin panels used for long sessions"
actors: [kalon]
---

# Dark Data Dashboard

Low-glare dark surfaces, high information density, and colour reserved for data and status.

## Fits / does not fit
- Fits: monitoring, observability, analytics, trading, logistics and security consoles, IDE-like tools, control rooms, long sessions in dim rooms.
- Does not fit: marketing pages, first-time-user flows, print, content for broad audiences who expect light pages.

## Defining traits
- **Surfaces**: dark blue-grey or neutral (not pure black): background ~L 0.15-0.2, panels 1-2 steps lighter; elevation by lightness, not shadow.
- **Colour**: neutrals for chrome; a restrained data palette (6-8 categorical colours tuned for dark backgrounds, equal lightness, distinguishable for colour-blind users); semantic status colours (ok, warn, critical) used only for status.
- **Density**: compact rows (28-32 px), small but legible text (13-14 px), tabular figures, aligned numbers (right-aligned with units in headers).
- **Layout**: a grid of panels with clear titles, time-range and filter controls at the top, the most critical KPIs top-left.
- **Charts**: thin gridlines at low contrast, direct labels instead of legends where possible, sparklines for trends, consistent time axes across panels.
- **Type**: neutral sans plus a mono for IDs, logs and code.
- **Motion**: minimal; live data updates without flashing whole panels (highlight changed values briefly).

## Tokens
```css
:root {
  --bg: oklch(0.17 0.015 255); --panel: oklch(0.21 0.015 255); --panel-2: oklch(0.25 0.015 255);
  --text: oklch(0.92 0.01 255); --text-muted: oklch(0.68 0.015 255); --grid: oklch(0.32 0.015 255);
  --ok: oklch(0.72 0.14 155); --warn: oklch(0.8 0.14 85); --critical: oklch(0.68 0.19 25);
  --data-1: oklch(0.72 0.12 240); --data-2: oklch(0.75 0.12 190); --data-3: oklch(0.78 0.12 140); --data-4: oklch(0.74 0.12 300);
  --row: 30px; --font-ui: "Inter", system-ui, sans-serif; --font-mono: "JetBrains Mono", ui-monospace, monospace;
}
.metric { font: 600 1.75rem/1 var(--font-ui); font-variant-numeric: tabular-nums; }
```

## Do
- Check contrast of muted text and chart lines on panels (≥ 4.5:1 for text, ≥ 3:1 for meaningful lines).
- Show units, time ranges and last-updated time.
- Let users focus: expand a panel, hover for exact values, keyboard navigation of tables.

## Do not
- Use neon glows or saturated colours for chrome.
- Encode status by colour alone; add icons or labels.
- Animate every update.

## Common failures
Grey-on-grey text that fails contrast, rainbow chart palettes, alarm colours used decoratively, and 30 panels of equal weight.
