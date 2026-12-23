import {Box, Text} from 'ink';
import type {SettingsItem} from '../../runtime/command-surface.js';
import {palette} from '../../config/theme-palette.js';
import {SettingsPage, initialSettingsView} from '../panels/settings-page.js';
import {encodeSegs, settingsLayout} from '../panels/settings-layout.js';
import {paneTiers} from '../components/split-pane.js';
import {useAccent} from '../terminal/mouse.js';

const items: readonly SettingsItem[] = [
  {key: 'sampleMotion', label: 'Motion', group: 'Appearance', kind: 'boolean', value: false, options: [],
    description: 'Hover leaves keyboard focus here.'},
  {key: 'sampleSpeed', label: 'Speed', group: 'Appearance', kind: 'select', value: 'Fast', options: ['Slow', 'Fast'],
    description: 'Controls how fast the sample moves.'},
];
const start = (pending: boolean) => pending ? {drafts: {sampleMotion: true}, confirming: true} : initialSettingsView;
type Size = {width: number; height: number; pending?: boolean};
export type PracticeResult = 'saved' | 'discarded' | 'closed';

/** No preferences, live preview or persistence handlers. The real page owns every input. */
export function SettingsPractice({width, height, pending = false, onFinish}: Size & {onFinish(result: PracticeResult): void}) {
  const accent = useAccent();
  const hint = width < paneTiers.compactColumns ? `Needs ${paneTiers.compactColumns} cols` : 'No settings saved';
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    <Text wrap="truncate"><Text bold color={accent}> Practice</Text><Text color={palette.muted}> · {hint}</Text></Text>
    <SettingsPage items={items} pages={[]} initial={start(pending)} width={width} height={Math.max(1, height - 1)} y={1}
      onSave={() => onFinish('saved')} onDiscard={confirmed => onFinish(confirmed ? 'discarded' : 'closed')}
      onOpenPage={() => {}} onCloseSub={() => {}}/>
  </Box>;
}

/** A layout excerpt, not a second focus owner alongside the gallery. */
export function SettingsPreview({width, height, pending = false}: Size) {
  const hoverColor = useAccent();
  const plan = settingsLayout({items, pages: [], view: {...initialSettingsView, ...start(pending)},
    width, height: Math.max(paneTiers.compactRows, height), y: 0, pointer: null, hoverColor});
  if (plan.floor !== undefined) return <Text color={palette.muted} wrap="truncate">{pending ? 'One unsaved change' : 'Hover keeps focus in place'}</Text>;
  const rows = plan.rows.slice(1, Math.max(1, height - Number(pending) + 1)).map(encodeSegs);
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    {pending && <Text color={palette.warning} wrap="truncate">{plan.footer.context}</Text>}
    <Text wrap="truncate">{rows.join('\n')}</Text>
  </Box>;
}
