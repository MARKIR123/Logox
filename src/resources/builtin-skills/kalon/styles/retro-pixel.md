---
name: retro-pixel
description: "Use when a design should evoke 8-bit or 16-bit games and early computers: pixel art, mascots and sprites, playful developer tools, game-related sites, or the brief says pixel or retro"
actors: [kalon]
---

# Retro Pixel Style

Visible pixels on a strict grid, limited palettes and chunky UI, with nostalgia carried by craft rather than by copying any specific game.

## Fits / does not fit
- Fits: indie games and game tools, playful developer products, mascots and character sprites, event and jam sites, terminal companions, loading and empty-state illustrations.
- Does not fit: content-heavy reading, enterprise, accessibility-critical forms with pixel fonts for body text.

## Defining traits
- **Grid**: art drawn at low resolution (16 × 16, 32 × 32, 64 × 64) and scaled by integer factors only (2×, 3×, 4×) with nearest-neighbour sampling.
- **Palette**: limited (4-32 colours), consistent per asset family; hue-shifted ramps (shadows cooler, highlights warmer) instead of plain darker/lighter.
- **Pixel craft**: clean lines without jaggies ("pixel-perfect" 1-pixel lines with consistent step patterns), no orphan pixels, selective outlines (sel-out), dithering only where it reads.
- **UI**: thick borders, inset/outset bevels or flat chunky panels, pixel fonts for titles and labels only; body text in a readable font.
- **Motion**: frame-based sprite animation (4-12 frames, 8-12 fps), stepped easing (`steps()`), small bounces; no smooth sub-pixel tweening of pixel art.

## Tokens
```css
:root {
  --px: 4px;                       /* one art pixel at the current scale */
  --c-0: #1a1c2c; --c-1: #5d275d; --c-2: #b13e53; --c-3: #ef7d57; --c-4: #ffcd75; --c-5: #a7f070; --c-6: #38b764; --c-7: #f4f4f4;
  --font-pixel: "Press Start 2P", "Silkscreen", monospace; --font-text: system-ui, sans-serif;
  --border: calc(var(--px) * 1) solid var(--c-0);
}
img.pixel, canvas.pixel { image-rendering: pixelated; }
.sprite { animation: walk 0.6s steps(6) infinite; }
```
(Colours from GrafxKid's Sweetie 16 palette on Lospec; check a palette's terms and credit its author.)

## Do
- Keep every asset on the same pixel scale; mixing 2× and 3× pixels looks broken.
- Snap positions to the pixel grid when animating.
- Provide a readable alternative font for anything longer than a label.

## Do not
- Scale by non-integer factors or let the browser smooth the art.
- Copy sprites, characters or palettes from existing games.
- Use pixel fonts for paragraphs.

## Common failures
Blurry art from smoothing, mixed pixel sizes, noisy outlines, and nostalgia by imitation instead of original sprites.
