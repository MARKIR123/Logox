---
name: icon-system
description: "Use when adding, choosing or fixing icons in a product: picking a set, sizing and aligning them with text, colouring, states and accessibility"
actors: [kalon, techne]
---

# Icon System

Iron law: one icon family per product, at sizes from its grid, coloured by `currentColor`, and either hidden from assistive technology or properly labelled.

## 1. Use what the project has
Search the codebase for an existing icon package or sprite (`lucide`, `@heroicons`, `@phosphor-icons`, `@tabler/icons`, `material-symbols`, `@iconify`, `unplugin-icons`, a local `icons/` folder). Extend that set. Introduce a new set only for a new product or when the existing one lacks coverage, and then migrate rather than mix (see `icon-libraries` for choosing).

## 2. Match icon to type
- Sizes from the grid: 16 (dense UI, inline with 13-14 px text), 20 (inline with 15-16 px text, buttons), 24 (navigation, standalone). Larger: multiples, or a dedicated illustration.
- Stroke weight follows text weight: 1.5 px for light UI and regular text at 20-24 px; 2 px for bolder UIs. Never mix strokes on one screen; scale stroke consistently (`nonScalingStroke`/`absoluteStrokeWidth` where offered).
- Align icons to the text's cap height or optical centre, not the line box; in flex rows use `align-items: center` and check visually; nudge by 1 px if the glyph's optical centre is off.
- Spacing between icon and label: about 0.4-0.5 em (6-8 px at 16 px text).

## 3. Colour and state
- `color: currentColor` (or `fill`/`stroke="currentColor"`) so icons follow text colour and themes.
- States change the icon's colour with the control, not independently. Filled vs outline variants may express selected vs unselected (tab bars), consistently across the product.
- Status icons pair with semantic colours and always with text.

## 4. Semantics and meaning
- Use the conventional metaphor (magnifier = search, gear = settings, trash = delete); novel metaphors need a label.
- Icon-only buttons are reserved for universally known actions; everything else gets a visible label or at least a tooltip.
- Same meaning, same icon everywhere; one icon never means two things.

## 5. Accessibility
- Decorative icon next to a text label: `aria-hidden="true"` (several libraries do this by default).
- Icon-only button: label the button (`aria-label="Delete file"`), keep the icon hidden.
- Standalone meaningful icon: `role="img"` plus `aria-label` or `<title>`.
- Touch target at least 24 × 24 CSS px (WCAG 2.2 AA), 44 × 44 recommended, even when the glyph is 16 px.

## 6. Delivery
Import per icon (tree-shaken named imports or build-time plugins), never a whole set; prefer inline SVG components over icon fonts for new work (crisper, accessible, colourable); if a font is required, subset it.

## Failure modes
- Two libraries on one screen (different stroke, corner and proportion).
- Icons at odd sizes (18 px of a 24-grid set) looking blurry.
- Icon-only toolbars nobody can decode.
- Labelled icons inside labelled buttons, read twice by screen readers.
