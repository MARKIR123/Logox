---
name: flat
description: Use when a design should be friendly, clear and lightweight with solid colour shapes and no depth effects (consumer apps, onboarding, illustrations, simple marketing pages), or the brief says flat
actors: [kalon]
---

# Flat Style

Solid colour fields, simple geometry and clear iconography; meaning comes from colour, shape and position, never from simulated depth.

## Fits / does not fit
- Fits: consumer and mobile apps, onboarding flows, explainer pages, icon sets, infographics, children's and educational products.
- Does not fit: dense professional tools where affordance must be obvious (flat buttons can look like labels), luxury or editorial brands needing texture.

## Defining traits
- **Colour**: a bright, saturated palette of 3-5 hues plus neutrals; colour blocks define regions; strong but measured contrast.
- **Shape**: geometric primitives, medium radii (6-12 px) or full pills for buttons; consistent radius family.
- **Depth**: none; no shadows, gradients, bevels or textures. "Flat 2.0" allows one very soft shadow for elevation of overlays only.
- **Type**: rounded or geometric sans (Nunito, Poppins, Manrope-like); medium weights; friendly sizes.
- **Icons and illustration**: filled or duotone icons from one set; flat illustrations with limited palette and no outlines (or uniform outlines).
- **Motion**: playful but short: scale and colour feedback, small bounces on success.

## Tokens
```css
:root {
  --font: "Manrope", "Nunito", system-ui, sans-serif;
  --c-bg: #ffffff; --c-surface: #f3f5f9; --c-text: #1d2433;
  --c-primary: #3d5afe; --c-secondary: #00bfa5; --c-warm: #ffb300; --c-danger: #ef5350;
  --radius: 10px; --radius-pill: 999px; --shadow: none;
}
.button { background: var(--c-primary); color: #fff; border-radius: var(--radius-pill); padding: 12px 20px; }
.button:hover { background: color-mix(in oklch, var(--c-primary), black 12%); }
```

## Do
- Make interactive elements unmistakable through shape, colour and placement (buttons are filled shapes, links are coloured and underlined).
- Keep one icon style and one illustration style.
- Use colour blocks to group content instead of borders.

## Do not
- Rely on colour alone for state; add icons or text.
- Use many equally saturated colours at the same weight; pick one dominant.
- Mix flat icons with skeuomorphic or gradient ones.

## Common failures
Buttons that do not look clickable, low-contrast pastel text on white, and rainbow palettes where nothing is primary.
