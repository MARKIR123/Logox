---
name: visual-qa
description: "Use when verifying a rendered interface: layout, states and real interactions in a browser (Playwright MCP) before frontend work is accepted"
actors: [aletheia]
---

# Visual QA

Iron law: verify the assembled product in a real browser, in every state that matters, by doing what a user does. A screenshot of the initial state proves only the initial state.

## 1. Plan the matrix
From the request and the change, list:
- **Viewports**: at least mobile (~390 × 844) and desktop (~1440 × 900); add the project's breakpoints.
- **Themes and settings**: light/dark, reduced motion, zoom 200 % if text-heavy.
- **States**: default, hover, focus-visible, active, disabled, loading, empty, error, overflow (long text, many items), success.
- **Flows**: the user journeys the change touches, step by step.
Write it as a table before opening the browser.

## 2. Operate the real page
Follow `browser-screenshot` for the Playwright session: one page session, the assembled artifact (served as the project serves it), not a test harness. Clear console, then perform each flow with real clicks, typing and keyboard navigation (Tab order, Enter/Space, Escape).

## 3. Check each cell
- Layout: clipping, overflow, overlap, alignment, unexpected wrapping, scrollbars, layer order (menus above content, modals trap focus).
- Text: truncation, CJK and long words, contrast (measure if doubtful).
- Interaction: the visible result of each action, focus moves sensibly, nothing happens twice.
- Console and network: errors, failed requests, warnings introduced by the change.
- Motion: observed motion versus exact timing; do not claim durations you did not measure.

## 4. Regression sweep
Revisit screens adjacent to the change (shared components, shared CSS) at one viewport; shared styles break far from where they changed.

## 5. Report
The matrix with pass/fail per cell and screenshot paths; each failure with steps to reproduce, expected and actual, and the screenshot. List cells not checked and why. Aletheia reports; it does not edit the product unless asked.

## Failure modes
- Checking only desktop, only light theme, only the happy path.
- Testing a harness or storybook instead of the assembled page.
- Hover-only checks with no keyboard pass.
- Reporting "looks good" without the matrix.
