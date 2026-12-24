/** A fixed Retro Modern conversation, drawn by the production row builders: the Gallery's Timeline page, for comparing the two families side by side. */
import {palette} from '../appearance/theme.js';
import {fitRow, type SampleRow} from '../panels/theme-sample.js';
import {presentedSegments, railCell} from '../timeline/row-presentation.js';
import {createBuilder, type RowBuilder, type SceneRow} from '../timeline/scene.js';
import {litCells, litPieces} from '../terminal/plane-light.js';
import {pushExchangeBlock} from './block.js';
import {TimelineLight} from './light.js';
import {taskLedger, type Round} from './ledger.js';
import {pushGap, pushOwnWords, pushReceived, pushSystemNews, pushUserWords} from './rows.js';

/** Minute `min` after ten o'clock today, and a round of work between two of them. */
const at = (min: number): number => new Date().setHours(10, min, 0, 0);
const round = (activityId: string, from: number, to?: number): Round => ({activityId, status: to ? 'completed' : 'running', startedAt: at(from), ...(to ? {finishedAt: at(to)} : {})});

const items: readonly ((builder: RowBuilder) => void)[] = [
  b => pushUserWords(b, {id: 'u1', text: 'Let the theme follow my terminal, light or dark.', clock: '10:02'}),
  b => pushOwnWords(b, {id: 'o1', owner: 'logox', text: 'I split this in three: finding out, the colours, and a check on real terminals.', clock: '10:03'}),
  b => pushExchangeBlock(b, {id: 'detect', with: 'techne', from: 'logox', title: 'Detect light or dark',
    brief: 'Ask the terminal whether it is light or dark.', briefClock: '10:03', open: false, ledger: taskLedger({with: 'techne', title: 'Detect light or dark', rounds: [round('detect', 3, 18), round('again', 19, 22)], exchanges: [
      {id: 'detect-report', from: 'techne', kind: 'report', text: 'Detection works here. Over SSH the terminal never answers.', time: at(18), task: 'detect', title: 'Works here, silent over SSH'},
      {id: 'detect-rework', from: 'logox', kind: 'rework', text: 'Give up after one second and stay dark.', time: at(19), task: 'again'},
      {id: 'again-report', from: 'techne', kind: 'report', text: 'It gives up after one second now.', time: at(22), task: 'again', title: 'Gives up after one second'}]})}),
  b => pushExchangeBlock(b, {id: 'partner', with: 'kalon', from: 'logox', title: 'Give every dark theme a light partner', brief: 'Pair each dark theme with a light one.', briefClock: '10:03', open: false,
    ledger: taskLedger({with: 'kalon', rounds: [round('partner', 3)], now: {label: 'Reconnecting 2 of 5', tone: 'warning'},
      exchanges: [{id: 'partner-inform', from: 'kalon', kind: 'inform', text: 'Nine of twelve are paired.', time: at(15)}]})}),
  b => pushExchangeBlock(b, {id: 'orca', with: 'Orca', outside: true, from: 'logox', title: 'Does your terminal tell you when it turns dark?',
    brief: 'Does your terminal tell you when it turns dark?', briefClock: '10:04', open: false, ledger: taskLedger({with: 'Orca', outside: true, rounds: [], exchanges: [
      {id: 'orca-codex', from: 'Codex', kind: 'reply', text: 'Yes, at once. Tested on the Mac.', time: at(5)},
      {id: 'orca-gemini', from: 'Gemini', kind: 'reply', text: 'Not here. I only see it after a restart.', time: at(7)}]})}),
  b => pushSystemNews(b, {id: 's1', label: 'Shell', text: 'npm run build finished', clock: '10:12'}),
  b => pushUserWords(b, {id: 'u2', text: 'If I picked a theme by hand, keep it.', clock: '10:14'}),
  b => pushOwnWords(b, {id: 'o2', owner: 'logox', text: 'Yes. A theme you picked by hand always wins. Techne knows.', clock: '10:14'}),
  b => pushReceived(b, {id: 'r1', from: 'techne', title: 'Detect light or dark', clock: '10:18', target: 'detect-report', openFold: 'detect'}),
  b => pushExchangeBlock(b, {id: 'auto', with: 'techne', from: 'logox', title: 'Add Auto to the theme setting', open: true,
    brief: 'Add an Auto choice to the theme setting.\n\nFollow the terminal while Auto is selected.\n\nNever replace a theme picked by hand.',
    briefClock: '10:11', facts: ['2 checks', 'owns src/settings/theme-row.ts'], ledger: taskLedger({with: 'techne', rounds: [round('auto', 11, 16), round('auto2', 17)],
      now: {label: 'Working since 10:17', gist: 'npm test -- theme'}, exchanges: [
        {id: 'auto-logox', from: 'logox', kind: 'inform', text: 'A theme picked by hand always wins.', time: at(14)},
        {id: 'auto-report', from: 'techne', kind: 'report', text: 'Auto is in the list and follows the terminal.', time: at(16), task: 'auto', title: 'Auto is in the list'},
        {id: 'auto-rework', from: 'logox', kind: 'rework', text: 'Say which theme Auto picked, next to its name.', time: at(17), task: 'auto2'}]})}),
  b => pushExchangeBlock(b, {id: 'check', with: 'aletheia', from: 'logox', title: 'Check five terminals, with and without SSH', brief: 'Check five terminals, with and without SSH.', briefClock: '10:03', open: false,
    ledger: taskLedger({with: 'aletheia', rounds: [round('check', 3)], now: {label: 'Needs you', gist: 'Go on without SSH?', tone: 'attention'}, exchanges: []})}),
];

export function retroSampleRows(width: number): readonly SceneRow[] {
  const builder = createBuilder(width, null);
  items.forEach((draw, index) => {
    if (index) pushGap(builder);
    draw(builder);
  });
  return builder.rows;
}

const nobody = {roster: [], actors: {}, events: []};
/** The same rows as the Gallery paints them: the rail cell belongs to a band that claims it, and the page lies in its light at rest. */
export function retroSampleLines(width: number): SampleRow[] {
  const rows = retroSampleRows(width);
  const light = new TimelineLight().over({facts: nobody, owner: 'logox', width}).paint({now: 0, motion: false, rows, height: rows.length, atEnd: false, words: false});
  return rows.map((row, index) => {
    const rail = row.gutterCols > 0 ? [{...railCell(row), ...(row.band?.rail ? {bg: row.band.color} : {})}] : [];
    const pieces = [...rail, ...presentedSegments(row, index, null)].map(piece => ({...piece, color: piece.color ?? palette.fg, bg: piece.bg ?? row.bg ?? palette.bg}));
    const lit = light.rows[index];
    return fitRow(lit ? litPieces(litCells(pieces, lit, 0, width, palette.bg, palette.fg)) : pieces, width, palette.bg);
  });
}
