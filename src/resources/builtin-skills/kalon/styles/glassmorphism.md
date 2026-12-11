---
name: glassmorphism
description: Use when a design calls for translucent frosted-glass layers over colourful or photographic backgrounds (overlays, hero sections, widgets, OS-like panels), or the brief says glass, frosted or translucent
actors: [kalon]
---

# Glassmorphism

Translucent panels with background blur floating over a vivid backdrop; depth comes from layering and light, not from heavy shadows.

## Fits / does not fit
- Fits: hero sections, media and music apps, dashboards over imagery, widgets, modal and navigation overlays, OS-style chrome.
- Does not fit: text-heavy reading, data tables, low-end devices (blur is costly), plain white backgrounds (glass needs something behind it).

## Defining traits
- **Backdrop**: a colourful gradient, mesh or photo behind the glass; without it the effect disappears.
- **Panel**: semi-transparent fill (white 10-25 % on dark, 50-70 % on light), `backdrop-filter: blur(12-24px) saturate(1.2-1.6)`.
- **Edge light**: a 1 px border of white at 20-40 % opacity, optionally a subtle top highlight gradient.
- **Shadow**: soft, large, low-opacity shadow to lift panels; never hard drop shadows.
- **Shape**: large radii (16-28 px).
- **Type**: clean sans, medium weights; text needs extra contrast work.
- **Motion**: gentle parallax or blur changes on layer movement; panels slide over the backdrop.

## Tokens
```css
:root {
  --glass-bg: rgb(255 255 255 / 0.14); --glass-border: rgb(255 255 255 / 0.28);
  --glass-blur: 18px; --glass-radius: 22px; --glass-shadow: 0 8px 32px rgb(0 0 0 / 0.18);
  --text-on-glass: #fff;
}
.glass {
  background: var(--glass-bg); border: 1px solid var(--glass-border); border-radius: var(--glass-radius);
  box-shadow: var(--glass-shadow); color: var(--text-on-glass);
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(1.4); backdrop-filter: blur(var(--glass-blur)) saturate(1.4);
}
@supports not (backdrop-filter: blur(1px)) { .glass { background: rgb(30 30 40 / 0.85); } }
@media (prefers-reduced-transparency: reduce) { .glass { background: rgb(30 30 40 / 0.92); backdrop-filter: none; } }
```

## Do
- Test text contrast against the busiest part of the backdrop; add a darker tint or text shadow where needed.
- Limit glass to a few layers; the content inside can be opaque.
- Provide a solid fallback (no `backdrop-filter` support, reduced transparency, low-power).

## Do not
- Stack many blurred layers (performance and muddy look).
- Put body text paragraphs on glass.
- Use glass on a flat single-colour background.

## Common failures
Unreadable white text over light areas of the image, scroll jank from large blurred regions, and every element turned to glass.
