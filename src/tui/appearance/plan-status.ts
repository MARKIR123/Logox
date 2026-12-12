import type {NodeStatus} from '../../runtime/plan.js';
import {palette} from './theme.js';
import {faintColor} from './colors.js';

/**
 * How a plan node's status reads wherever a person sees it (the timeline Plan card, the sidebar Plan tab, the Programme and task pages): one glyph, one colour
 * and one word per status. Only an accepted node is a green `✓`; work that ended without acceptance is `◉` "awaiting review", never a check mark.
 */
export const PLAN_GLYPHS: Readonly<Record<NodeStatus, string>> = {pending: '○', ready: '◌', running: '●', waiting: '◐', done: '◉', accepted: '✓', failed: '✗', interrupted: '⊘', abandoned: '–'};

/** The status word a row shows after the owner (none for a node that has not started or is accepted). */
export const PLAN_STATUS_NOTE: Readonly<Partial<Record<NodeStatus, string>>> = {running: 'working', waiting: 'waiting', done: 'awaiting review', failed: 'failed', interrupted: 'interrupted', abandoned: 'dropped'};

export function planStatusColor(status: NodeStatus): string {
  switch (status) {
    case 'accepted': return palette.success;
    case 'done':
    case 'ready': return palette.fg;
    case 'running': return palette.accent;
    case 'waiting':
    case 'interrupted': return palette.warning;
    case 'failed': return palette.error;
    case 'abandoned': return faintColor();
    default: return palette.muted;
  }
}
