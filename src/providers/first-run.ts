/**
 * The first setup, `/setup` again later: a name, a model that answers, and the look, in four numbered pages. Esc is one page back everywhere; on the first page it
 * puts the setup off. Order, words and checks only: saving, asking the service and painting are the host's. Keys stay in local variables until `connect`.
 */
import {isConversationalModel} from '../config/model-grouping.js';
import {parseTokenCount} from '../config/model-overrides.js';
import {displayModelName, formatContextWindow} from '../config/model-preferences.js';
import {expandPortOrUrl} from './login.js';
import {fromRow, protocols, withProtocol, type WizardAnswer, type WizardAsk, type WizardOption, type WizardProviderRecord, type WizardProviderRow, type WizardQuestion} from './login-wizard.js';

/** `key`: the service answered and refused it. `address`: nobody answered. `list`: it answered, but not with models. */
export type ConnectionProblem = 'key' | 'address' | 'list';
export class ConnectionError extends Error {
  constructor(readonly problem: ConnectionProblem, readonly status?: number) {super('Connection check failed: ' + problem);}
}
export interface ModelFacts {
  /** Undefined when nobody knows how much the model reads at once: then the person is asked. */
  readonly window?: number | undefined;
  /** USD per million tokens, of the official service only. */
  readonly price?: {readonly input: number; readonly output: number} | undefined;
}
export interface FirstRunTemplate {readonly label: string; readonly starters: readonly string[]}
export interface FirstRunDeps {
  readonly ask: WizardAsk;
  /** Works while the answered page stays open and says what it waits for; Esc aborts the signal. */
  readonly hold: <T>(wait: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  readonly name: () => string | undefined;
  readonly saveName: (name: string) => Promise<void>;
  readonly rows: () => Promise<readonly WizardProviderRow[]>;
  readonly template: (name: string) => FirstRunTemplate | undefined;
  /** The model in use; an empty one means none yet. */
  readonly current: () => {readonly provider: string; readonly model: string};
  /** The models a service lists. Doubles as the check of key and address, and is never billed. Fails with a `ConnectionError`. */
  readonly models: (record: WizardProviderRecord, key: string | undefined, signal: AbortSignal) => Promise<readonly string[]>;
  readonly facts: (record: WizardProviderRecord, model: string) => ModelFacts;
  /** Saves the service (when it is new or has a new key), what the model reads at once (when it was asked), and makes the model the current one. */
  readonly connect: (choice: {readonly record: WizardProviderRecord; readonly key: string | undefined; readonly isNew: boolean; readonly model: string; readonly window: number | undefined}) => Promise<void>;
  readonly signIn: (provider: string) => Promise<boolean>;
  /** Absent under another style: its themes have their own page. */
  readonly look?: {readonly current: () => string; readonly show: (name: string) => void; readonly keep: (name: string) => Promise<void>} | undefined;
  readonly critters: {readonly shown: () => boolean; readonly show: (on: boolean) => void; readonly keep: (on: boolean) => Promise<void>};
}
/** `connected`: a model is in use. `later`: the person went through without one. `closed`: put off on the first page, or the host closed. */
export type FirstRunOutcome = 'connected' | 'later' | 'closed';

const CLOSED = Symbol('closed');
const STEPS = 4, OTHER = '__other', LATER = '__later', KEEP = '__keep';
/** The list shows this many models; the others are typed by name, and `/model` has them all. */
const LISTED = 5;
const WINDOWS: readonly number[] = [128_000, 200_000, 256_000, 1_000_000];
const option = (id: string, label: string, description = ''): WizardOption => ({id, label, description});
const hostOf = (url: string): string => {try {return new URL(url).host;} catch {return url;}};

/** Newest first by the numbers in the name; a longer name with the same numbers is a variant and comes after. */
function byVersion(a: string, b: string): number {
  const parts = (id: string) => (id.replace(/-\d{4}-?\d{2}-?\d{2}\b/, '').match(/\d+/g) ?? []).map(Number), left = parts(a), right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (right[i] ?? -1) - (left[i] ?? -1);
    if (delta) return delta;
  }
  return a.length - b.length;
}
const SPECIAL = /-(healthcare|decisions|cyber|latest|exp|preview|image|audio|realtime|transcribe|search|deep-research)\b|-\d{4}-?\d{2}-?\d{2}$/;
/** What a first list shows: the recommended ones that the service has, then the newest. The rest is not hidden, only typed. */
export function shortlist(ids: readonly string[], starters: readonly string[], room = LISTED): string[] {
  const chat = ids.filter(isConversationalModel), pool = [...new Set(chat.length ? chat : ids)];
  const first = starters.filter(id => pool.includes(id)), rest = pool.filter(id => !first.includes(id));
  if (pool.length <= room) return [...first, ...rest];
  const plain = rest.filter(id => !SPECIAL.test(id)).sort(byVersion);
  return [...first, ...plain.length ? plain : rest].slice(0, room);
}
/** A short name for an address: `api.moonshot.cn` is `moonshot`, a port on this computer is `local-8045`. */
export function routeName(url: string, taken: readonly string[]): string {
  const {hostname, port} = new URL(url), local = /^(localhost|127\.|\[|\d+\.\d+\.)/.test(hostname);
  const parts = hostname.split('.').filter(part => !['api', 'www', 'open', 'gateway'].includes(part));
  const base = (local ? 'local' + (port ? '-' + port : '') : parts.length > 1 ? parts.at(-2)! : parts[0] ?? 'service').replace(/[^a-z0-9_-]+/gi, '-') || 'service';
  for (let n = 1; ; n++) {const name = n === 1 ? base : base + '-' + n; if (!taken.includes(name)) return name;}
}

interface Target {readonly record: WizardProviderRecord; readonly key: string | undefined; readonly isNew: boolean; readonly models: readonly string[]; readonly label: string}

export async function runFirstRun(deps: FirstRunDeps): Promise<FirstRunOutcome> {
  type Answered = Extract<WizardAnswer, {status: 'answered'}>;
  /** Null is Esc. */
  const ask = async (at: number, question: WizardQuestion): Promise<Answered | null> => {
    const answer = await deps.ask({enterLabel: 'continue', ...question, step: {at, of: STEPS}});
    if (answer.status === 'closed') throw CLOSED;
    return answer.status === 'answered' ? answer : null;
  };
  const problemOf = (error: unknown, host: string): string => {
    if (!(error instanceof ConnectionError)) return 'This did not work. Try again.';
    if (error.problem === 'key') return host + ' does not accept this key.';
    if (error.problem === 'address') return 'No answer from ' + host + '. Check it and the network, then try again.';
    return host + ' answered' + (error.status ? ' with HTTP ' + error.status : ' without a list of models') + '. Try again in a moment.';
  };
  /** The models of a service, or why there are none; undefined when the person stopped waiting. */
  const reach = async (record: WizardProviderRecord, key: string | undefined): Promise<{models: readonly string[]} | {error: unknown} | undefined> => {
    const host = hostOf(record.base_url);
    return deps.hold('Connecting to ' + host + '…', async signal => {
      try {return {models: await deps.models(record, key, signal)};}
      catch (error) {return signal.aborted ? undefined : {error};}
    });
  };

  const askName = async (): Promise<boolean> => {
    const known = deps.name();
    const answer = await ask(1, {title: 'Welcome', question: 'What should Logox call you?', allowEmpty: true, escLabel: 'set up later', placeholder: known ?? 'Your name, or nothing',
      detail: 'Optional. /name changes it at any time.'});
    if (!answer) return false;
    const name = answer.value.trim();
    if (name) await deps.saveName(name).catch(() => {});
    return true;
  };

  /** The key of a listed service, until it is accepted. Null goes back to the list of services. */
  const withKey = async (record: WizardProviderRecord, label: string, first = ''): Promise<Target | null> => {
    const host = hostOf(record.base_url); let error = first, keep = false;
    for (;;) {
      const answer = await ask(2, {title: 'Connect a model', question: 'Paste your ' + label + ' API key', secret: true, enterLabel: 'connect', placeholder: 'sk-…', keepDraft: keep,
        detail: 'Sent to ' + host + ' only. Saved in ~/.logox/auth.json.', ...(error ? {error} : {})});
      if (!answer) return null;
      const key = answer.value.trim(), found = await reach(record, key);
      if (found && 'models' in found) return {record, key, isNew: true, models: found.models, label};
      error = found ? problemOf(found.error, host) : '';
      // A refused key is worthless; one that never arrived is still good.
      keep = !(found && found.error instanceof ConnectionError && found.error.problem === 'key');
    }
  };
  /** Any other address: where it is, what it speaks, and a key if it wants one. */
  const elsewhere = async (rows: readonly WizardProviderRow[]): Promise<Target | null> => {
    let page = 0, error = '', keep = false, url = '', speaks = 'completions';
    for (;;) {
      if (page === 0) {
        const answer = await ask(2, {title: 'Connect a model', question: 'What is the address of the service?', placeholder: 'https://… or a port like 8045', keepDraft: keep,
          detail: 'Its base URL. For a service on this computer the port is enough.', ...(error ? {error} : {})});
        if (!answer) return null;
        try {url = expandPortOrUrl(answer.value).replace(/\/+$/, ''); error = ''; keep = false; page = 1;}
        catch {error = 'Not an address. Try https://api.example.com/v1, or a port.'; keep = true;}
      } else if (page === 1) {
        const answer = await ask(2, {title: 'Connect a model', question: 'Which API does it speak?', hideCustomInput: true, defaultSelected: [speaks],
          detail: 'Most services speak Chat Completions.', options: protocols});
        if (!answer) {page = 0; continue;}
        speaks = answer.value; page = 2;
      } else {
        const host = hostOf(url);
        const answer = await ask(2, {title: 'Connect a model', question: 'Paste the key for ' + host, secret: true, allowEmpty: true, enterLabel: 'connect', placeholder: 'Nothing, if it needs none', keepDraft: keep,
          detail: 'Sent to this address only. Saved in ~/.logox/auth.json.', ...(error ? {error} : {})});
        if (!answer) {page = 1; error = ''; keep = false; continue;}
        const same = rows.find(row => row.custom && row.baseUrl?.replace(/\/+$/, '') === url);
        const record = withProtocol({name: same?.name ?? routeName(url, rows.map(row => row.name)), base_url: url, kind: 'openai_compat'}, speaks);
        const key = answer.value.trim(), found = await reach(record, key);
        // Some services do not list their models. That is no reason to turn them away: the model is typed by name.
        if (found && ('models' in found || found.error instanceof ConnectionError && found.error.problem === 'list'))
          return {record, key, isNew: true, models: 'models' in found ? found.models : [], label: host};
        error = found ? problemOf(found.error, host) : '';
        keep = !(found && found.error instanceof ConnectionError && found.error.problem === 'key');
      }
    }
  };
  let target: Target | undefined, last = '';
  /** False goes back to the name; `target` stays empty when the person keeps what is there or looks around first. */
  const connect = async (): Promise<boolean> => {
    target = undefined;
    let notice = '';
    for (;;) {
      const rows = (await deps.rows()).filter(row => row.baseUrl), using = deps.current();
      const labelOf = (row: WizardProviderRow) => deps.template(row.name)?.label ?? row.name;
      const answer = await ask(2, {title: 'Connect a model', question: 'Where do your models come from?', hideCustomInput: true, ...(last ? {defaultSelected: [last]} : {}), ...(notice ? {error: notice} : {}), options: [
        ...(using.model ? [option(KEEP, 'Keep ' + displayModelName(using.model), 'In use now')] : []),
        ...rows.map(row => option(row.name, labelOf(row), row.state === 'env-key' ? 'A key is in your environment' : row.state ? 'Connected' : row.account ? 'Sign in with your browser' : row.custom ? row.baseUrl! : 'API key')),
        option(OTHER, 'Another service', 'Any OpenAI or Anthropic compatible address'),
        ...(using.model ? [] : [option(LATER, 'Not now', 'Look around first')]),
      ]});
      notice = '';
      if (!answer) return false;
      last = answer.value;
      if (answer.value === KEEP || answer.value === LATER) return true;
      const row = rows.find(item => item.name === answer.value), label = row ? labelOf(row) : '';
      let next: Target | null = null;
      if (!row) next = await elsewhere(rows);
      else {
        const template = deps.template(row.name), record: WizardProviderRecord = {...fromRow(row), ...(template ? {catalog: true} : {})};
        if (row.account && !row.state && !await deps.signIn(row.name)) continue;
        if (row.account || row.state) {
          const found = await reach(record, undefined);
          if (!found) continue;
          if ('models' in found) next = {record, key: undefined, isNew: false, models: found.models, label};
          else if (row.account) {notice = problemOf(found.error, label); continue;}
          else next = await withKey(record, label, problemOf(found.error, hostOf(record.base_url)));
        } else next = await withKey(record, label);
      }
      if (next) {target = next; return true;}
    }
  };

  const chooseModel = async (): Promise<boolean> => {
    const own = target!, {record, models} = own, starters = deps.template(record.name)?.starters ?? [];
    const chat = models.filter(isConversationalModel), all = chat.length ? chat : models;
    const using = deps.current(), listed = shortlist(all, [...using.provider === record.name && using.model ? [using.model] : [], ...starters]);
    const about = (model: string): string => {
      const {window, price} = deps.facts(record, model);
      return [window ? formatContextWindow(window) + ' context' : '', price ? '$' + price.input + ' / $' + price.output : ''].filter(Boolean).join(' · ');
    };
    let error = '', keep = false;
    for (;;) {
      const answer = await ask(3, {title: 'Choose a model', keepDraft: keep, ...(error ? {error} : {}),
        question: listed.length ? 'Which model should Logox start with?' : 'What is the model called?',
        detail: (!listed.length ? own.label + ' does not list its models, so the name is first tried with your first message.'
          : all.length > listed.length ? own.label + ' has ' + all.length + ' models; type the name of any other.' : '/model changes it at any time.')
          + (listed.some(id => deps.facts(record, id).price) ? ' Prices: dollars per million tokens, in / out.' : ''),
        placeholder: listed.length ? 'Another model by name' : 'Its exact name', ...(listed.length ? {options: listed.map(id => option(id, displayModelName(id), about(id)))} : {})});
      if (!answer) return false;
      const model = answer.value.trim();
      if (models.length && !models.includes(model)) {error = own.label + ' has no model called ' + model + '.'; keep = true; continue;}
      let window: number | undefined;
      if (!deps.facts(record, model).window) {
        const size = await askWindow(model);
        if (size === null) {error = ''; keep = false; continue;}
        window = size;
      }
      const saved = await deps.hold('Saving…', () => deps.connect({record: {...record, default_model: model, ...(!record.catalog && !models.length ? {models: [model]} : {})}, key: own.key, isNew: own.isNew, model, window}).then(() => true, () => false));
      if (saved) return true;
      error = 'This connection could not be saved. Try again.'; keep = false;
    }
  };
  const askWindow = async (model: string): Promise<number | null> => {
    let error = '', keep = false;
    for (;;) {
      const answer = await ask(3, {title: 'Choose a model', question: 'How much can ' + displayModelName(model) + ' read at once?', placeholder: 'Another size, like 64k', keepDraft: keep, ...(error ? {error} : {}),
        detail: 'Its context window, as its maker states it. Logox keeps the conversation inside. If you do not know, leave the first.',
        options: WINDOWS.map(size => option(String(size), formatContextWindow(size) + ' tokens'))});
      if (!answer) return null;
      const size = parseTokenCount(answer.value);
      if (size !== undefined && size >= 4096) return size;
      error = 'Not a size. Try 64k, or 200000.'; keep = true;
    }
  };

  const chooseLook = async (): Promise<boolean> => {
    const look = deps.look;
    if (!look) return true;
    const before = look.current();
    const answer = await ask(4, {title: 'The look', question: 'Night or day?', hideCustomInput: true, defaultSelected: [before], onHighlight: look.show, detail: 'The page behind shows it. /theme changes it at any time.',
      options: [option('moonlight', 'Moonlight', 'The sea at night'), option('morning', 'Morning', 'The same water by day')]});
    if (!answer) {look.show(before); return false;}
    await look.keep(answer.value).catch(() => {});
    return true;
  };
  const chooseCritters = async (): Promise<boolean> => {
    const {critters} = deps, before = critters.shown();
    const answer = await ask(4, {title: 'The look', question: 'Keep the critters?', everyone: true, hideCustomInput: true, enterLabel: 'finish', defaultSelected: [before ? 'on' : 'off'], onHighlight: id => critters.show(id === 'on'),
      detail: 'Each shows what one of the team is doing. /critters calls them or sends them home.',
      options: [option('on', 'Keep them'), option('off', 'A quiet page')]});
    if (!answer) {critters.show(before); return false;}
    await critters.keep(answer.value === 'on').catch(() => {});
    return true;
  };

  try {
    const pages: readonly {readonly run: () => Promise<boolean>; readonly skip?: () => boolean}[] =
      [{run: askName}, {run: connect}, {run: chooseModel, skip: () => !target}, {run: chooseLook, skip: () => !deps.look}, {run: chooseCritters}];
    let at = 0;
    while (at < pages.length) {
      const forward: boolean = await pages[at]!.run();
      if (!forward && at === 0) return 'closed';
      do at += forward ? 1 : -1; while (pages[at]?.skip?.());
    }
    return deps.current().model ? 'connected' : 'later';
  } catch (error) {
    if (error === CLOSED) return 'closed';
    throw error;
  }
}
