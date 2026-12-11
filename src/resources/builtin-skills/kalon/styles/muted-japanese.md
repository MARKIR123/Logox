---
name: muted-japanese
description: "Use when a design should feel quiet, refined and natural: low-saturation (Morandi-like) palettes, Japanese-inspired restraint, lifestyle, craft, wellness, tea, stationery or hospitality brands"
actors: [kalon]
---

# Muted / Japanese-Inspired Style

Soft desaturated colours, natural textures and generous emptiness (ma); calm through restraint, not through blandness.

## Fits / does not fit
- Fits: lifestyle and craft brands, hospitality, wellness, stationery, ceramics, bookshops, personal journals, reading apps, calm productivity tools.
- Does not fit: urgent or high-energy products, data-dense tools, anything needing strong calls to action at every step.

## Defining traits
- **Colour**: greyed, earthy hues (sage, clay, sand, dusty blue, ink); low chroma (OKLCH C ≈ 0.02-0.06) but clear lightness steps; warm off-white paper background; one deeper ink for text.
- **Space**: large margins and asymmetric balance; objects placed with intention, empty areas as part of the composition.
- **Type**: refined serif or light humanist sans for Latin; for CJK, Mincho-style serif (Noto Serif JP/SC) for headings and a clean Gothic for UI; moderate sizes, wide line height; vertical text only as an accent.
- **Texture**: subtle paper grain or washi-like noise at very low opacity; thin rules; natural photography with soft light.
- **Shape**: small radii or none; thin 1 px lines; seals or small marks as accents.
- **Motion**: slow, soft fades (300-500 ms), nothing bouncy.

## Tokens
```css
:root {
  --paper: oklch(0.96 0.012 85); --ink: oklch(0.28 0.02 60); --ink-muted: oklch(0.5 0.02 60);
  --sage: oklch(0.72 0.04 145); --clay: oklch(0.66 0.05 45); --dusty-blue: oklch(0.68 0.035 240); --sand: oklch(0.86 0.03 80);
  --rule: 1px solid oklch(0.85 0.015 80); --radius: 2px;
  --font-display: "Noto Serif JP", "Noto Serif SC", "Cormorant", serif; --font-ui: "Noto Sans JP", "Noto Sans SC", system-ui, sans-serif;
}
```

## Do
- Keep text contrast high even when the palette is muted (muted is about chroma, not about pale text).
- Use one accent colour per view.
- Let photography and materials carry warmth.

## Do not
- Use cliché motifs (cherry blossoms, torii, brush fonts) unless the subject calls for them.
- Mix many muted colours at the same weight; choose a dominant.
- Make buttons so quiet that they cannot be found.

## Common failures
Pale grey text on beige, compositions that feel empty rather than intentional, and stereotyped decoration instead of restraint.
