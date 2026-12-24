import {AuthStorage} from './auth.js';
import type {AccountAction, AccountView} from './account-view.js';
import type {SessionAccount} from './session-account.js';
import {startOpenAiOAuth, type OAuthSession} from './oauth.js';
import {createHttpTransport} from './transport.js';
import {formatDetailedError} from './error-format.js';
import type {WizardQuestion, WizardAnswer} from './login-wizard.js';

export interface WizardDraft {readonly selected: readonly string[]; readonly custom?: string}
export interface LocalWizardView {
  readonly key: number; readonly index: number; readonly questions: readonly WizardQuestion[];
  readonly answered: number;
  /** The page is answered and stays while the run works: what it is waiting for, or nothing worth saying. It takes no keys but Esc. */
  readonly wait?: string | undefined;
}

export function expandPortOrUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Invalid URL or port: input is empty');
  if (/^\d{1,5}$/.test(trimmed)) {
    const port = Number(trimmed);
    if (port <= 0 || port > 65535) throw new Error('Invalid port number: must be between 1 and 65535');
    return 'http://127.0.0.1:' + port + '/v1';
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Invalid URL or port: must be a numeric port or valid http(s) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) base URL without credentials, query parameters, or fragments.');
  }
  return trimmed;
}

export type CustomProviderKind = 'openai_compat' | 'anthropic';

/** `wizard` is a local form; `oauth` is a browser sign-in in progress (or failed, with `error`). */
export interface LoginState {
  wizard?: LocalWizardView | undefined;
  collapsed?: boolean | undefined;
  phase: 'wizard' | 'oauth' | 'accounts';
  accounts?: AccountView;
  provider: string;
  oauthUrl?: string | undefined;
  userCode?: string | undefined;
  error: string;
}

/** Login state snapshot holds no credentials; credentials transfer only between editor and storage save. */
export class LoginFlow {
  private state: LoginState | null = null;
  private listeners = new Set<() => void>();
  private saving: Promise<void> | undefined;
  private oauthSession: OAuthSession | undefined;
  private oauthGeneration = 0;
  private oauthAbort: AbortController | undefined;
  private wizardSequence = 0;
  private accountDone: ((result: 'use' | 'models' | 'delete' | 'back' | 'closed') => void) | undefined;
  private pendingAction: Promise<void> | undefined;
  private showAccounts(error = '') {
    if (this.accountDone && this.accounts) this.publish({phase: 'accounts', provider: 'openai-auth', error, accounts: {...this.accounts.view(), locked: this.tasksRunning()}});
  }
  private finishAccounts(result: 'use' | 'models' | 'delete' | 'back' | 'closed') {
    const done = this.accountDone;
    this.accountDone = undefined;
    this.publish(null);
    done?.(result);
  }
  async chooseAccount(): Promise<'use' | 'models' | 'delete' | 'back' | 'closed'> {
    if (!this.accounts) throw new Error('Account selection unavailable');
    await this.accounts.refresh();
    if (this.state || this.accountDone || this.closed) return 'closed';
    return new Promise(resolve => {this.accountDone = resolve; this.showAccounts();});
  }
  private closed = false;
  accountAction(action: AccountAction): Promise<void> {
    if (this.state?.phase !== 'accounts' || this.state.accounts?.busy || !this.accounts || this.closed) return Promise.resolve();
    const accounts = this.accounts;
    if (this.tasksRunning() && ['models', 'delete', 'logout', 'reauth'].includes(action.kind)) {
      this.showAccounts('Wait for running tasks before managing sign-ins.'); return Promise.resolve();
    }
    if (action.kind === 'models' || action.kind === 'delete') {this.finishAccounts(action.kind); return Promise.resolve();}
    this.publish({...this.state, accounts: {...accounts.view(), locked: this.tasksRunning(), busy: true}, error: ''});
    const done = this.accountDone;
    this.pendingAction = (async () => {
      let error = '';
      try {
        switch (action.kind) {
          case 'add': case 'reauth': {
            const succeeded = await this.startOAuth(action.kind === 'add' ? 'add' : 'reauth', action.kind === 'reauth' ? action.id : undefined);
            if (!succeeded && this.state?.phase === 'oauth') error = this.state.error;
            break;
          }
          case 'use': await accounts.select(action.id); this.finishAccounts('use'); return;
          case 'default': await this.auth.setDefaultOAuthProfile(action.id); break;
          case 'rename': await this.auth.renameOAuthProfile(action.id, action.label); break;
          case 'logout': await this.auth.removeOAuthProfile(action.id); break;
        }
      } catch {error = 'Account update failed. Check the account and retry.';}
      try {await accounts.refresh();} catch {error = 'Unable to reload accounts.';}
      if (done === this.accountDone && (this.state?.phase !== 'accounts' || this.state.accounts?.busy)) this.showAccounts(error);
    })();
    return this.pendingAction;
  }
  private wizardBatch: {questions: readonly WizardQuestion[]; index: number;
    answers: (WizardDraft | undefined)[]; drafts: (WizardDraft | undefined)[];
    resolve: (answers: readonly WizardAnswer[] | null) => void} | undefined;

  /** A guided run: its pages follow each other without the sheet closing in between. */
  private guided: {ended: boolean; work?: AbortController | undefined; draft?: WizardDraft | undefined} | undefined;
  async guide<T>(run: () => Promise<T>): Promise<T> {
    if (this.state || this.wizardBatch || this.guided || this.closed) throw new Error('Authentication is already in progress.');
    const own = this.guided = {ended: false};
    try {return await run();}
    finally {
      if (this.guided === own) this.guided = undefined;
      if (this.getSnapshot()?.phase === 'wizard' && !this.wizardBatch) this.publish(null);
    }
  }
  /** Works while the answered page stays open and says what it waits for. Esc aborts `signal`. */
  async hold<T>(wait: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const own = this.guided, controller = new AbortController();
    if (own) own.work = controller;
    if (own?.ended) controller.abort();
    if (this.state?.wizard && !this.wizardBatch) this.publish({...this.state, wizard: {...this.state.wizard, wait}});
    try {return await work(controller.signal);}
    finally {if (own?.work === controller) own.work = undefined;}
  }
  /** The form is answered: a guided run keeps it on screen until its next page. */
  private settle(draft?: WizardDraft): void {
    if (!this.guided || this.guided.ended || !this.state?.wizard) {this.publish(null); return;}
    this.guided.draft = draft;
    this.publish({...this.state, wizard: {...this.state.wizard, wait: ''}});
  }

  /** Local forms never enter runtime interactions, transcripts, or model context. */
  ask = async (question: WizardQuestion): Promise<WizardAnswer> =>
    (await this.askBatch([question]))?.[0] ?? {status: 'cancelled'};
  /** Esc on the open form: the wizard goes back one page (it closes only when that page was its first). */
  back = (): void => {
    if (this.accountDone && this.state?.phase === 'accounts') {
      if (!this.state.accounts?.busy) this.finishAccounts('back');
      return;
    }
    const batch = this.wizardBatch;
    if (batch) {this.wizardBatch = undefined; this.settle(); batch.resolve(null);}
    else if (this.guided && this.state?.phase === 'wizard') this.guided.work?.abort();
    else this.cancel();
  };
  askBatch = (questions: readonly WizardQuestion[]): Promise<readonly WizardAnswer[] | null> => {
    const guided = this.guided;
    // A form that opens after the application closed would wait for an answer nobody can give.
    if (this.closed || guided?.ended) return Promise.resolve([{status: 'closed'}]);
    if (this.wizardBatch || this.state && !(guided && this.state.phase === 'wizard')) throw new Error('Authentication is already in progress.');
    if (!questions.length) return Promise.resolve([]);
    const kept = questions[0]!.keepDraft ? guided?.draft : undefined;
    if (guided) guided.draft = undefined;
    return new Promise(resolve => {
      this.wizardSequence++;
      this.wizardBatch = {questions, index: 0, answers: [], drafts: kept ? [kept] : [], resolve};
      this.refreshWizard();
    });
  };
  private refreshWizard(): void {
    const batch = this.wizardBatch;
    this.publish(batch ? {phase: 'wizard', provider: '', error: '', collapsed: this.state?.collapsed ?? false,
      wizard: {key: this.wizardSequence, index: batch.index, questions: batch.questions, answered: batch.answers.filter(Boolean).length}} : null);
  }
  wizardDraft = (): WizardDraft | undefined => this.wizardBatch ? this.wizardBatch.drafts[this.wizardBatch.index] : this.guided?.draft;
  keepWizardDraft = (draft: WizardDraft): void => {
    const batch = this.wizardBatch; if (batch) batch.drafts[batch.index] = draft;
  };
  answerWizard = (draft: WizardDraft): void => {
    const batch = this.wizardBatch; if (!batch) return;
    batch.answers[batch.index] = draft; batch.drafts[batch.index] = draft;
    const next = batch.questions.findIndex((_question, index) => !batch.answers[index]);
    if (next >= 0) {batch.index = next; this.refreshWizard(); return;}
    this.wizardBatch = undefined; this.settle(draft);
    batch.resolve(batch.questions.map((question, index) => {
      const answer = batch.answers[index]!;
      return {status: 'answered', value: question.multiSelect ? answer.custom ?? '' : answer.selected[0] ?? answer.custom ?? '', selected: answer.selected};
    }));
  };
  navigateWizard = (direction: -1 | 1, draft: WizardDraft): void => {
    const batch = this.wizardBatch; if (!batch) return;
    const next = batch.index + direction; if (next < 0 || next >= batch.questions.length) return;
    if (JSON.stringify(batch.answers[batch.index]) !== JSON.stringify(draft)) batch.answers[batch.index] = undefined;
    batch.drafts[batch.index] = draft; batch.index = next; this.refreshWizard();
  };
  toggleWizardFold = (): void => {
    if (this.state?.phase === 'wizard') this.publish({...this.state, collapsed: !this.state.collapsed});
  };
  /** Starts the browser sign-in of an account provider (`startOAuth`); resolves when it finished or was cancelled. A failure is published as `error` (and surfaced by the host) before the flow closes. */
  async browserLogin(provider: string, preserveModel = false): Promise<'done' | 'cancelled'> {
    if (this.wizardBatch || this.state && !(this.guided && this.state.phase === 'wizard')) throw new Error('Login already in progress. Complete or cancel first.');
    this.publish({phase: 'oauth', provider, error: ''});
    const generation = this.oauthGeneration + 1;
    const succeeded = await this.startOAuth('initial', undefined, preserveModel);
    if (!succeeded && generation === this.oauthGeneration && this.getSnapshot()?.phase === 'oauth') this.cancel();
    return succeeded ? 'done' : 'cancelled';
  }

  constructor(
    private readonly auth: AuthStorage,
    private readonly onSaved: (provider: string, preserveModel: boolean) => unknown,
    private readonly fetcher: typeof fetch = createHttpTransport().fetch,
    private readonly oauthStart: typeof startOpenAiOAuth = startOpenAiOAuth,
    readonly accounts?: SessionAccount,
    private readonly tasksRunning: () => boolean = () => false,
  ) {}

  getSnapshot = (): LoginState | null => this.state;
  subscribe = (listener: () => void): (() => void) => {this.listeners.add(listener); return () => this.listeners.delete(listener);};
  private publish(state: LoginState | null): void {this.state = state; for (const listener of this.listeners) listener();}

  private async startOAuth(mode: 'initial' | 'add' | 'reauth' = 'initial', id?: string, preserveModel = false): Promise<boolean> {
    const state = this.state;
    if (!state) return false;
    const generation = ++this.oauthGeneration;
    const controller = new AbortController(); this.oauthAbort = controller;
    let succeeded = false;
    this.publish({...state, phase: 'oauth', error: ''});
    this.saving = (async () => {
      try {
        const session = await this.oauthStart(controller.signal, this.fetcher);
        if (generation !== this.oauthGeneration) {session.cancel(); return;}
        this.oauthSession = session;
        this.publish({
          ...state,
          phase: 'oauth',
          oauthUrl: session.authUrl,
          userCode: session.userCode,
          error: '',
        });
        const token = await session.waitForToken();
        if (generation !== this.oauthGeneration) return;
        if (mode === 'reauth' && id) await this.auth.reauthorizeOAuthProfile(id, token, controller.signal);
        else if (this.accounts && state.provider === 'openai-auth') {
          const added = await this.auth.addOAuthProfile(token, controller.signal);
          if (mode === 'initial' && generation === this.oauthGeneration) await this.accounts.select(added);
          if (mode === 'initial') await this.accounts.refresh();
        } else await this.auth.saveOAuth(state.provider, token, controller.signal);
        if (generation !== this.oauthGeneration) return;
        if (mode === 'initial') await this.onSaved(state.provider, preserveModel);
        if (generation !== this.oauthGeneration) return;
        succeeded = true;
        if (mode === 'initial') this.publish(null);
      } catch (error) {
        if (generation !== this.oauthGeneration) return;
        this.publish({...state, phase: 'oauth', error: mode === 'initial' ? formatDetailedError(error, 'OAuth login failed.')
          : mode === 'reauth' ? 'Could not verify this login. Use Add account instead.' : 'Could not add account. Try again.'});
      } finally {
        if (generation === this.oauthGeneration) {this.oauthSession = undefined; this.oauthAbort = undefined;}
      }
    })();
    await this.saving;
    return succeeded;
  }

  cancel(): void {
    const batch = this.wizardBatch;
    // Closing is not Esc: the wizard must end, not reopen the previous page.
    if (this.guided && this.state?.phase !== 'oauth') {this.guided.ended = true; this.guided.work?.abort();}
    if (batch) {this.wizardBatch = undefined; this.publish(null); batch.resolve([{status: 'closed'}]); return;}
    this.oauthGeneration++; this.oauthAbort?.abort();
    this.oauthSession?.cancel();
    this.oauthSession = undefined;
    if (this.accountDone && this.state?.phase === 'oauth' && !this.closed) {this.showAccounts(); return;}
    if (this.accountDone) {this.finishAccounts('closed'); return;}
    this.publish(null);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancel();
    this.oauthGeneration++; this.oauthAbort?.abort();
    this.oauthSession?.cancel();
    this.oauthSession = undefined;
    await Promise.all([this.saving, this.pendingAction]);
    this.publish(null);
  }
}
