---
name: editorial
description: "Use when a page should read like a magazine or newspaper: long-form articles, blogs, case studies, reports, publication sites, or the brief says editorial or magazine"
actors: [kalon]
---

# Editorial Style

Typography-led layouts borrowed from print: strong headlines, a reading column, deliberate image placement and rhythm between text and visuals.

## Fits / does not fit
- Fits: long-form articles, essays, case studies, annual reports, documentation landing pages with a voice, portfolios of writing.
- Does not fit: dense app UIs, forms, dashboards; overly decorative editorial treatments slow down task-focused users.

## Defining traits
- **Type**: a characterful serif for headlines (or for body text in long reads) paired with a neutral sans for UI and captions; large display sizes with tight leading; real italics and small caps where useful.
- **Measure**: body column 60-75 characters; generous line height (1.6-1.75 for serif body).
- **Grid**: a multi-column page grid where the text column is narrow and images, pull quotes and figures break out to wider columns or full bleed.
- **Devices**: drop caps or kicker lines sparingly, pull quotes, captions under images, section breaks, bylines and dates as meta.
- **Colour**: mostly ink on paper (warm off-white, near-black), one accent for links and highlights.
- **Imagery**: large, high-quality photography or illustration with captions; consistent treatment.
- **Motion**: almost none; maybe a reading-progress bar.

## Tokens
```css
:root {
  --font-display: "Fraunces", "Source Serif 4", Georgia, serif; --font-ui: "Inter", system-ui, sans-serif;
  --paper: #fbf9f5; --ink: #1b1a17; --ink-muted: #5c5a55; --accent: #b3261e;
  --measure: 68ch; --leading-body: 1.7;
}
article { font: 400 1.125rem/var(--leading-body) var(--font-display); color: var(--ink); background: var(--paper); }
article > * { max-width: var(--measure); margin-inline: auto; }
article > figure.wide { max-width: min(1100px, 100%); }
h1 { font: 700 clamp(2.5rem, 2rem + 3vw, 4.5rem)/1.05 var(--font-display); letter-spacing: -0.02em; text-wrap: balance; }
```

## Do
- Edit the content first: headline, standfirst, subheads that tell the story when skimmed.
- Keep image widths from a small set (column, wide, full bleed).
- Use typographic details: proper quotes, dashes, hanging punctuation, `text-wrap: pretty`.

## Do not
- Use more than two families or many decorative devices on one page.
- Run body text full width.
- Recreate a specific publication's masthead or identity.

## Common failures
Beautiful headline and unreadable body (too small, too wide, too light), image sizes chosen per image, and ornaments without a reading purpose.
