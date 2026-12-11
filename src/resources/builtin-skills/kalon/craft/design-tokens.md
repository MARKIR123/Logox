---
name: design-tokens
description: "Use when turning a design into code or cleaning up styling: defining colour, spacing, type, radius, shadow and motion tokens, theming, and removing hard-coded values"
actors: [kalon, techne]
---

# Design Tokens

Iron law: components use semantic tokens only; raw values live in one place. A hex code or pixel value inside a component is a bug unless it is a documented exception.

## 1. Use the project's mechanism
Find how the project styles today: CSS custom properties, Tailwind theme config, CSS-in-JS theme object, SCSS variables, a design-token JSON pipeline (Style Dictionary), a component library theme (MUI, Chakra, shadcn/ui CSS variables), or a terminal theme file. Extend it; do not add a parallel system.

## 2. Two tiers
- **Primitive** tokens: the raw scale. `blue-500`, `space-4 = 16px`, `radius-2 = 8px`, `duration-200`. Named by position in a scale, never by use.
- **Semantic** tokens: the role. `color-text`, `color-accent`, `color-danger-bg`, `space-inset-md`, `radius-control`, `motion-enter`. Defined by referencing primitives. Components consume only these.
A third tier (component tokens like `button-bg`) only when a component needs to be themed independently.

## 3. Scales
- Spacing: a 4 px base (4, 8, 12, 16, 24, 32, 48, 64…); no arbitrary values.
- Type: the scale from `typography-system`, as size/line-height/weight bundles per role.
- Radius: 3-4 steps plus `full`.
- Shadows/elevation: 3-5 levels, each a full shadow definition (or tonal surfaces in dark themes).
- Motion: durations and easings from `motion-principles`.
- Z-index: a named layer list (base, dropdown, sticky, overlay, modal, toast), never magic numbers.
- Breakpoints: the project's, named.

## 4. Theming
Themes swap semantic tokens, not primitives in components: `[data-theme="dark"] { --color-bg: …; }` or the framework's equivalent. Test each theme by switching at runtime; no component should need theme-specific code.

## 5. Migrate hard-coded values
Grep for raw values (`#[0-9a-f]{3,8}`, `rgb(`, `\d+px` in style code) in the area you touch; map each to the nearest token; when none fits, decide whether the scale lacks a step (add it) or the design is inconsistent (snap it). Report the values you could not map.

## Snippet
```css
:root {
  --blue-500: oklch(0.55 0.15 250); --gray-900: oklch(0.22 0.01 250); --space-2: 8px; --space-4: 16px; --radius-2: 8px;
  --color-accent: var(--blue-500); --color-text: var(--gray-900);
  --space-inset-md: var(--space-4); --radius-control: var(--radius-2);
}
.button { background: var(--color-accent); padding: var(--space-2) var(--space-inset-md); border-radius: var(--radius-control); }
```

## Failure modes
- Semantic names that describe values (`--blue-button`), which break the moment the theme changes.
- Tokens for every one-off value, making the scale meaningless.
- Two token systems (Tailwind config and CSS variables) disagreeing.
- Dark theme implemented with overrides inside components.
