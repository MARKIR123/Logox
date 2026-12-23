// The vertical budget of the full-screen layout: login, picker, composer-side rows, then how the activity card, the docked
// question and the timeline share what is left. Pure arithmetic over measured values; `App` measures and draws.
import type {Activity, Interaction} from '../../runtime/contracts.js';
import type {CommandSurface} from '../../runtime/command-surface.js';
import type {LoginState} from '../../providers/login.js';

export function screenHeights({loginState, loginFolded, surface, screenRows, inputHeight, pendingHeight, hairlineHeight, footerHeight, menuHeight, stageHeight = 0, demoScene, stage,
  activity, activityContentHeight, expanded, questionPanel, questionRows, loginRows, request, requestContentHeight = 0, inlineRequest}: {
  loginState: LoginState | null; loginFolded: boolean; surface: CommandSurface | null; screenRows: number; inputHeight: number; pendingHeight: number;
  hairlineHeight: number; footerHeight: number; menuHeight: number; stageHeight?: number; demoScene: boolean; stage: boolean; activity: Activity | undefined; activityContentHeight: number;
  expanded: boolean; questionPanel: Interaction | undefined; request: Interaction | undefined; inlineRequest: unknown;
  /** Rows the docked question draws when offered a height; the dock takes no more, so short questions leave no blank rows. */
  questionRows?: ((height: number) => number) | undefined;
  /** Rows the sign-in wizard draws when offered a height; the page above it keeps the rest. */
  loginRows?: ((height: number) => number) | undefined;
  /** Measured height of the permission card body (0 before the first measure). */
  requestContentHeight?: number;
}) {
  const wizardCap = Math.max(1, Math.min(24, screenRows - 2));
  const wizardHeight = loginRows ? Math.max(1, Math.min(wizardCap, loginRows(wizardCap))) : wizardCap;
  const loginHeight = loginState
    ? Math.min(
        screenRows,
        loginState.phase === 'wizard'
          ? loginFolded ? Math.min(4, screenRows) : wizardHeight
          : loginState.phase === 'accounts' ? Math.min(18, Math.max(10, (loginState.accounts?.items.length ?? 0) + 9)) : 8,
      )
    : 0;
  const sessions = surface?.kind === 'picker' && surface.layout === 'sessions';
  const groupedPicker = !sessions && surface?.kind === 'picker' && new Set(surface.items.map(item => item.group).filter(Boolean)).size > 1;
  const pickerListRows = !sessions && surface?.kind === 'picker' ? Math.min(6, surface.items.length) * (surface.items.some(item => item.detail) ? 2 : 1) : 0;
  const pickerHasEffort = !sessions && surface?.kind === 'picker' && surface.items.some(item => (item.effortLevels?.length ?? 0) > 0);
  // The sessions browser owns both panes and the only selection cursor on screen.
  const pickerHeight = sessions ? screenRows : surface?.kind === 'picker' && surface.layout === 'rename' ? Math.min(screenRows, 7) : surface?.kind === 'picker'
    ? Math.min(screenRows, (groupedPicker ? (pickerHasEffort ? 10 : 8) : (pickerHasEffort ? 7 : 5)) + pickerListRows)
    : 0;
  const fixedHeight = pickerHeight || (loginState && !loginFolded ? loginHeight : (loginFolded ? loginHeight : 0) + inputHeight + pendingHeight + hairlineHeight + footerHeight + menuHeight);
  const activityHeight = !loginState && !surface && !demoScene && !stage && activity ? Math.max(0, Math.min(activityContentHeight || (expanded ? 6 : 4), screenRows - fixedHeight)) : 0;
  const questionAvailable = Math.max(0, screenRows - fixedHeight - activityHeight);
  // The ratios are ceilings: each region shrinks to its content so no blank band sits between it and the composer.
  const questionCap = Math.min(questionAvailable, Math.min(22, Math.max(5, Math.floor(questionAvailable * 0.62))));
  const requestCap = Math.max(0, Math.floor(questionAvailable * 0.6));
  const questionHeight = questionPanel
    ? Math.min(questionCap, questionRows ? questionRows(questionCap) : questionCap)
    : !loginState && !surface && !stage && (!demoScene || !inlineRequest) && request
      ? Math.min(requestCap, requestContentHeight || requestCap) : 0;
  const timelineHeight = Math.max(0, screenRows - fixedHeight - activityHeight - questionHeight - stageHeight);
  const questionY = timelineHeight + (loginFolded ? loginHeight : 0) + activityHeight;
  const menuY = questionY + questionHeight;
  const pendingY = menuY + menuHeight;
  return {loginHeight, pickerHeight, activityHeight, questionHeight, timelineHeight, questionY, menuY, pendingY, composerY: pendingY + pendingHeight};
}
