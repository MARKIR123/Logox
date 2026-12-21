---
name: techne-skills-signpost
description: Techne engineering standards, architectural patterns, and execution taxonomy
categories:
  engineering: Root-cause debugging, TDD, safe refactoring, change impact, resource lifecycle, build triage, performance
  patterns: Single-writer concurrency isolation and explicit state machine modeling
---

# Techne Skill Taxonomy & Evolution Guidelines

## 1. Domain Boundaries
- `engineering/`: Test-driven development (red-green-refactor), defensive edge handling, boundary unwinding, and resource leak prevention.
- `patterns/`: Architectural constructs, single-writer state isolation, finite state machines, and clean asynchronous lifecycles.

## 2. Dynamic Discovery
Use Skill search by topic and load by exact name. The resolved path may be in the package, user library or project.

## 3. Skill Promotion & Storage
To internalize new external skills or persist reusable engineering patterns:
1. Load the public skill `skill-internalization`.
2. Write newly internalized skills to the appropriate category directory in either `~/.logox/skills/techne/` (user global) or `.logox/skills/techne/` (project private).
3. If introducing an entirely new category, register it under `categories` in this `agent.md`.
