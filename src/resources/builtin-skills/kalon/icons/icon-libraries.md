---
name: icon-libraries
description: "Use when choosing an icon library or wiring one into a project: Lucide, Heroicons, Phosphor, Tabler, Material Symbols, Iconify or unplugin-icons, their look, licence and import syntax"
actors: [kalon, techne]
---

# Icon Libraries

Choose by visual character and coverage first, then by framework package. Facts below were checked against each project's docs in 2026-12; confirm the version in the project's lockfile before relying on an API.

## Comparison
| Library | Licence | Look | Grid / stroke | Variants |
|---|---|---|---|---|
| Lucide | ISC (Feather-derived icons MIT) | neutral, friendly monoline, round caps | 24, 2 px | outline only |
| Heroicons | MIT | soft, tuned for UI, by Tailwind | outline 24 (1.5 px), solid 24/20/16 | outline, solid, mini, micro; small set (~300), no new icons accepted |
| Phosphor | MIT | geometric, rounded, expressive | 6 weights | thin, light, regular, bold, fill, duotone |
| Tabler | MIT | Lucide-like, very large coverage incl. brands | 24, 2 px (adjustable) | ~5,500 outline + ~1,400 filled |
| Material Symbols | Apache-2.0 | Material geometry, neutral | 24 dp, variable font | Outlined / Rounded / Sharp; axes FILL 0-1, wght 100-700, GRAD, opsz 20-48 |
| Iconify | framework Apache-2.0; each set keeps its own licence | any (200+ sets) | per set | check per set; CC BY sets need attribution |
None requires on-screen attribution except Iconify sets under CC BY; keep licence notices in distributed source.

## Picking
- Neutral product UI, React/Vue/Svelte: Lucide or Tabler (Tabler when you need brands or rare icons).
- Tailwind project wanting matching tone, small needs: Heroicons.
- Need weight variation for state or hierarchy (regular vs fill, duotone emphasis): Phosphor.
- Material app or matching weight to text via variable axes: Material Symbols.
- Mixed sets or many frameworks with one API: Iconify via build-time `unplugin-icons` (not runtime API fetching in production).

## Wiring (named imports are tree-shaken; never import a whole set)
```jsx
// Lucide (React): aria-hidden by default; any aria-*, role or title prop unhides
import { Camera } from "lucide-react";
<Camera size={20} strokeWidth={1.5} />
// Heroicons (React/Vue): path selects size and style
import { BeakerIcon } from "@heroicons/react/24/outline";
<BeakerIcon className="size-6" aria-hidden="true" />
// Phosphor (React): weight prop; IconContext.Provider sets defaults (not in SSR/RSC; use "@phosphor-icons/react/ssr")
import { HeartIcon } from "@phosphor-icons/react";
<HeartIcon size={24} weight="duotone" />
// Tabler (React)
import { IconCamera } from "@tabler/icons-react";
<IconCamera size={20} stroke={1.5} />
// unplugin-icons (Vite etc., any set from @iconify-json/<set>)
import IconHome from "~icons/lucide/home";
```
Material Symbols on the web: self-host the `material-symbols` npm package or use Google Fonts with `&icon_names=` subsetting and limited axes (the full variable font is several MB); style with `font-variation-settings: 'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 24`; mark decorative glyph spans `aria-hidden="true"` because ligature text is otherwise read aloud.

Package names by framework: Lucide `lucide-react`, `@lucide/vue`, `@lucide/svelte`; Heroicons `@heroicons/react`, `@heroicons/vue`; Phosphor `@phosphor-icons/react` (plus vue, web packages); Tabler `@tabler/icons-react`, `@tabler/icons-vue`, `@tabler/icons-svelte` (Svelte 4) / `@tabler/icons-svelte-runes` (Svelte 5).

## Failure modes
- Runtime icon fetching (`@iconify/react` by name) in production: flashes, no SSR output, network dependency. Bundle icon data at build time.
- `import * as Icons` defeating tree-shaking.
- Mixing Heroicons 1.5 px outlines with Lucide 2 px outlines.
- Shipping a CC BY icon set without attribution.

Follow `icon-system` for sizing, colour and accessibility rules.
