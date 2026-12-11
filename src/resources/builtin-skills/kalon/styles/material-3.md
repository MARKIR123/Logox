---
name: material-3
description: Use when building with Material Design 3 (Material You), Android-like or Google-style UI, or a component library based on it (MUI, Angular Material, material-web)
actors: [kalon]
---

# Material Design 3

A systematic, tokenised design language: dynamic colour roles generated from a seed, tonal elevation, a defined type and shape scale, and motion tokens.

## Fits / does not fit
- Fits: Android apps, cross-platform apps that want familiar patterns, admin and productivity tools built on Material component libraries.
- Does not fit: brands that need a distinctive identity on the web (unstyled Material reads as generic), editorial sites.

## Defining traits
- **Colour roles**: generated from one seed via tonal palettes: `primary`, `on-primary`, `primary-container`, `on-primary-container`, the same for `secondary`, `tertiary`, `error`, plus `surface`, `surface-container-lowest…highest`, `on-surface`, `on-surface-variant`, `outline`, `outline-variant`. Use roles, never raw tones.
- **Elevation**: mostly tonal (surface containers get lighter/darker by level); shadows only where separation is essential (FAB, menus).
- **Shape scale**: none 0, extra-small 4, small 8, medium 12, large 16, extra-large 28 dp, full (pill). Components have default shape roles (buttons full, cards medium, dialogs extra-large).
- **Type scale**: display / headline / title / body / label, each large / medium / small (e.g. body-large 16/24, label-large 14/20 medium weight). Default family Roboto / Roboto Flex.
- **Motion tokens**: durations short1-4 = 50-200 ms, medium1-4 = 250-400 ms, long1-4 = 450-600 ms, extra-long1-4 = 700-1000 ms; easing standard `cubic-bezier(0.2, 0, 0, 1)`, emphasized decelerate `(0.05, 0.7, 0.1, 1)` for entering, emphasized accelerate `(0.3, 0, 0.8, 0.15)` for exiting.
- **States**: state layers (hover 8 %, focus 10 %, pressed 10 % of the content colour over the container).

## Tokens
```css
:root {
  --md-sys-color-primary: #6750a4; --md-sys-color-on-primary: #ffffff;
  --md-sys-color-primary-container: #eaddff; --md-sys-color-on-primary-container: #21005d;
  --md-sys-color-surface: #fef7ff; --md-sys-color-surface-container: #f3edf7; --md-sys-color-on-surface: #1d1b20;
  --md-sys-color-outline: #79747e;
  --md-sys-shape-corner-medium: 12px; --md-sys-shape-corner-full: 9999px;
  --md-sys-motion-easing-standard: cubic-bezier(0.2, 0, 0, 1); --md-sys-motion-duration-medium2: 300ms;
}
```
Generate a full scheme from a seed with Material Theme Builder or `@material/material-color-utilities` rather than hand-picking tones.

## Do
- Use the library's components and theme API; override tokens, not component internals.
- Keep `on-*` colours paired with their container.
- Customise identity through seed colour, typeface and shape scale.

## Do not
- Mix Material 2 shadows and colours with M3 roles.
- Hard-code hex values in components.
- Put text on `primary` without `on-primary`.

## Common failures
Default purple seed shipped unchanged, elevation by heavy shadows, and inconsistent corner radii from mixing component libraries.
