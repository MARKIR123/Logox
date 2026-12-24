import {markGroups} from '../tui/appearance/marks.js';
import {themeColorKeys} from '../config/theme-palette.js';

/** Shared by local command routing, the panel and the offline renderer. No Ink in command dispatch. */
export const galleryTabs = ['Components', 'Colors', 'Marks', 'Motion', 'Timeline', 'Patterns', 'Composition'] as const;
export const componentStates = [
  {name: 'Settings', states: ['Off', 'On', 'Step', 'Editing']},
  {name: 'Activity', states: ['Weekdays', 'Weekend', 'Burst']},
  {name: 'Context', states: ['Roomy', 'Near limit', 'Full']},
  {name: 'Modules', states: ['Top', 'Middle', 'Bottom']},
  {name: 'Cards', states: ['Read', 'Edit', 'Shell']},
  {name: 'Composer', states: ['Empty', 'Typing', 'History', 'Resting', 'Full screen']},
  {name: 'Inbox', states: ['Closed', 'Open']},
  {name: 'Menu', states: ['Commands']},
  {name: 'Status', states: ['Ready', 'Near limit', 'Needs you']},
  {name: 'Exchange', states: ['Closed', 'Open']},
  {name: 'Question', states: ['One answer', 'Several', 'Review']},
  {name: 'Approval', states: ['Choosing', 'Waiting', 'Deny note']},
  {name: 'Start', states: ['Fresh', 'Returning']},
  {name: 'Page', states: ['Glass', 'Note']},
  {name: 'Scroller', states: ['Resting', 'Pointed at', 'Many rounds']},
] as const;
export const motionStates = [
  {name: 'Recall', states: ['History', 'Draft', 'Unfocused']},
  {name: 'Tab light', states: ['Team', 'Assets', 'Evals']},
  {name: 'Activity', states: ['Working', 'Idle']},
  {name: 'Spinners', states: ['Braille', 'Matrix', 'Idle']},
  {name: 'Working', states: ['Tool', 'Thinking', 'Card', 'Waiting']},
] as const;

/** One entry a sign, so every sign has an address: `/gallery marks/tools/running`. */
export const markStates = markGroups.map(group => ({name: group.name, states: group.marks.map(entry => entry.name)}));

export const patternStates = [
  {name: 'Settings', states: ['Focus', 'Discard']},
  {name: 'Echoes', states: ['Quote']},
] as const;
export const widths = ['Fit', 'Narrow', 'Tight'] as const;
export const compositions = [{name: 'Theme', states: widths}, {name: 'Cards', states: widths}] as const;

function samples(tab: typeof galleryTabs[number]) {
  switch (tab) {
    case 'Components': return componentStates;
    case 'Marks': return markStates;
    case 'Motion': return motionStates;
    case 'Patterns': return patternStates;
    case 'Composition': return compositions;
    default: return [];
  }
}

const slug = (value: string) => value.toLowerCase().replaceAll(' ', '-');
export function galleryPath(section: number, index: number, variant: number): string {
  const tab = galleryTabs[section]!;
  // Point at the token, not its page number: pagination changes with the viewport.
  if (tab === 'Colors') return `colors/${themeColorKeys[index]!}`;
  if (tab === 'Timeline') return index ? `timeline/row-${index + 1}` : 'timeline';
  const item = samples(tab)[index]!;
  return `${slug(tab)}/${slug(item.name)}/${slug(item.states[variant]!)}`;
}

export function galleryAddresses(): string[] {
  return galleryTabs.flatMap((tab, section) => {
    if (tab === 'Colors') return themeColorKeys.map((_, i) => galleryPath(section, i, 0));
    if (tab === 'Timeline') return ['timeline'];
    return samples(tab).flatMap((item, i) =>
      item.states.map((_, variant) => galleryPath(section, i, variant)));
  });
}

export function galleryPosition(input: string) {
  const [tab, sample, state, ...rest] = (input.trim().toLowerCase() || 'components').split('/');
  const section = galleryTabs.findIndex(label => slug(label) === tab);
  if (section < 0 || rest.length || sample === '' || state === '') return;
  if (tab === 'colors') {
    const index = sample ? themeColorKeys.findIndex(key => key.toLowerCase() === sample) : 0;
    if (!state && index >= 0) return {section, index, variant: 0};
  } else if (tab === 'timeline') {
    if (!state && (!sample || /^row-[1-9]\d{0,2}$/.test(sample))) {
      return {section, index: sample ? Number(sample.slice(4)) - 1 : 0, variant: 0};
    }
  } else {
    const items = samples(galleryTabs[section]!);
    const index = sample ? items.findIndex(item => slug(item.name) === sample) : 0;
    const item = items[index];
    if (!item) return;
    const variant = state ? item.states.findIndex(label => slug(label) === state) : 0;
    if (variant >= 0) return {section, index, variant};
  }
}

export function galleryAddress(input: string): string {
  const pos = galleryPosition(input);
  if (!pos) throw new Error('Unknown gallery address. Try components/settings/editing, colors/accent, motion/tab-light/assets, timeline, patterns or composition.');
  return galleryPath(pos.section, pos.index, pos.variant);
}
