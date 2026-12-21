---
name: public-skills-signpost
description: Public shared cross-cutting utility procedures and operational SOPs
categories:
  ops: Model preferences, browser automation and shared operational procedures
---

# Public Skill Taxonomy & Evolution Guidelines

## 1. Domain Boundaries
- `ops/`: Cross-cutting operations accessible by all ensemble actors without explicit borrowing, including deterministic headless screenshotting and environment inspections.

## 2. Dynamic Discovery
Use Skill search by topic and load by exact name. The resolved path may be in the package, user library or project.

## 3. Skill Promotion & Storage
To create or adapt shared procedures, check the actual path returned by Skill load. A personal copy can shadow the installed guide.
1. Follow `skill-internalization` and use `extend-logox` for current paths and examples.
2. Write public skills to `skills/public/` (for core utilities) or `skills/public/<category>/` (for domain operations) in either `~/.logox/skills/public/` (user global) or `.logox/skills/public/` (project private).
