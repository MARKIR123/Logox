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
- `design-principles`: Start here for a new design, a local repair or a review. Use the relevant craft skill for the task and medium.
- `craft/`: Design direction, hierarchy audits, colour, typography, responsive states and terminal layout.
- `styles/`: One skill per design style: where it fits, defining traits, a token snippet, do and do not.
- `motion/`: What moves and why, durations and easing, reduced motion, control feedback.
- `icons/`: Icon sizing, colour and accessibility; choosing and wiring icon libraries.
- `literature/`: Narrative voice, copywriting rhythm, technical documentation polishing, and conversational warmth.

## 2. Dynamic Discovery
Use Skill search by topic and load by exact name. The resolved path may be in the package, user library or project.

## 3. Skill Promotion & Storage
To internalize new external skills or persist reusable design recipes:
1. Load the public skill `skill-internalization`.
2. Write newly internalized skills to the appropriate category directory in either `~/.logox/skills/kalon/` (user global) or `.logox/skills/kalon/` (project private).
3. If introducing an entirely new category, register it under `categories` in this `agent.md`.
