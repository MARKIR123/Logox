---
name: design-brief-and-direction
description: Use when starting a new interface, page, visual identity or redesign and the request gives intent but no concrete visual direction
actors: [kalon]
---

# Design Brief and Direction

Iron law: commit to one named direction with stated trade-offs before drawing anything. A design that tries to be every style reads as a template.

## 1. Extract the brief
Write five lines, from the request, the project and its existing UI; ask once only for what you cannot infer:
- **Product and primary job**: what the screen helps someone do, in one sentence.
- **Audience and context**: who, on what device, how often, in what mood (rushed operator, curious visitor, expert).
- **Tone**: three adjectives, and one adjective it must not be.
- **Constraints**: brand colours, fonts, component library, framework, accessibility level, dark/light, existing design tokens.
- **Success**: what a viewer should notice or do in the first five seconds.

## 2. Look at the domain, not at templates
List 3-5 materials from the subject's own world: its artefacts, vocabulary, imagery, typography (a cockpit, a field notebook, a recipe card). Distinctive design comes from these, not from the current default look of AI-generated sites.

## 3. Choose a direction
- Pick one style from the `styles/` skills (or a deliberate blend of two, one dominant) and say why it fits the brief and what it costs (density, playfulness, contrast, build effort).
- Name what you will not do: two or three defaults you reject (uniform rounded cards with grey shadows, gradient wash heroes, tracked all-caps eyebrows, accent-colour single word in a headline).
- Spend boldness in one place: one signature element (type, colour, layout move, illustration, motion moment); keep the rest quiet.

## 4. Write the plan before building
A compact plan, reviewed against the brief before any code:
- Palette: 4-6 named hex values with roles (see `palette-construction`).
- Type: families and roles, scale (see `typography-system`).
- Layout: an ASCII wireframe of the key screen with its grid and alignment lines.
- Motion: the one orchestrated moment, if any (see `motion-principles`).
- Principles: three rules that decide later questions ("data before decoration").
Review the plan: which choices would any generic site make? Replace at least one.

## 5. Build a baseline, then judge it
Build the key screen at its real path with real content (no lorem ipsum), screenshot it at normal size, and critique against the brief's success line. Revise the plan, not just the pixels.

## Evidence for the report
The five-line brief, the chosen direction and rejected defaults, the plan, and screenshots of the baseline with what changed after critique.

## Failure modes
- Starting from a component kit's defaults and calling it a direction.
- Mixing three styles evenly.
- Designing with placeholder copy; real text changes hierarchy.
- Decoration that encodes nothing (borders, labels, numbering that carry no information).

Adapted in part from Anthropic's `frontend-design` skill (Apache-2.0).
