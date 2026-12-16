import {hiddenToolUI} from '../../../tui/timeline/tool-ui.js';

// A reservation is a model receipt, not the outcome of the terminal handoff.
export const UI = hiddenToolUI({visibility: 'hidden', title: () => ''}, () => 'Reload');
