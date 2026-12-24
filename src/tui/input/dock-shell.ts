import {familyPart} from '../appearance/family.js';
import type {MenuShell} from '../commands/menu-shell.js';
import {retroComposer} from '../retro/composer.js';
import {retroFooter} from '../retro/footer.js';
import {retroFolded} from '../retro/question.js';
import {retroInboxShell, retroTray} from '../retro/inbox.js';
import {TimelineLight} from '../retro/light.js';
import {retroMenu} from '../retro/menu.js';
import {loginWizardRows} from '../login/login-wizard.js';
import {retroStart} from '../retro/start.js';
import type {StartShell} from '../timeline/start-shell.js';
import {classicFooter} from '../status/classic-footer.js';
import type {FooterShell} from '../status/footer-shell.js';
import {classicComposer} from './classic-composer.js';
import type {ComposerShell} from './dock.js';
import {classicInboxShell, type InboxShell, type InboxTray} from './pending-list.js';

interface DockShell {
  readonly composer: ComposerShell;
  readonly inbox: InboxShell;
  readonly tray?: InboxTray;
  readonly footer: FooterShell;
  readonly menu?: MenuShell;
  readonly loginRows?: typeof loginWizardRows;
  /** Sign-in lies on the same sheet as a member's question, over the page that is open; put aside it is this one row. */
  readonly loginFolded?: typeof retroFolded;
}

export const startShell = familyPart<StartShell | undefined>(undefined, retroStart);
/** What lights the conversation, for as long as its window is open. */
export const lightShell = familyPart<(() => TimelineLight) | undefined>(undefined, () => new TimelineLight());
export const dockShell = familyPart<DockShell>(
  {composer: classicComposer, inbox: classicInboxShell, footer: classicFooter},
  {composer: retroComposer, inbox: retroInboxShell, tray: retroTray, footer: retroFooter, menu: retroMenu, loginRows: loginWizardRows, loginFolded: retroFolded},
);
