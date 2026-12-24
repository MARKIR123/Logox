/** The dock, conversation and page shells with fixed facts. Each goes through the seam its production host uses, so the Gallery draws the style in use. */
import type {ReactNode} from 'react';
import {Box, Text} from 'ink';
import {familyPart} from '../appearance/family.js';
import {ownerColor, type ActorStyles} from '../appearance/actor-style.js';
import {palette} from '../appearance/theme.js';
import {planGroupHeader} from '../components/group-header.js';
import {planOptionRow} from '../components/option-row.js';
import {ruleInset} from '../input/composer-fade.js';
import {DraftLine} from '../input/draft-line.js';
import {inputViewport, layoutInput} from '../input/editor.js';
import {editorShell} from '../input/editor-shell.js';
import {dockShell, startShell} from '../input/dock-shell.js';
import {pendingLayout, type PendingEntry} from '../input/pending-list.js';
import {questionShell} from '../interactions/production-question.js';
import {approvalSheet} from '../interactions/approval-shell.js';
import {approvalModel} from '../interactions/approval-view.js';
import {pushApproval} from '../interactions/approval-stage.js';
import {questionFacts} from '../interactions/question-shell.js';
import {fitRow} from '../panels/theme-sample.js';
import {SideLine} from '../panels/plan-sidebar-view.js';
import {recollectionNote} from '../retro/recollection.js';
import {pushExchangeBlock} from '../retro/block.js';
import {pageRows} from '../retro/page.js';
import type {FooterProjection} from '../status/footer-facts.js';
import type {FooterView} from '../status/footer-shell.js';
import type {SideSegment} from '../terminal/terminal-plane.js';
import {clipEllipsis} from '../terminal/text.js';
import {timelineLook} from '../timeline/look.js';
import {pushPeerMessage} from '../timeline/peer-message.js';
import {presentedSegments, railCell} from '../timeline/row-presentation.js';
import {createBuilder} from '../timeline/scene.js';
import {paintScroller} from '../timeline/scroller.js';
import {SCROLLER_RESERVE, buildScrollerIndex, currentRoundIndex} from '../timeline/scroller-geometry.js';
import {restingLayout} from '../timeline/scroller-lens.js';

interface Area {readonly width: number; readonly height: number; readonly accent: string; readonly state: number}
/** Finished rows, or a live view whose height is already known. */
export type Drawing = {readonly lines: readonly (readonly SideSegment[])[]} | {readonly node: ReactNode; readonly height: number};

/** What a window too small for the shell says instead. */
const plain = (width: number, ...texts: string[]): Drawing => ({lines: texts.map(text => [{text: clipEllipsis(text, width, {collapse: false}), color: palette.fg}])});
const roles = (): ActorStyles => Object.fromEntries([['logox', 'Logox', '◈', 'Director'], ['techne', 'Techne', '⬡', 'Engineer'], ['kalon', 'Kalon', '✧', 'Designer'], ['aletheia', 'Aletheia', '◬', 'Reviewer']]
  .map(([id, name, symbol, title]) => [id!, {name: name!, symbol: symbol!, title: title!, color: ownerColor(id!)}]));

const drafts = [{text: ''}, {text: 'Follow the terminal.'}, {text: 'Keep the theme I picked.', history: {current: 3, total: 12}}, {text: 'Then check a phone.', resting: true, unseen: 3}];
function fullScreen({width, height, accent}: Area): Drawing {
  const shell = editorShell(), geometry = shell.layout(width, height), text = 'Two things before we ship:\n\n1. Check the page on a phone.\n2. Ask Kalon about the morning ground.', draft = {text, cursor: text.length};
  const layout = layoutInput(draft, geometry.columns), start = inputViewport(layout, geometry.bodyHeight).start;
  return {height, node: <shell.View geometry={geometry} title="Compose · Logox" to={{name: 'Logox', symbol: '◈'}} notice="" accent={accent} hover={undefined} canSend empty={false} motion={false} start={start}
    row={layout.cursorRow} total={layout.lines.length} caret={null} lines={bg => layout.lines.slice(start, start + geometry.bodyHeight).map((line, index) => <DraftLine key={index} line={line} selection={undefined} hover={undefined} {...(bg ? {selectionBg: bg} : {})}/>)}/>};
}
function composer({width, height, accent, state}: Area): Drawing {
  if (state === drafts.length) return fullScreen({width, height, accent, state});
  const shell = dockShell().composer, {text, history, resting, unseen}: {text: string; history?: {current: number; total: number}; resting?: boolean; unseen?: number} = drafts[state]!;
  const model = {draft: {text, cursor: text.length}, editable: true, editingCustom: false, canExpand: true, history};
  const layout = shell.layout(model, width, height), jump = ruleInset();
  // The way back floats over the conversation; here it stands above the composer.
  const pill = unseen && shell.floatJump && height >= 5 ? shell.jump(width, undefined, unseen, accent) : undefined, float = pill && shell.floatJump!(pill, 0, accent, false).paint(() => undefined, 0)[0]!;
  if (unseen) jump.sync(count => shell.jump(width, undefined, count, accent), {unseen} as Parameters<typeof jump.sync>[1]);
  const above = float ? <Box height={2} flexShrink={0}><Text>{' '.repeat(pill!.x)}</Text><SideLine line={float}/></Box> : null;
  return {height: (float ? 2 : 0) + layout.before + layout.inputHeight + layout.after, node: <>{above}<shell.View model={model} layout={layout} view={inputViewport(layout.inputLayout, layout.inputHeight)}
    choiceSummary="" accent={accent} active={!resting} motion={false} imageHover={undefined} expandHovered={false} paintedColor={{current: ''}} perchX={undefined}
    jump={jump} jumpHovered={false} echoes={shell.echoes(width, accent, 'echoes', false)} echoesHovered={false}/></>};
}

const report = (id: string, from: string, kind: 'report' | 'message', title: string, body: string): PendingEntry =>
  ({kind: 'mailbox', id, time: 1, item: {id, from, ownerId: 'logox', kind, title, entries: [{body}]}} as unknown as PendingEntry);
const held: readonly PendingEntry[] = [
  report('report', 'techne', 'report', 'Theme detection works', 'Detection works here.\n\nOver SSH the terminal never answers.'),
  report('note', 'kalon', 'message', 'Palette choices', 'Warm ground, cold sky.'),
  {kind: 'queued', id: 'queued', time: 3, ownerId: 'logox', text: 'Then check the page on a phone.', restored: false},
];
function inbox({width, height, accent, state}: Area): Drawing {
  if (height < 3 || width < 18) return plain(width, state ? 'Report open' : 'Inbox: 2');
  const open = new Set(state ? ['report'] : []);
  const list = pendingLayout({entries: held, width, roles: roles(), currentView: 'logox', hover: null, windowColor: accent, status: 'waiting for you to send',
    summaries: new Map([['report', {uses: 6, elapsed: 97_000}]]), open}, height - 1, height - 1, 0, state ? 'report' : undefined, dockShell().inbox);
  const {tray} = dockShell();
  return {lines: tray ? tray(list.window.shown, {y: 0, width, height: list.window.shown.length + 1, head: 1, accent, flash: false}).paint(() => undefined, 0) : list.window.shown.map(line => line.segments)};
}

const commands = [['/help', 'Commands and keys'], ['/model', 'Choose the model for this session'], ['/skills', 'Browse and manage team skills'], ['/settings', 'Theme, conversation and runtime'],
  ['/resume', 'Continue an earlier session'], ['/usage', 'Tokens and cost'], ['/theme', 'Change how Logox looks']]
  .map(([label, description]) => ({label: label!, description: description!, replacement: label!, start: 0, end: 1, kind: 'command' as const, execute: true}));
function menu({width, height, accent}: Area): Drawing {
  const layer = dockShell().menu?.({items: commands, selected: 1, query: '/'}, {width, height, accent});
  return layer ? {lines: layer.paint(() => undefined, undefined)} : plain(width, ...commands.map((item, i) => `${i === 1 ? '❯' : ' '} ${item.label}  ${item.description}`));
}

function status({width, height, accent, state}: Area): Drawing {
  const needs = state === 2, tokens = state === 1 ? 182_000 : 48_000;
  if (width < 40) return plain(width, ['Ready · 24%', 'Full · 91%', 'Kalon asks'][state]!);
  const footer = dockShell().footer, rows = Math.min(2, height);
  const data = {facts: {status: {ownerId: 'logox', name: 'Logox', symbol: '◈', model: {provider: 'openai', model: 'gpt-6.3-astra'}, effort: 'high', permission: 'auto',
    context: {tokens, window: 200_000, high: 160_000}, state: 'Ready', usage: {window: {input: 20_000, output: 3000, cached: 160_000}, session: {input: 1, output: 1, cached: 1}}},
  hasStatus: true, now: 0, currentView: 'logox', own: false, demoScene: false, fallback: undefined, pending: 0, notice: '', noticeTone: 'info', persistent: [], closing: false,
  newlineEnter: false, actors: needs ? [{id: 'ask', ownerId: 'kalon', state: 'question'}] : [], actorDetail: () => ({}), jobs: [], running: 0, runningJobs: undefined},
  appearance: {decoration: undefined, layout: undefined, themeVersion: 0}} as unknown as FooterProjection;
  const view: FooterView = {width, footerHeight: rows, roles: roles(), windowColor: accent, hoveredPill: null, hoveredWidget: null, hoveredNotice: null, menuHeight: 0, queuedHere: 0, theaterHover: undefined};
  const pills = footer.pills(data, view);
  return {height: rows, node: footer.plan(data, view, pills, footer.status(data, view, pills)).bar};
}

const findings = 'Detection works here. Over SSH the terminal never answers.';
function exchange({width, height, accent, state}: Area): Drawing {
  const open = state === 1;
  if (height < 4 || width < 24) return plain(width, open ? 'Report: ' + findings : 'Report ready');
  const builder = createBuilder(width, null, roles(), accent);
  if (timelineLook().grouped) pushExchangeBlock(builder, {id: 'detect', with: 'techne', from: 'logox', title: 'Detect light or dark',
    brief: 'Ask the terminal whether it is light or dark.', briefClock: '10:03', open,
    ledger: [{id: 'found', who: 'techne', turn: true, label: 'Worked for 15m 02s · 10:18', gist: 'Works here, silent over SSH', titled: true, body: findings}]}, roles());
  else pushPeerMessage(builder, {id: 'detect', from: 'techne', roles: roles(), tags: ['report'], compact: true, summary: 'Detect light or dark', body: findings, expanded: open});
  return {lines: rowsOf(builder, width)};
}
function rowsOf(builder: ReturnType<typeof createBuilder>, width: number) {
  return builder.rows.map((row, index) => {
    const rail = row.gutterCols > 0 ? [{...railCell(row), ...(row.band?.rail ? {bg: row.band.color} : {})}] : [];
    return fitRow([...rail, ...presentedSegments(row, index, null)].map(({bg, color, ...piece}) => {
      const ground = bg ?? row.bg;
      return {...piece, color: color ?? palette.fg, ...(ground ? {bg: ground} : {})};
    }), width);
  });
}

const theme = {header: 'Theme setting', question: 'When a terminal does not say whether it is light or dark, what should Logox do?', options: [
  {label: 'Stay dark', description: 'Give up after one second.'}, {label: 'Follow the clock', description: 'Light by day, dark at night.'}, {label: 'Ask once', description: 'Remember the answer.'}]};
const tabs = [{header: 'Theme setting', answered: true}, {header: 'Palettes', answered: false}];
function question({width, height, accent, state}: Area): Drawing {
  if (height < 4 || width < 24) return plain(width, ['Theme setting', 'Palettes', 'Review'][state]!);
  const asked = state === 1 ? {...theme, header: 'Palettes', question: 'Which palettes should ship first?', multiSelect: true} : theme;
  const facts = questionFacts({question: asked, position: state === 2 ? 2 : state + 1, total: 2, cursor: 0, draft: {selected: state === 2 ? 2 : 1, checked: [0, 2], text: '', error: ''},
    ...(state ? {tabs} : {}), ...(state === 2 ? {review: [{header: 'Theme setting', question: theme.question, answer: 'Stay dark'}, {header: 'Palettes', question: 'Which palettes?', answer: undefined}]} : {})});
  const layout = questionShell()(facts, {width, height, motion: false, windowColor: accent});
  return layout.paint ? {lines: layout.paint(() => undefined)} : {height: layout.height, node: layout.content};
}

const permission: Parameters<typeof approvalModel>[0] = {requestId: 'sample', sessionId: 'sample', activityId: 'sample', ownerId: 'techne', kind: 'permission', status: 'pending', title: 'Install packages', tool: 'Shell',
  reason: 'Changes files in the project', mode: 'default', arguments: {command: 'npm ci --ignore-scripts', description: 'Install packages'}, suggestion: {tool: 'Shell', pattern: 'npm ci', label: 'npm ci *'}};
function approval({width, height, accent, state}: Area): Drawing {
  const noting = state === 2, text = noting ? 'Use the lockfile we have' : '', selected = noting ? 3 : 0;
  const layout = approvalSheet()?.({model: approvalModel(permission, 'Techne'), actorName: 'Techne', selected, noting, text, cursor: text.length, error: '', focused: state !== 1, shortcuts: state === 0}, {width, height, windowColor: accent});
  if (layout?.paint) return {lines: layout.paint(() => undefined)};
  if (height < 4 || width < 24) return plain(width, ['Allow?', 'Waiting', 'Deny: why?'][state]!);
  const builder = createBuilder(width, null, roles(), accent);
  pushApproval(builder, permission, {questionIndex: 0, selected, text, error: '', noting}, {actorName: 'Techne', owner: 'techne', roles: roles(), rail: accent, accent, shortcuts: state === 0});
  // Too tall for a sample: the choices and their keys matter more than the title.
  return {lines: rowsOf(builder, width).filter((_, index, all) => index >= all.length - 1 - height && index < all.length - 1)};
}

const sessions = [['Chart labels in narrow windows', 'Techne is still on it', '12m ago'], ['Settings page theme preview', 'Finished', '3h ago']]
  .map(([title, progress, when], i) => ({sessionId: 'sample-' + i, title: title!, status: progress!, when: when!}));
const starts = [{info: ['openai/gpt-6.3-astra · Type /help'], version: '0.9.2', recent: []}, {info: ['openai/gpt-6.3-astra · Type /help'], version: '0.9.2', recent: sessions}];
function start({width, height, state}: Area): Drawing {
  // Short pages have room for the sessions only under the small name, which the start page keeps below 76 columns.
  const frame = height >= 14 ? startShell()?.(starts[state]!, {width: height < 20 ? Math.min(75, width) : width, height, pointer: null, now: 0, motion: false}) : undefined;
  return frame ? {lines: frame.lines} : plain(width, ...(state ? ['Recent sessions', ...sessions.map(item => `${item.title}  ${item.when}`)] : ['New session', 'Press / for commands']));
}

const glass = familyPart((rows: SideSegment[][], _width: number, _height: number, _y: number): SideSegment[][] => rows, pageRows);
function page({width, height, accent, state}: Area): Drawing {
  if (state === 1) {
    const note = recollectionNote({kind: 'skill', item: {id: 'turn-wheels', name: 'turn-wheels-in-place', scope: 'project', actor: 'kalon', description: 'Use when a wheel in a drawing must turn around its own centre.',
      body: '1. Give every turning part its own group.\n2. Watch one full turn: the hub **stays where it is**.', filePath: 'skills/kalon/motion/turn-wheels-in-place/SKILL.md', learnedAt: '2026-12-24', uses: 1, unread: false}},
    {columns: width, height, scroll: 0, selected: 0, windowColor: accent, pointer: null});
    return {lines: glass()(note.rows.map(row => [...row]), width, note.rows.length, 0)};
  }
  const option = (index: number) => ({width, focused: index === 0, windowColor: accent});
  const rows: SideSegment[][] = [
    planGroupHeader({label: 'Appearance', count: 3, width, active: true, windowColor: accent}).segments,
    planOptionRow({...option(0), label: 'Motion', control: {kind: 'toggle', checked: true}}).segments,
    planOptionRow({...option(1), label: 'Speed', control: {kind: 'step', value: 'Fast'}}).segments,
    planOptionRow({...option(2), label: 'Name', control: {kind: 'text', value: 'Lin', editing: false}}).segments,
    [], [{text: 'Changes apply at once.', color: palette.muted}],
  ].slice(0, height);
  return {lines: glass()(rows, width, rows.length, 0)};
}

function scroller({width, height, accent, state}: Area): Drawing {
  if (width < 30 || height < 5) return plain(width, ['Round 4', 'Round 2 of 5', 'Round 20 of 40'][state]!);
  const count = state === 2 ? 40 : 5, each = 24, scrollerX = width - SCROLLER_RESERVE, rows = Math.min(height, 12);
  const index = buildScrollerIndex(Array.from({length: count}, (_, at) => ({index: at, startRow: at * each, endRow: at * each + each - 1, headerMessageId: 'round-' + at,
    prompt: ['Follow the terminal.', 'Keep the theme I picked.', 'Check a phone.'][at % 3]!, durationMs: 72_000})), count * each);
  const start = Math.round(index.totalRows * 0.6), current = currentRoundIndex(index, start, each);
  const track = restingLayout(index, rows, current);
  const hoverY = state === 0 ? null : track.roundToRow(state === 1 ? 1 : 19) ?? null;
  const {lines, overlay} = paintScroller({index, start, height: rows, viewportHeight: each, width: SCROLLER_RESERVE, scrollerX, level: state ? 1 : 0, hoverY, windowColor: accent});
  // The resting thumb can be entirely background colour. Give it a visible round even in a plain-text frame.
  return {lines: lines.map((line, y) => {
    if (!overlay && y === track.roundToRow(current)) return [{text: `Round ${current + 1} / ${count}`.padEnd(scrollerX), color: palette.muted}, ...line];
    const card = overlay?.lines[y - overlay.y];
    return card ? [{text: ' '.repeat(overlay!.x)}, ...card, {text: ' '.repeat(Math.max(0, scrollerX - overlay!.x - overlay!.width))}, ...line] : [{text: ' '.repeat(scrollerX)}, ...line];
  })};
}

export const shellSpecimens: Readonly<Record<string, (area: Area) => Drawing>> = {Composer: composer, Inbox: inbox, Menu: menu, Status: status, Exchange: exchange, Question: question, Approval: approval, Start: start, Page: page, Scroller: scroller};
