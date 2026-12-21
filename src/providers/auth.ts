import {mkdir, readFile, rename, rm, rmdir, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';

export const apiKeyCredentialSchema = z.object({
  type: z.literal('api_key'),
  key: z.string().min(1).max(16384),
});

export const oauthCredentialSchema = z.object({
  type: z.literal('oauth'),
  access_token: z.string().optional(),
  access: z.string().optional(),
  refresh_token: z.string().optional(),
  refresh: z.string().optional(),
  expires_at: z.number().optional(),
  expires: z.number().optional(),
  account_id: z.string().optional(),
  principal: z.string().min(1).optional(),
  clientId: z.string().optional(),
  scopes: z.array(z.string()).optional(),
}).passthrough();

export const credentialSchema = z.discriminatedUnion('type', [
  apiKeyCredentialSchema,
  oauthCredentialSchema,
]);
export type Credential = z.infer<typeof credentialSchema>;
export type OAuthToken = Omit<z.infer<typeof oauthCredentialSchema>, 'type'>;

const labelSchema = z.string().trim().min(1).max(48).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const profileSchema = z.object({id: z.string().min(1), label: labelSchema, token: oauthCredentialSchema});
const profilesSchema = z.object({type: z.literal('oauth_profiles'), defaultId: z.string().optional(), items: z.array(profileSchema)})
  .refine(p => new Set(p.items.map(item => item.id)).size === p.items.length && (p.defaultId === undefined || p.items.some(i => i.id === p.defaultId)));
const schema = z.record(z.string(), z.union([credentialSchema, profilesSchema]));
type Credentials = z.infer<typeof schema>;
type Profiles = z.infer<typeof profilesSchema>;
const ACCOUNT = 'openai-auth';

/** A single saved login remains readable without rewriting auth.json at startup. New handles are never reused. */
function profiles(all: Credentials): Profiles {
  const entry = all[ACCOUNT];
  if (!entry) return {type: 'oauth_profiles', items: []};
  if (entry.type === 'oauth_profiles') return entry;
  if (entry.type !== 'oauth') throw new Error('Expected a ChatGPT login');
  return {type: 'oauth_profiles', defaultId: 'initial', items: [{id: 'initial', label: 'Account 1', token: entry}]};
}
function resolve(all: Credentials, provider: string, id?: string): Credential | undefined {
  const entry = all[provider];
  if (provider !== ACCOUNT || entry?.type === 'api_key') return entry?.type === 'oauth_profiles' || id !== undefined ? undefined : entry;
  const group = profiles(all);
  return group.items.find(item => item.id === (id ?? group.defaultId))?.token;
}
export interface OAuthProfile {id: string; label: string; isDefault: boolean; needsLogin: boolean}

/** User credentials are stored separately, belonging to neither project config nor session ledgers. */
export class AuthStorage {
  constructor(readonly path = join(homedir(), '.logox', 'auth.json')) {}
  private readonly refreshes = new Map<string, Promise<OAuthToken>>();
  private readonly listeners = new Set<() => void>();
  subscribeProfiles(listener: () => void) {this.listeners.add(listener); return () => this.listeners.delete(listener);}
  async oauthProfiles(): Promise<OAuthProfile[]> {
    const group = profiles(await this.read());
    return group.items.map(({id, label, token}) => {
      const expires = token.expires_at ?? token.expires ?? 0;
      return {id, label, isDefault: id === group.defaultId, needsLogin: !(token.access_token || token.access)
        || (expires > 0 && Date.now() >= expires && !(token.refresh_token || token.refresh))};
    });
  }
  private async updateProfiles<T>(change: (group: Profiles) => T, signal = new AbortController().signal): Promise<T> {
    const result = await this.withLock(signal, async () => {
      const all = await this.read(), group = profiles(all);
      const value = change(group);
      if (group.items.length) all[ACCOUNT] = group; else delete all[ACCOUNT];
      await this.atomicWrite(all, signal);
      return value;
    });
    this.refreshes.delete(JSON.stringify([ACCOUNT, undefined]));
    for (const listener of this.listeners) listener();
    return result;
  }
  async addOAuthProfile(token: OAuthToken, signal: AbortSignal, label?: string): Promise<string> {
    return this.updateProfiles(group => {
      const id = randomUUID();
      let number = group.items.length + 1;
      while (group.items.some(i => i.label === 'Account ' + number)) number++;
      if (!group.items.length) group.defaultId = id;
      group.items.push({id, label: labelSchema.parse(label ?? 'Account ' + number), token: oauthCredentialSchema.parse({...token, type: 'oauth'})});
      return id;
    }, signal);
  }
  private item(group: Profiles, id: string) {
    const item = group.items.find(i => i.id === id);
    if (!item) throw new Error('Account no longer available');
    return item;
  }
  renameOAuthProfile(id: string, label: string) {
    return this.updateProfiles(group => {this.item(group, id).label = labelSchema.parse(label);});
  }
  setDefaultOAuthProfile(id: string) {
    return this.updateProfiles(group => {group.defaultId = this.item(group, id).id;});
  }
  removeOAuthProfile(id: string) {
    return this.updateProfiles(group => {
      this.item(group, id);
      group.items = group.items.filter(i => i.id !== id);
      if (group.defaultId === id) delete group.defaultId;
    });
  }
  reauthorizeOAuthProfile(id: string, token: OAuthToken, signal: AbortSignal) {
    return this.updateProfiles(group => {
      const item = this.item(group, id);
      // clientId/account_id identify the OAuth application, NOT the signed-in person.
      if (!item.token.principal || item.token.principal !== token.principal) throw new Error('Cannot confirm the same account. Use Add account instead.');
      item.token = oauthCredentialSchema.parse({...token, type: 'oauth'});
    }, signal);
  }
  /** Pin before the network call. Compare under the write lock: never resurrect a logout or overwrite newer grants. */
  refreshOAuth(provider: string, refresh: (current: OAuthToken) => Promise<OAuthToken>, id?: string): Promise<OAuthToken> {
    const key = JSON.stringify([provider, id]);
    const pending = this.refreshes.get(key);
    if (pending) return pending;
    if (provider === ACCOUNT && id === undefined) {
      const lookup = this.read().then(all => {
        const pinned = profiles(all).defaultId;
        if (!pinned) throw new Error('Select a ChatGPT login');
        return this.refreshOAuth(provider, refresh, pinned);
      }).finally(() => {if (this.refreshes.get(key) === lookup) this.refreshes.delete(key);});
      this.refreshes.set(key, lookup);
      return lookup;
    }
    const task = this.credential(provider, id).then(async current => {
      if (current?.type !== 'oauth') throw new Error('OAuth credential no longer available');
      const expires = current.expires_at ?? current.expires ?? 0;
      if (!expires || Date.now() < expires - 180_000) return current;
      const next = oauthCredentialSchema.parse({...current, ...await refresh(current), type: 'oauth'});
      const signal = new AbortController().signal;
      return this.withLock(signal, async () => {
        const all = await this.read(), latest = resolve(all, provider, id);
        if (latest?.type !== 'oauth') throw new Error('OAuth credential no longer available');
        if (JSON.stringify(latest) !== JSON.stringify(current)) return latest;
        if (id) {
          const group = profiles(all);
          this.item(group, id).token = next;
          all[provider] = group;
        } else all[provider] = next;
        await this.atomicWrite(all, signal);
        return next;
      });
    }).finally(() => {this.refreshes.delete(key);});
    this.refreshes.set(key, task);
    return task;
  }
  private async read(): Promise<Credentials> {
    const merged: Credentials = {};
    try {
      const content = await readFile(this.path, 'utf8');
      const parsed = schema.parse(JSON.parse(content.replace(/^﻿/, '')));
      Object.assign(merged, parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return merged;
      }
      throw new Error('LOGOX auth file format is invalid; the original file is preserved. Check it and retry.');
    }
    return merged;
  }

  async credential(provider: string, id?: string): Promise<Credential | undefined> {
    return resolve(await this.read(), provider, id);
  }

  async key(provider: string): Promise<string> {
    const cred = await this.credential(provider);
    if (!cred) return '';
    return cred.type === 'api_key' ? cred.key : (cred.access_token ?? cred.access ?? '');
  }

  async providers(): Promise<string[]> {return Object.keys(await this.read());}

  private async withLock<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    const lock = this.path + '.lock';
    await mkdir(dirname(this.path), {recursive: true, mode: 0o700}).catch(() => {throw new Error('Cannot create the LOGOX auth directory');});
    let locked = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      signal.throwIfAborted();
      try {await mkdir(lock, {mode: 0o700}); locked = true; break;}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('Cannot lock the LOGOX auth file');
        await delay(25, undefined, {signal});
      }
    }
    if (!locked) throw new Error('Another process is saving credentials. Try again shortly.');
    try {
      return await action();
    } finally {
      await rmdir(lock).catch(() => {});
    }
  }

  private async atomicWrite(credentials: Credentials, signal: AbortSignal): Promise<void> {
    const temporary = this.path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(credentials, null, 2) + '\n', {flag: 'wx', mode: 0o600});
      signal.throwIfAborted();
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, {force: true}).catch(() => {});
    }
  }

  async save(provider: string, input: string, signal: AbortSignal): Promise<void> {
    if (provider === ACCOUNT) throw new Error('Use browser sign-in for ChatGPT');
    const key = input.trim();
    if (!key || key.length > 16384 || /[\x00-\x20\x7f]/.test(key)) throw new Error('Enter a valid API key without spaces or control characters');
    if (!provider || ['__proto__', 'constructor', 'prototype'].includes(provider)) throw new Error('Invalid provider name');
    signal.throwIfAborted();
    await this.withLock(signal, async () => {
      const credentials = await this.read();
      credentials[provider] = {type: 'api_key', key};
      signal.throwIfAborted();
      await this.atomicWrite(credentials, signal);
    });
  }

  async saveOAuth(provider: string, token: OAuthToken, signal: AbortSignal): Promise<void> {
    if (provider === ACCOUNT) {await this.addOAuthProfile(token, signal); return;}
    if (!provider || ['__proto__', 'constructor', 'prototype'].includes(provider)) throw new Error('Invalid provider name');
    signal.throwIfAborted();
    await this.withLock(signal, async () => {
      const credentials = await this.read();
      credentials[provider] = {type: 'oauth', ...token};
      signal.throwIfAborted();
      await this.atomicWrite(credentials, signal);
    });
  }

  async remove(provider: string, signal: AbortSignal = new AbortController().signal): Promise<void> {
    signal.throwIfAborted();
    await this.withLock(signal, async () => {
      const credentials = await this.read();
      delete credentials[provider];
      signal.throwIfAborted();
      await this.atomicWrite(credentials, signal);
    });
    if (provider === ACCOUNT) {
      this.refreshes.delete(JSON.stringify([ACCOUNT, undefined]));
      for (const listener of this.listeners) listener();
    }
  }
}
