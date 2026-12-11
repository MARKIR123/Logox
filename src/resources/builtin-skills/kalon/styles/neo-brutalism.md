---
name: neo-brutalism
description: Use when a design should feel bold, raw, playful and unpolished on purpose (indie products, creative tools, launch pages, personal sites), or the brief says brutalist or neo-brutalism
actors: [kalon]
---

# Neo-Brutalism

Thick black outlines, hard offset shadows, flat saturated colour and blunt typography; the structure is shown, not hidden.

## Fits / does not fit
- Fits: indie and creator products, launch and landing pages, hackathon and community sites, playful productivity tools, portfolios with attitude.
- Does not fit: enterprise, finance, healthcare or anything that must signal calm trust; dense data UIs (heavy borders add noise).

## Defining traits
- **Borders**: 2-4 px solid black (or near-black) on cards, buttons, inputs, images.
- **Shadows**: hard, unblurred offset shadows (4-8 px down-right) in black; pressed state removes the offset and moves the element into it.
- **Colour**: flat saturated fills (yellow, pink, mint, blue, orange) on off-white; colour blocks per section; high contrast.
- **Type**: heavy grotesque or display faces, large sizes, sometimes monospace for labels; tight tracking on headings.
- **Shape**: square or small radii (0-8 px); slightly rotated stickers or badges as accents.
- **Layout**: visible grid, chunky spacing, overlapping elements allowed.
- **Motion**: snappy and mechanical: instant offsets, quick translate on press, no soft easing.

## Tokens
```css
:root {
  --font-display: "Archivo Black", "Space Grotesk", system-ui, sans-serif;
  --c-ink: #111; --c-paper: #fffdf5; --c-yellow: #ffd23f; --c-pink: #ff6b9d; --c-mint: #3ddc97; --c-blue: #4d7cfe;
  --border: 3px solid var(--c-ink); --shadow: 5px 5px 0 var(--c-ink); --radius: 6px;
}
.nb-card { background: #fff; border: var(--border); border-radius: var(--radius); box-shadow: var(--shadow); }
.nb-button { background: var(--c-yellow); border: var(--border); box-shadow: var(--shadow); transition: transform 60ms, box-shadow 60ms; }
.nb-button:active { transform: translate(5px, 5px); box-shadow: none; }
```

## Do
- Keep a strict small palette; the boldness comes from contrast and outlines, not from more colours.
- Keep body text readable: regular weight, normal size, enough line height.
- Make focus states as loud as the style (thick outline in a contrasting colour).

## Do not
- Combine with soft blurred shadows or gradients.
- Outline everything at different widths.
- Sacrifice usability for rawness: forms and errors must still be clear.

## Common failures
Visual noise from borders on every tiny element, colour pairs that fail contrast (white on yellow), and the style applied to content that needs calm.
