---
name: terminal-aesthetic
description: "Use when a web or app design should feel like a terminal or developer console: monospace layouts, command-line flavour, CLI product sites, developer portfolios; or when styling an actual TUI's look"
actors: [kalon]
---

# Terminal Aesthetic

Monospace text on a character grid, structure from box-drawing and alignment, colour from a terminal-like palette; precise, technical and a little playful.

## Fits / does not fit
- Fits: CLI and developer-tool sites, documentation for terminal software, developer portfolios, TUIs themselves, changelogs, status pages.
- Does not fit: consumer audiences unfamiliar with terminals, long-form reading in monospace, image-led brands.

## Defining traits
- **Type**: one monospace family (JetBrains Mono, IBM Plex Mono, Berkeley Mono-like, Cascadia Code) for everything, or mono for UI and a sans for long text; sizes stay modest; hierarchy by weight, colour and case.
- **Grid**: layout aligned to character cells; widths in `ch`; box-drawing borders (`┌─┐│└┘`) or 1 px lines that mimic them.
- **Colour**: dark background with an ANSI-like palette (a muted 16-colour set: red, green, yellow, blue, magenta, cyan plus bright variants); or a light "paper terminal"; a single accent for the prompt and links.
- **Devices**: prompts (`$`, `❯`), command snippets with copy buttons, cursor blink as a small accent, status lines, key hints (`[q] quit`), ASCII diagrams.
- **Motion**: typing effects sparingly (once, short), blinking cursor, instant state changes.

## Tokens
```css
:root {
  --font-mono: "JetBrains Mono", "Cascadia Code", ui-monospace, monospace;
  --bg: #0f1117; --fg: #d6deeb; --dim: #7f8ea3; --accent: #7fdbca;
  --ansi-red: #ef6b73; --ansi-green: #9ece6a; --ansi-yellow: #e0af68; --ansi-blue: #7aa2f7; --ansi-magenta: #bb9af7; --ansi-cyan: #7dcfff;
  --cell: 1ch; --rule: 1px solid #2a3140;
}
body { font: 400 15px/1.6 var(--font-mono); background: var(--bg); color: var(--fg); }
.prompt::before { content: "$ "; color: var(--accent); }
.panel { border: var(--rule); padding: 1ch 2ch; max-width: 100ch; }
```
For a real TUI, follow `tui-layout-craft` for widths, colour capability and fallbacks.

## Do
- Make commands copyable and correct; real, runnable examples are the content.
- Keep line lengths sensible (≤ 100 ch) and use whitespace instead of more borders.
- Check contrast of dim text.

## Do not
- Fake hacker clichés (green rain, glitch effects) unless the brief is playful.
- Animate typing on content people need to read.
- Mix proportional and mono text randomly.

## Common failures
Walls of monospace text, unreadable dim greys, broken box-drawing on fonts without the glyphs, and decoration that pretends to be interactive.
