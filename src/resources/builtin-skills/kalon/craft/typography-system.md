---
name: typography-system
description: Use when choosing fonts, setting a type scale, or fixing text that is hard to read, poorly ranked, or broken with CJK, numbers or narrow widths
actors: [kalon]
---

# Typography System

Iron law: type is set from a scale and a small set of roles; no size, weight or line height appears in a component that is not in the system.

## 1. Choose families
- One or two families with clearly different jobs (display and text, or text and mono). Two similar sans fonts look like a mistake.
- Choose for the brief: humanist for warmth, grotesque for neutral precision, serif for editorial authority, mono for data and code. Avoid the platform default when the brief asks for identity.
- Check coverage: the character sets you need (CJK, accents, symbols), tabular figures for data, weights you will use. CJK: pair the Latin face with a CJK face of similar weight and x-height; specify both in the stack.
- Web: self-host or subset, `font-display: swap`, preload only the first-screen weights.

## 2. Build the scale
- A modular scale with ratio 1.2-1.25 for dense UI, 1.333-1.5 for editorial; 5-7 steps (e.g. 12, 14, 16, 20, 24, 32, 40).
- Body text 16 px on the web for reading (14-15 px acceptable in dense tools).
- Fluid headings: `clamp(min, preferred vw, max)` so headings scale without breakpoint jumps.

## 3. Set roles
Define roles as tokens: `display`, `h1`-`h3`, `body`, `body-small`, `label`, `caption`, `code`. Each role fixes size, weight, line height and letter spacing.
- Line height: 1.4-1.6 for body, 1.1-1.25 for headings, more for serif and CJK body text (1.6-1.8).
- Letter spacing: slightly negative on large headings, slightly positive on small caps or uppercase labels, zero for body; never letter-space CJK body text.
- Line length: 45-80 Latin characters, about 25-40 CJK characters for prose.

## 4. Details that show craft
Tabular figures (`font-variant-numeric: tabular-nums`) in tables and counters; proper quotes and dashes; no faux bold or italic (load the real weights); hanging punctuation where supported; avoid widows in headings (`text-wrap: balance`) and orphans in paragraphs (`text-wrap: pretty`).

## 5. Terminal text
In a monospace grid there is one size: hierarchy comes from weight, colour, dimming, case and spacing. Count East Asian wide characters and emoji as two cells; never pad CJK with half-width assumptions.

## Snippet
```css
:root {
  --font-text: "Inter", "Noto Sans SC", system-ui, sans-serif;
  --step-0: 1rem; --step-1: 1.25rem; --step-2: 1.563rem; --step-3: clamp(1.75rem, 1.4rem + 1.5vw, 2.441rem);
}
body { font: 400 var(--step-0)/1.55 var(--font-text); }
h1 { font-size: var(--step-3); line-height: 1.15; letter-spacing: -0.01em; text-wrap: balance; }
```

## Failure modes
- Too many sizes; adjacent steps a pixel or two apart.
- Hierarchy by colour only, which dies in grayscale and for colour-blind users.
- Ignoring the CJK fallback until the Chinese screenshot.
- Loading six weights to use two.
