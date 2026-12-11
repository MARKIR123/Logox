---
name: visual-hierarchy-audit
description: Use when reviewing or improving an existing screen, page or component whose layout feels cluttered, flat, confusing or off, before changing styles
actors: [kalon, aletheia]
---

# Visual Hierarchy Audit

Iron law: every finding names the element, the measured problem and the concrete change. "Feels busy" is not a finding.

## 1. Capture
Screenshot each key state at the real viewport sizes (mobile ~390 px, laptop ~1440 px) at 100 % zoom. Note the screen's primary job and its one primary action.

## 2. Rank what the eye should see
Write the intended reading order: 1 primary (headline or key number or main action), 2-3 secondary, the rest tertiary. Then blur the screenshot (squint test or a 6-8 px blur) and write the order you actually see. Every mismatch is a finding.

## 3. Measure, do not eyeball
- **Size**: type sizes in use; more than 5-6 distinct sizes, or steps under ~1.2× apart, blur the hierarchy.
- **Weight and colour**: count emphasis devices on one screen (bold, colour, size, caps, underline, badges). More than two used for the same level is noise.
- **Spacing**: list the gaps in use; they should come from one scale (4/8-based). Related items sit closer than unrelated ones (proximity), and section gaps clearly exceed item gaps (at least ~2×).
- **Alignment**: draw the vertical alignment lines; each extra line is a cost. Text aligns to text edges, not to icon or box edges.
- **Contrast**: body text ≥ 4.5:1, large text and UI parts ≥ 3:1 (WCAG AA). Measure, do not guess.
- **Density**: line length 45-80 characters for prose; tables and dashboards may be denser but need row rhythm.
- **Consistency**: the same thing looks the same everywhere (buttons, links, cards, icons, radii).

## 4. Check states and edges
Empty, loading, error, long text, many items, missing images, narrow width, keyboard focus. Hierarchy often collapses in exactly these.

## 5. Prescribe
For each finding: element → problem with numbers → change with values ("card titles 15 → 18 px, weight 600; gap between cards 12 → 24 px"). Order by impact on the primary job. Prefer removing elements over adding emphasis.

## 6. Verify
Apply (or have the owner apply) the changes, re-capture the same states, and repeat step 2: the seen order should now match the intended one.

## Failure modes
- Fixing hierarchy by making the primary bigger and bolder instead of quieting everything else.
- Auditing only the happy-path screenshot.
- Introducing new one-off sizes or colours instead of using the scale.
- Personal taste presented as a defect; tie every finding to the screen's job or a measurable rule.
