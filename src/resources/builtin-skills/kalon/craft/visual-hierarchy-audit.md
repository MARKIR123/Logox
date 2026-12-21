---
name: visual-hierarchy-audit
description: Review visual hierarchy when a view feels cluttered or misleading, or similar states call for different decisions.
actors: [kalon, aletheia]
---

# Visual hierarchy audit

## Read before measuring
Inspect the whole view at its intended size with plausible content, before zooming into a component. Where does your eye land, what seems grouped, and what would you do next? Compare with the job. A directory may need equally scannable peers; forcing a hero can make comparison harder.

## Find a consequential difference
Hold content and viewport constant; change one fact that should affect the reading or next action. Check every status and offered action against the supplied facts or handler. Leave unknowns blank or label them; do not invent values to fill a column. Hide the fixture names. Point to the visible evidence for each answer. Also try one change that should *not* redirect attention.

Example: after submitting an order, compare “payment failed” with “payment accepted, receipt unavailable”. If both say “Failed · Retry”, even perfect contrast invites a second charge. When acceptance is confirmed, keep it visible and offer a receipt retry only if supported. If acceptance is unknown, show uncertainty rather than inventing success. A longer order reference should not displace the outcome. For static art, compare the intended focal point against a competing detail at final size instead.

## Test a cause
- Temporarily mute competing emphasis, move a label closer to its value or align comparable values. Change one thing. Does the original misreading still make sense? Check what became harder to find.
- Measure suspected causes: actual gaps within and between groups, clipping, line breaks, or contrast against the rendered background. For WCAG AA check normal text at 4.5:1, large text and required non-text UI cues at 3:1 where applicable. Counts of fonts, colours or borders alone are not defects.

## Decide
Rank by consequence. Give the state, exact element, visible cue, likely interpretation and smallest remedy. Distinguish a predicted mistake from one observed in use. For review only, propose a check; for an authorized fix, rerun the pair and the unaffected case, including interaction if behaviour matters. If both readings are clear and the difference is taste, say so and leave it alone.
