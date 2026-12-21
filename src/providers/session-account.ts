import {AsyncLocalStorage} from 'node:async_hooks';
import {join} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';
import type {AuthStorage, OAuthProfile} from './auth.js';
import type {AccountView, AccountStatus} from './account-view.js';

// Never store a credential, label or provider-side identifier in the session tree.
const selection = z.object({id: z.string().min(1).nullable()});
export class SessionAccount {
  private readonly scope = new AsyncLocalStorage<{id: string | null}>();
  private readonly running = new Map<string, string | null>();
  private profiles: OAuthProfile[] = [];
  private selected: string | null = null;
  private saved = false;
  private revision = 0;
  private readonly file: StateFile<z.infer<typeof selection>>;
  constructor(private readonly auth: AuthStorage, sessionDir: string, private readonly persistent: () => boolean) {
    this.file = new StateFile(join(sessionDir, 'account.json'), selection);
  }
  async open() {
    const [saved] = await Promise.all([this.file.read(), this.refresh()]);
    // Pre-selection histories may have used the original single login. Never infer that
    // they belong to a different, recently configured default.
    const initial = this.persistent() ? this.profiles.find(p => p.id === 'initial') : this.profiles.find(p => p.isDefault);
    this.selected = saved ? saved.id : initial?.id ?? null;
    this.saved = !!saved;
    if (this.profiles.length) await this.persist();
    return this;
  }
  async refresh() {
    const revision = ++this.revision;
    const rows = await this.auth.oauthProfiles();
    if (this.revision === revision) this.profiles = rows;
  }
  async persist() {
    if (!this.saved && this.persistent() && (this.selected || this.profiles.length)) {
      await this.file.save({id: this.selected});
      this.saved = true;
    }
  }
  async select(id: string) {
    const row = (await this.auth.oauthProfiles()).find(p => p.id === id);
    if (!row || row.needsLogin) throw new Error('Sign in again');
    if (this.persistent()) {await this.file.save({id}); this.saved = true;}
    this.selected = id;
  }
  view(): AccountView {
    return {items: this.profiles, selected: this.selected ?? undefined, defaultId: this.profiles.find(p => p.isDefault)?.id};
  }
  status(owner: string): AccountStatus {
    const label = (id: string | null) => {
      const row = this.profiles.find(p => p.id === id);
      if (!row) return id ? 'Unavailable' : 'Select account';
      const prefix = this.profiles.some(p => p.id !== id && p.label === row.label) ? '#' + (this.profiles.indexOf(row) + 1) + ' ' : '';
      return prefix + row.label + (row.needsLogin ? ' !' : '');
    };
    const current = this.running.has(owner) ? this.running.get(owner)! : this.selected;
    return {label: label(current), ...(current !== this.selected ? {next: label(this.selected)} : {})};
  }
  /** Every new human turn samples the session at start, not enqueue. Child tasks inherit
   * their dispatcher's grant even if a dependency delays their start. Never cache a token. */
  capture(human: boolean) {
    const inherited = human ? undefined : this.scope.getStore();
    return (owner: string, run: () => Promise<void>) => {
      const pin = inherited ?? {id: this.selected};
      this.running.set(owner, pin.id);
      return this.scope.run(pin, run).finally(() => {this.running.delete(owner);});
    };
  }
  current(): string | null {const pin = this.scope.getStore(); return pin ? pin.id : this.selected;}
}
