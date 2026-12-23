import {useEffect, useState} from 'react';
import {Box, Text} from 'ink';
import {activeThemeFamily, palette} from '../../config/theme-palette.js';
import type {Step} from '../../runtime/contracts.js';
import {ownerColor, type ActorStyles} from '../appearance/actor-style.js';
import {pushExchangeBlock} from '../retro/block.js';
import {taskLedger} from '../retro/ledger.js';
import {pushWaiting} from '../retro/rows.js';
import {decorateRow, presentedSegments, railCell} from '../timeline/row-presentation.js';
import {createBuilder, type SceneRow} from '../timeline/scene.js';

/** The rows of the timeline while somebody works, laid by the production builders and lit by the production clock. */
export function workingRows(state: number, width: number, since: number, roles?: ActorStyles): readonly SceneRow[] {
  const color = ownerColor('techne', roles), builder = createBuilder(width, null, roles, color);
  const step = (title: string, name: string, more: Partial<Step>): Step => ({title, state: 'queued', elapsedMs: 0, call: {id: title, name, arguments: '{}'}, ...more});
  if (!state) for (const [title, item] of [
    ['Read src/settings/theme-row.ts', step('Read', 'Read', {state: 'completed', elapsedMs: 400})],
    ['Shell npm run lint', step('Shell', 'Shell', {state: 'failed', elapsedMs: 2000})],
    ['Shell npm test -- theme', step('Shell', 'Shell', {state: 'running', runningSince: since})],
    ['Edit src/settings/theme-row.ts', step('Edit', 'Edit', {state: 'waiting', waiting: 'Awaiting approval'})],
    ['Read docs/themes.md', step('Read', 'Read', {})],
  ] as const) builder.pushOrdinaryCard({id: title, ownerId: 'techne', kind: 'Tool', title, step: item, bodyLines: [], open: false, railColor: color});
  if (state === 1) builder.pushOrdinaryCard({id: 'thinking', ownerId: 'techne', kind: 'Thinking', title: 'Thinking', step: {title: 'Thinking', state: 'running', elapsedMs: 0, runningSince: since}, bodyLines: [], open: false, railColor: color});
  if (state > 1 && activeThemeFamily() !== 'retro-modern') builder.pushProse('classic', 'Classic says this in the header of the turn.', color, 'body', undefined, undefined, palette.muted);
  else if (state === 2) pushExchangeBlock(builder, {id: 'card', with: 'techne', from: 'logox', title: 'Add Auto to the theme setting', brief: 'Add an Auto choice.', briefClock: '10:11', open: false,
    ledger: taskLedger({with: 'techne', rounds: [], exchanges: [], now: {label: 'Working since 10:11', gist: 'Reading how the theme is chosen', live: true}})}, roles);
  else if (state === 3) pushWaiting(builder, 'waiting', 'Waiting on Techne · Add Auto to the theme setting');
  return builder.rows;
}

export function WorkingRows({width, height, state, motion, roles}: {width: number; height: number; state: number; motion: boolean; roles: ActorStyles}) {
  const [since] = useState(Date.now), [now, setNow] = useState(since);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), motion ? 100 : 1000);
    return () => clearInterval(timer);
  }, [motion]);
  return <Box flexDirection="column">{workingRows(state, width, since, roles).slice(0, height).map((raw, index) => {
    const row = decorateRow(raw, now, motion);
    return <Text key={index} wrap="truncate">{[...row.gutterCols ? [railCell(row)] : [], ...presentedSegments(row, index, null)].map((piece, at) =>
      <Text key={at} color={piece.color ?? palette.fg} bold={!!piece.bold}>{piece.text}</Text>)}</Text>;
  })}</Box>;
}
