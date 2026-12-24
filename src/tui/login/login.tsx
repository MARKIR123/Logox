import {createContext, type ReactElement} from 'react';
import {Box, Text, useInput} from 'ink';
import {AccountPanel} from './account-panel.js';
import {LoginWizardPanel} from './login-wizard.js';
import type {LoginFlow, LoginState} from '../../providers/login.js';
import {pageGround} from '../appearance/page-ground.js';
import type {PanelFloat} from '../interactions/question-panel.js';
import {questionActionAt} from '../interactions/question-shell.js';
import {palette} from '../appearance/theme.js';
import {hoverStyle} from '../appearance/hover.js';
import {pointerOnRow} from '../appearance/selection.js';
import {useMouse, usePointer} from '../terminal/mouse.js';

const CANCEL_LABEL = 'Esc Cancel';
/** Row of the browser sign-in view that carries the cancel control (rule, title, instruction, link, then this row) and its left margin. */
const CANCEL_ROW = 4, MARGIN = 2;

/** Keep the private login channel out of command snapshots, including nested Settings pages. */
export const EmbeddedLogin = createContext<((height: number, y: number) => ReactElement) | undefined>(undefined);

/**
 * The login surface: the local wizard form (its own mouse handling lives in `QuestionPanel`), or the browser sign-in in progress (link, error, Esc to cancel).
 * Login belongs to no window, so its accent is the theme accent (`palette.accent`); the cancel row is clickable and lights up under the pointer.
 */
export function LoginDialog({flow, state, width, height, y, onClose, embedded, float}: {
  /** The page lies on a sheet of glass the host paints; only its keys and clicks live here. */
  float?: PanelFloat | undefined;
  embedded?: boolean | undefined;
  flow: LoginFlow; state: LoginState; width: number; height: number; y: number; onClose(): void;
  notice?: string;
}) {
  const pointer = usePointer();
  useInput((input, key) => {
    if (key.eventType === 'release') return;
    if (key.ctrl && input === 'd') {onClose(); return;}
    if (state.phase !== 'oauth') return;
    if (key.escape) flow.cancel();
  });
  const cancellable = state.phase === 'oauth' && !state.error;
  useMouse(event => {
    if (float && state.phase === 'oauth') {
      if (event.action === 'press' && event.button === 0 && float.drawn && questionActionAt(float.drawn.layout, event.x - float.drawn.x, event.y - float.drawn.y) === 'cancel') flow.cancel();
      return;
    }
    if (!cancellable || event.action !== 'press' || event.button !== 0) return;
    if (pointerOnRow(event, y + CANCEL_ROW, CANCEL_LABEL.length, {x0: MARGIN})) flow.cancel();
  });

  if (state.phase === 'accounts' && state.accounts) return <AccountPanel flow={flow} state={state} view={state.accounts} width={width} height={height} y={y}/>;
  if (state.phase === 'wizard') return <LoginWizardPanel float={float} embedded={embedded} flow={flow} state={state} width={width} height={height} y={y}/>;

  if (float) return null;
  const hovered = cancellable && pointerOnRow(pointer, y + CANCEL_ROW, CANCEL_LABEL.length, {x0: MARGIN});
  const look = hoverStyle(hovered, palette.accent, {color: palette.muted});
  return <Box width={width} height={height} overflow="hidden" flexDirection="column" paddingX={MARGIN} {...pageGround()()}>
    <Text color={palette.line}>{'─'.repeat(Math.max(1, width - 4))}</Text>
    <Text bold color={palette.accent}>{'OpenAI Account Authorization'}</Text>
    <Text color={palette.fg} wrap="truncate-end">❯ Please open the following link in your browser to complete authorization:</Text>
    <Text color={palette.accent} wrap="truncate-end">{state.oauthUrl || 'Generating authorization link…'}</Text>
    {state.error ? <Text color={palette.error}>{state.error}</Text> : <Text color={look.color ?? palette.muted} bold={look.bold === true}>{CANCEL_LABEL}</Text>}
  </Box>;
}
