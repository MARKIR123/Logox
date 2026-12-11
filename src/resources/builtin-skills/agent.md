# LOGOX Skill Directory Signpost

Welcome to the LOGOX Semantic Skill Library. This directory is organized hierarchically as **Path as Prompt / Semantic Signposts**.
You do NOT need to read all skills into memory. Use directory paths to locate the exact domain knowledge and read only the target SOP file.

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
│       ├── codebase-refactor.md    # Architecture decoupling & safe refactoring
│       ├── deep-research.md        # Multi-source fact investigation & synthesis
│       └── craft-actor.md          # Recruit a team member with the user (question pages)
├── kalon/                          # Kalon frontend design, styles, motion & icons
│   ├── craft/
│   │   ├── design-brief-and-direction.md # Brief, domain materials, one committed direction
│   │   ├── visual-hierarchy-audit.md # Measured hierarchy, spacing, alignment and contrast fixes
│   │   ├── palette-construction.md # OKLCH ramps, colour roles, dark theme, contrast checks
│   │   └── typography-system.md    # Families, scale, roles, CJK and terminal text
│   ├── styles/
│   │   ├── swiss-minimal.md        # Grid, type and white space; no decoration
│   │   ├── flat.md                 # Solid colour shapes, no depth effects
│   │   ├── material-3.md           # Colour roles, tonal elevation, shape and motion tokens
│   │   ├── glassmorphism.md        # Translucent blurred layers over vivid backdrops
│   │   └── neo-brutalism.md        # Thick outlines, hard shadows, flat saturated colour
│   ├── motion/
│   │   ├── motion-principles.md    # Project motion stack, durations, easing, reduced motion
│   │   └── micro-interactions.md   # Control state matrix and feedback patterns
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
│   │   └── defensive-coding.md     # Boundary unwinding, error handling & zero-leakage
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
│       ├── repo-audit.md           # Deep codebase topology & technical debt radar
│       └── visual-qa.md            # Browser visual and interaction verification
└── public/                         # Public cross-cutting utility SOPs
    └── browser-screenshot.md       # Playwright MCP interaction and screenshot procedure
```

---

## 2. Navigation Protocol

1. **Step 1: Path Navigation**:
   - Identify your role and domain. For example, if Kalon needs colour rules: `skills/kalon/craft/`.
   - If unsure which file exists in a domain, use `Glob("skills/<role>/**/*")` to list available file signposts.
2. **Step 2: On-Demand Read**:
   - Once the target SOP is identified, call `Read` on that specific `.md` file path.
   - Do NOT load multiple unrelated SOPs into context at once.
3. **Step 3: Execute Checkpoints**:
   - Follow the numbered checkpoints in the SOP to ensure systematic, disciplined delivery.

---

## 3. Knowledge Promotion

- **Temporary Quirks & Scratchpad**: When encountering new environment quirks or temporary bash recipes during a task, first record them in the project bulletin board (`.logox/bulletin.md`) or session scratchpad.
- **Formal Skill Promotion**: Once an operational procedure proves stable and reusable across multiple tasks, distill it into a structured Markdown SOP under `skills/<domain>/<name>.md` to permanently expand the ensemble's library.
