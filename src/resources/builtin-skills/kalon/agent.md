---
name: kalon-skills-signpost
description: Kalon frontend design, design styles, motion, icons and copy taxonomy
categories:
  craft: Design direction, hierarchy audits, palettes, typography, design tokens, responsive states, TUI layout
  styles: Design style specifications with tokens (Swiss minimal, flat, Material 3, glassmorphism, neo-brutalism, bento, editorial, dark dashboard, muted Japanese, retro pixel, terminal)
  motion: Motion principles on the project's stack, micro-interactions, transitions, loading, motion libraries
  icons: Icon systems and icon libraries (Lucide, Heroicons, Phosphor, Tabler, Material Symbols, Iconify)
  literature: Narrative storytelling, tone consistency, and copy polish
---

# Kalon Skill Taxonomy & Evolution Guidelines

## 1. Domain Boundaries
- `craft/`: Design briefs and direction, hierarchy audits, colour palettes and contrast, typography.
- `styles/`: One skill per design style: where it fits, defining traits, a token snippet, do and do not.
- `motion/`: What moves and why, durations and easing, reduced motion, control feedback.
- `icons/`: Icon sizing, colour and accessibility; choosing and wiring icon libraries.
- `literature/`: Narrative voice, copywriting rhythm, technical documentation polishing, and conversational warmth.

## 2. Dynamic Discovery
Specialized domain SOPs reside in categorized subdirectories. Inspect domain contents on-demand via `Glob("skills/kalon/<category>/*.md")` and `Read` the required SOP directly.

## 3. Skill Promotion & Storage
To internalize new external skills or persist reusable design recipes:
1. Follow the public SOP `skills/public/skill-internalization.md`.
2. Write newly internalized skills to the appropriate category directory in either `~/.logox/skills/kalon/` (user global) or `.logox/skills/kalon/` (project private).
3. If introducing an entirely new category, register it under `categories` in this `agent.md`.
