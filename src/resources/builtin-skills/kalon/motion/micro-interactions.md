---
name: micro-interactions
description: "Use when designing or polishing the small feedback of controls: hover, press, focus, toggles, form validation, copy and save confirmations, drag handles"
actors: [kalon, techne]
---

# Micro-Interactions

Iron law: every interactive element answers within 100 ms in a way the user can perceive, and every state has a designed look.

## 1. Inventory the states
For each control list: default, hover (pointer only), focus-visible (keyboard), pressed/active, selected/on, disabled, loading, success, error. A missing state is a finding. Build them as one state matrix and screenshot it.

## 2. Anatomy of one interaction
Trigger (user action or system event) → rule (what changes) → feedback (what the user sees, hears or feels) → loop/mode (what happens on repeat or over time). Write it down for non-trivial ones (copy button, multi-step toggle, drag).

## 3. Feedback patterns
- **Hover**: subtle change of background or underline, 100-150 ms; never move layout. Do not rely on hover for information (touch has none).
- **Press**: immediate (0-60 ms) scale 0.97-0.98 or shade darker; release returns quickly.
- **Focus-visible**: a clear ring (2-3 px, offset 2 px, 3:1 contrast against both the control and the background); shown for keyboard, not for mouse clicks.
- **Toggle**: thumb moves with a spring or standard ease ~150-200 ms; colour change accompanies, label or icon confirms the state.
- **Validation**: validate on blur or submit, not on every keystroke for a field still being typed; inline message under the field with icon and text; success is quiet.
- **Async action**: button shows progress in place (spinner or label change) after ~300 ms, keeps its width, disables repeat clicks, then confirms ("Saved") for 1.5-2 s or reverts with an error.
- **Copy**: swap the icon to a check for ~1.5 s and announce via a polite live region.
- **Drag**: lift (shadow or scale 1.02) on grab, placeholder where it will drop, settle animation on drop.

## 4. Consistency
Same control, same response everywhere: one press scale, one hover tint rule, one focus ring, shared duration tokens (see `motion-principles`). Match the project's existing hover and focus conventions before inventing new ones.

## 5. Accessibility
Feedback never relies on colour or motion alone; announce async results to screen readers (`aria-live="polite"`, `aria-busy`); respect reduced motion (keep colour and opacity, drop scale and bounce); disabled controls explain why when possible (tooltip or helper text).

## 6. Verify
Drive each control with mouse, keyboard and touch emulation in the browser; screenshot every state of the matrix; record a short trace for timing-critical ones. A screenshot of the default state alone proves nothing about interaction.

## Failure modes
- Hover effects that shift layout or reveal essential information.
- Focus rings removed for looks.
- Spinners that flash for 50 ms on fast responses (add a short delay before showing).
- Success toasts for actions whose result is already visible.
