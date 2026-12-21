# LOGOX Skill Directory Signpost

Welcome to the LOGOX Semantic Skill Library. This directory is organized hierarchically as **Path as Prompt / Semantic Signposts**.
You do NOT need to read all skills into memory. Use directory paths to locate the exact domain knowledge and read only the target SOP file.
For the installed workspace extension guide, use the Skill tool with action `load` and name `extend-logox`. It stays in the package.

---

## 1. Directory Tree

```
skills/
├── agent.md                        # You are here: Root navigation signpost
├── logox/                          # Director Logox orchestration & workflow SOPs
│   └── workflows/
│       ├── task-decomposition-and-dispatch.md # Delegate or not, split by artifact, brief with acceptance
│       ├── feature-assembly.md     # End-to-end agile feature assembly & delegation
│       ├── bugfix-rootcause.md     # Reproduce (Aletheia), fix (Techne), close on the same command
│       ├── integration-and-handoff-review.md # Check seams and run the whole before reporting
│       ├── codebase-refactor.md    # Green-between-steps refactor plan and ownership
│       ├── deep-research.md        # Framed questions, primary sources, graded synthesis
│       └── craft-actor.md          # Recruit a team member with the user (question pages)
├── kalon/                          # Kalon frontend design, styles, motion & icons
│   ├── design-principles.md        # Choose a design, repair or review path and verify in context
│   ├── craft/
│   │   ├── design-brief-and-direction.md # Brief, domain materials, one committed direction
│   │   ├── visual-hierarchy-audit.md # Measured hierarchy, spacing, alignment and contrast fixes
│   │   ├── palette-construction.md # OKLCH ramps, colour roles, dark theme, contrast checks
│   │   ├── typography-system.md    # Families, scale, roles, CJK and terminal text
│   │   ├── design-tokens.md        # Primitive and semantic tokens, theming, no raw values
│   │   ├── responsive-layout-and-states.md # Intrinsic layouts, state matrix, keyboard, media
│   │   └── tui-layout-craft.md     # Cell widths, regions, terminal colour, input, rendering
│   ├── styles/
│   │   ├── swiss-minimal.md        # Grid, type and white space; no decoration
│   │   ├── flat.md                 # Solid colour shapes, no depth effects
│   │   ├── material-3.md           # Colour roles, tonal elevation, shape and motion tokens
│   │   ├── glassmorphism.md        # Translucent blurred layers over vivid backdrops
│   │   ├── neo-brutalism.md        # Thick outlines, hard shadows, flat saturated colour
│   │   ├── bento-grid.md           # Mosaic of varied tiles, one idea per tile
│   │   ├── editorial.md            # Magazine typography, reading column, breakout images
│   │   ├── dark-dashboard.md       # Dense dark data UI, colour reserved for data and status
│   │   ├── muted-japanese.md       # Low-chroma natural palette, restraint and space
│   │   ├── retro-pixel.md          # Integer-scaled pixel art, limited palettes, stepped motion
│   │   └── terminal-aesthetic.md   # Monospace grid, ANSI palette, command-line devices
│   ├── motion/
│   │   ├── motion-principles.md    # Project motion stack, durations, easing, reduced motion
│   │   ├── micro-interactions.md   # Control state matrix and feedback patterns
│   │   ├── transitions-and-choreography.md # View, overlay and list transitions with one lead
│   │   ├── loading-and-skeletons.md # Indicators by wait time, skeletons, optimistic updates
│   │   └── motion-libraries.md     # CSS, WAAPI, Motion, GSAP, Lottie, View Transitions, scroll-driven
│   ├── icons/
│   │   ├── icon-system.md          # One family, grid sizes, currentColor, accessibility
│   │   └── icon-libraries.md       # Lucide, Heroicons, Phosphor, Tabler, Material Symbols, Iconify
│   └── literature/
│       └── text-polishing.md       # Narrative tone, storytelling rhythm & copy polish
├── techne/                         # Techne engineering standards & structural patterns
│   ├── engineering/
│   │   ├── root-cause-debugging.md # Red-capable loop first, ranked hypotheses, fix at the source
│   │   ├── tdd-workflow.md         # Seam, red for the right reason, minimal green, widen
│   │   ├── safe-refactoring.md     # Pin behaviour, map the blast radius, mechanical steps
│   │   ├── change-impact-analysis.md # Consumers, compatibility strategy, migration and rollback
│   │   ├── resource-lifecycle.md   # Owner and release on every path, cancellation, cleanup tests
│   │   ├── dependency-and-build-triage.md # First error, classify, clean-clone checks, narrow fix
│   │   └── performance-investigation.md # Baseline, profile, one change, measure again
│   └── patterns/
│       ├── single-writer.md        # Single-writer isolation for file & data safety
│       └── state-machine.md        # Explicit state modeling & transition constraints
├── aletheia/                       # Aletheia reconnaissance, audit & academic review
│   ├── academic/
│   │   └── literature-review.md    # Cross-referencing citations & rigorous claim checks
│   └── inspection/
│       ├── verification-and-evidence.md # Claims to assertions, decisive checks, graded evidence
│       ├── code-review-checklist.md # Requirement-first review, confirmed and ranked findings
│       ├── test-adequacy-review.md # Mutations decide whether tests would catch regressions
│       ├── reproduction-harness.md # One deterministic command that fails on the reported symptom
│       ├── codebase-recon.md       # Run the commands, map modules, hotspots and risks
│       ├── security-review.md      # Trust boundaries, sources to sinks, confirmed findings
│       └── visual-qa.md            # State and viewport matrix in a real browser
└── public/                         # Public cross-cutting utility SOPs
    ├── skill-internalization.md     # Create, adapt and verify a skill
    ├── extend-logox.reference.md    # Current workspace recipes
    ├── grill.reference.md           # Socratic interview on explicit request
    ├── team.reference.md            # Complementary roles and models
    ├── ops/
    │   └── setup-team.reference.md  # Build or revise model preferences
    └── browser-screenshot.md       # Playwright MCP interaction and screenshot procedure
```

---

## 2. Navigation Protocol

1. **Step 1: Path Navigation**:
   - Identify your role and domain. For example, if Kalon needs colour rules: `skills/kalon/craft/`.
   - Use Skill search to discover the files visible to you across package, user and project roots.
2. **Step 2: On-Demand Read**:
   - Once the target SOP is identified, call `Read` on that specific `.md` file path.
   - Do NOT load multiple unrelated SOPs into context at once.
3. **Step 3: Execute Checkpoints**:
   - Follow the numbered checkpoints in the SOP to ensure systematic, disciplined delivery.

---

## 3. Knowledge Promotion

- **Temporary Quirks & Scratchpad**: When encountering new environment quirks or temporary bash recipes during a task, first record them in the project bulletin board (`.logox/bulletin.md`) or session scratchpad.
- **Formal Skill Promotion**: Load `skill-internalization` to choose a scope. A local procedure does not become a product default automatically. Product work belongs in the repository, not the installed package or the user's home.
