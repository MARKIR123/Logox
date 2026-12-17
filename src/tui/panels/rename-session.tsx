import {useState} from 'react';
import {Text, useCursor, useInput, usePaste} from 'ink';
import {palette} from '../appearance/theme.js';
import {footerParts, hitFooter, PanelFrame, planPanelFrame} from '../components/panel-frame.js';
import {editTitle, titleDraft, titleLine} from '../input/title-editor.js';
import {useAccent, useMouse, usePointer} from '../terminal/mouse.js';
import {clipEllipsis} from '../terminal/text.js';
import type {PickerProps} from './picker.js';

export function RenameSession({title, current = '', description, error, width, height, y = 0, status, onSelect, onCancel}: PickerProps) {
  const [draft, setDraft] = useState(() => titleDraft(description || current));
  const accent = useAccent(), pointer = usePointer(), saving = status === 'saving';
  const frame = {width, height, top: y, onClose: onCancel};
  const {bodyY, padding, columns} = planPanelFrame(frame);
  const label = '→ New    ';
  const line = titleLine(draft, columns - label.length);
  const next = draft.text.trim().replace(/\s+/g, ' ');
  const issue = !next ? 'Enter a title.' : next === current ? 'Enter a different title.' :
    next.length > 100 ? 'A session title is limited to 100 characters.' : error;
  const confirm = () => {if (!saving && next && next !== current && next.length <= 100) onSelect(next);};
  const footer = saving ? 'Saving…' : 'Enter Confirm · Esc Cancel';
  const parts = footerParts(footer, [{label: 'Enter Confirm', run: confirm}, {label: 'Esc Cancel', run: onCancel}], width, y, height);
  useCursor().setCursorPosition(saving ? undefined : {x: padding + label.length + line.column, y: y + bodyY + 1});
  usePaste(text => {if (!saving) setDraft(value => editTitle(value, text));});
  useInput((input, key) => {
    if (saving || key.eventType === 'release') return;
    if (key.escape) return onCancel();
    if (key.return) return confirm();
    setDraft(value => editTitle(value, input, key));
  });
  useMouse(event => {
    if (event.action === 'press' && event.button === 0) hitFooter(parts, event)?.run?.();
  });
  return <PanelFrame {...frame} title={title} footer={footer} parts={parts} hovered={hitFooter(parts, pointer)} hoverColor={accent}>
    <Text color={palette.muted} wrap="truncate">Current  {clipEllipsis(current, columns - label.length)}</Text>
    <Text color={accent} wrap="truncate">{label}<Text color={line.selected ? palette.selectionFg : palette.fg}
      {...(line.selected ? {backgroundColor: palette.selectionBg} : {})}>{line.text}</Text></Text>
    <Text color={error ? palette.error : palette.muted} wrap="truncate">{issue || ' '}</Text>
  </PanelFrame>;
}
