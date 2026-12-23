import {useState} from 'react';
import {Box, Text, useInput} from 'ink';
import type {LoginFlow, LoginState} from '../../providers/login.js';
import type {AccountView} from '../../providers/account-view.js';
import {pageGround} from '../appearance/page-ground.js';
import {palette} from '../appearance/theme.js';
import {HintText} from '../components/key-hints.js';
import {titleDraft, editTitle, titleLine} from '../input/title-editor.js';
import {useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis, displayWidth as cells} from '../terminal/text.js';

const allActions = ['Set default for new sessions', 'Rename', 'Sign in again', 'Sign out'] as const;
type Page = 'choose' | 'manage' | 'actions' | 'rename' | 'logout';
const clamp = (n: number, count: number) => Math.max(0, Math.min(n, count - 1));
const pad = (s: string, width: number) => s + ' '.repeat(Math.max(0, width - cells(s)));

/** Only the labelled footer action commits. Pointer preview never re-targets Enter. */
export function AccountPanel({flow, state, view, width, height, y}: {
  flow: LoginFlow; state: LoginState; view: AccountView; width: number; height: number; y: number;
}) {
  const {items, selected, defaultId, busy} = view;
  const actions = view.locked ? allActions.slice(0, 2) : allActions;
  const [page, setPage] = useState<Page>('choose');
  const [focus, setFocus] = useState(() => Math.max(0, items.findIndex(item => item.id === selected)));
  const [action, setAction] = useState(0);
  const [draft, setDraft] = useState(() => titleDraft(''));
  const pointer = usePointer();
  const choose = page === 'choose', editing = page === 'rename', confirming = page === 'logout';
  const wide = width >= 76 && !choose && !editing && !confirming;
  const right = page === 'actions', visible = !editing && !confirming;
  const extras = choose ? ['+ Add account', 'Manage accounts …'] : view.locked ? [] : ['Model list …', 'Delete provider …'];
  const count = items.length + extras.length, index = clamp(focus, count), item = items[index];
  const current = items.find(i => i.id === selected);
  const margin = width < 50 ? 1 : 2, inner = Math.max(1, width - 2 * margin);
  const leftWidth = wide ? inner - 33 : inner; // reserve the separator and action column
  const available = Math.max(1, height - 6);
  const first = Math.max(0, Math.min(index - Math.floor(available / 2), count - available));
  const extra = index - items.length;
  const target = item?.label ?? '';
  const shortName = (i: number) => {
    const row = items[i]!;
    return (items.some(other => other.id !== row.id && other.label === row.label) || cells(row.label) > leftWidth - 20 ? '#'+ (i + 1) + ' ' : '') + row.label;
  };
  const name = item ? shortName(index) : '';
  const caption = editing ? 'Rename' : confirming ? 'Sign out?' : choose ? 'This session' : 'Manage accounts';
  const verb = editing ? 'Save' : confirming ? 'Sign out' : right ? ['Set default', 'Rename', 'Sign in', 'Review'][action]!
    : !item ? (extra ? (choose ? 'Manage' : 'Review') : choose ? 'Add' : 'Models') : !choose ? 'Actions'
    : item.needsLogin ? 'Sign in again' : 'Use ' + name;
  const backLabel = choose ? 'Esc Cancel' : 'Esc Back';
  const move = !visible || inner < 48 ? '' : wide ? '↑↓ Move  ←→ Pane  ' : '↑↓ Move  ';
  const forward = clipEllipsis('Enter ' + verb, inner - cells(move + backLabel) - 3);
  const footer = [{text: move}, {text: forward}, {text: '   '}, {text: backLabel}];
  const forwardX = margin + cells(move), backX = forwardX + cells(forward) + 3;
  const over = (x: number, row: number, w: number) => pointer && pointer.y === y + row && pointer.x >= x && pointer.x < x + w;
  const back = () => {
    if (busy) return;
    if (choose) {flow.back(); return;}
    if (editing || confirming) setPage('actions');
    else if (right) setPage('manage');
    else setPage('choose');
  };
  const runAction = (n: number) => {
    if (!item || (view.locked && n >= 2)) return;
    const id = item.id;
    if (n === 0) void flow.accountAction({kind: 'default', id});
    if (n === 1) {setDraft(titleDraft(target)); setPage('rename');}
    if (n === 2) void flow.accountAction({kind: 'reauth', id});
    if (n === 3) setPage('logout');
  };
  const submit = () => {
    if (busy || !count) return;
    if (editing || confirming) {
      if (!item || (editing && (!draft.text.trim() || draft.text.trim().length > 48))) return;
      void flow.accountAction(editing ? {kind: 'rename', id: item.id, label: draft.text} : {kind: 'logout', id: item.id})
        .then(() => {if (!flow.getSnapshot()?.error) setPage(editing ? 'actions' : 'manage');});
    } else if (right) runAction(action);
    else if (item && choose) void flow.accountAction({kind: item.needsLogin ? 'reauth' : 'use', id: item.id});
    else if (item) {setPage('actions'); setAction(0);}
    else if (choose && extra === 1) {setPage('manage'); setFocus(Math.max(0, items.indexOf(current!)));}
    else void flow.accountAction({kind: choose ? 'add' : extra === 0 ? 'models' : 'delete'});
  };
  const moveBy = (step: number) => {
    if (right) setAction(i => clamp(i + step, actions.length));
    else setFocus(i => clamp(i + step, count));
  };
  useInput((input, key) => {
    if (busy || key.eventType === 'release') return;
    if (key.escape) return back();
    if (key.return) return submit();
    if (editing) {setDraft(d => {const next = editTitle(d, input, key); return next.text.length <= 48 ? next : d;}); return;}
    if (!visible || key.ctrl || key.meta) return;
    if (key.upArrow || input === 'w') moveBy(-1);
    if (key.downArrow || input === 's') moveBy(1);
    if (wide && (key.leftArrow || input === 'a')) setPage('manage');
    if (wide && item && (key.rightArrow || input === 'd')) setPage('actions');
  });
  const listShown = visible && (!right || wide), actionsShown = visible && !!item && (wide || right);
  const actionX = wide ? margin + leftWidth + 3 : margin;
  const closeX = margin + inner - 1;
  const actionStart = Math.max(0, action - available + 1);
  useMouse(event => {
    const row = event.y - y, x = event.x;
    if (busy || row < 0 || row >= height) return;
    if (visible && (event.action === 'wheel_up' || event.action === 'wheel_down')) return moveBy(event.action === 'wheel_up' ? -1 : 1);
    if (event.action !== 'press' || event.button !== 0) return;
    if (row === 1 && x === closeX) return flow.cancel();
    if (row === height - 1) {
      if (x >= forwardX && x < forwardX + cells(forward)) submit();
      if (x >= backX && x < backX + cells(backLabel)) back();
      return;
    }
    const at = row - 2;
    if (at < 0 || at >= available) return;
    if (actionsShown && x >= actionX && x < margin + inner && at + actionStart < actions.length) {
      setAction(at + actionStart); setPage('actions'); return;
    }
    if (listShown && x >= margin && x < margin + leftWidth && first + at < count) {
      if (!choose) setPage('manage');
      setFocus(first + at); setAction(0);
    }
  });
  const leftRow = (i: number, row: number) => {
    const account = items[i], focused = index === i && !right;
    const title = account ? shortName(i) : extras[i - items.length];
    if (!title) return ' '.repeat(leftWidth);
    const flags = account ? [account.id === selected ? (leftWidth < 44 ? 'Here' : 'This session') : '', account.id === defaultId ? 'Default' : '', account.needsLogin ? 'Sign in' : ''].filter(Boolean).join(' · ') : '';
    const badge = flags ? '  ' + flags : '';
    const text = pad(clipEllipsis(title, leftWidth - 2 - cells(badge)), leftWidth - 2 - cells(badge));
    const lit = focused || over(margin, row, leftWidth);
    return <Text color={lit ? palette.accent : palette.fg} bold={!!lit}>{focused ? '❯ ' : '  '}{text}<Text color={palette.muted}>{badge}</Text></Text>;
  };
  const editingLine = titleLine(draft, Math.max(1, inner - 3));
  const prompt = confirming ? 'Sign out ' + name + (item?.id === selected ? ' (this session)?' : '?')
    : editing ? 'New name · 1–48 characters' : right ? name : '';
  const tip = busy ? 'Saving…' : state.error || (confirming ? 'Stops use in every linked session.'
    : editing ? 'Enter saves the name for all sessions.' : !choose ? (item ? 'Default affects new sessions only.' : 'Provider settings affect all sessions.')
    : item ? (inner < 52 ? 'May share history with this login.' : 'Future requests may include this session’s history.') : extra ? 'Rename, set a default or sign out.' : 'Sign in without replacing a saved account.');
  const preview = choose && item ? 'Next turn: ' + (current && item !== current ? current.label + ' → ' : '') + name : '';
  return <Box width={width} height={height} overflow="hidden" flexDirection="column" paddingX={margin} {...pageGround()()}>
    <Text color={palette.line}>{'─'.repeat(inner)}</Text>
    <Text bold color={palette.accent}>{pad(clipEllipsis('ChatGPT · ' + caption, inner - 2), inner - 1)}<Text color={over(closeX, 1, 1) ? palette.accent : palette.muted}>×</Text></Text>
    {Array.from({length: available}, (_, at) => {
      const n = at + actionStart, lit = right && n === action || over(actionX, at + 2, wide ? 30 : inner);
      return <Text key={at} wrap="truncate" color={palette.fg}>{listShown && leftRow(first + at, at + 2)}
        {!listShown && (visible ? !actions[n] : at > (editing ? 1 : 0)) && ' '}
        {wide && <Text color={palette.line}> │ </Text>}
        {actionsShown && actions[n] && <Text color={lit ? palette.accent : palette.fg} bold={!!lit}>{right && n === action ? '❯ ' : '  '}{actions[n]}</Text>}
        {!visible && !at && clipEllipsis(prompt, inner)}
        {editing && at === 1 && <Text color={palette.accent}>❯ <Text inverse={editingLine.selected}>{editingLine.text}</Text>▏</Text>}
      </Text>;
    })}
    <Text color={palette.fg}>{clipEllipsis(preview || (right ? name : ''), inner) || ' '}</Text>
    <Text color={state.error ? palette.error : palette.muted}>{clipEllipsis(tip, inner)}</Text>
    <Text> </Text>
    <HintText text="" parts={footer} hovered={over(forwardX, height - 1, cells(forward)) ? footer[1] : over(backX, height - 1, cells(backLabel)) ? footer[3] : undefined} hoverColor={palette.accent}/>
  </Box>;
}
