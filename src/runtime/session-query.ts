import {galleryPosition} from '../commands/gallery.js';

/** Local reads shared by slash commands and embedded clients. Exact matches only:
 * a template, an arbitrary argument or a settings editor must not enter this lane. */
const queries = {
  '/status': 'status', '/config': 'config', '/help': 'help', '/commands': 'help',
  '/workbench': 'workbench', '/workbench team': 'workbench team', '/workbench me': 'workbench me',
  '/usage': 'usage', '/cost': 'usage',
} as const;

export type SessionQuery = typeof queries[keyof typeof queries];

export function sessionQuery(input: string): SessionQuery | undefined {
  const key = input.trim().toLowerCase();
  return Object.hasOwn(queries, key) ? queries[key as keyof typeof queries] : undefined;
}

/** Only opening a local view may bypass a pending submission. Buttons in the view
 * are separate actions and never inherit a read exemption. */
type LocalCommand =
  | {kind: 'query'; query: SessionQuery}
  | {kind: 'jobs' | 'notices' | 'ensemble' | 'skills' | 'sessions'}
  | {kind: 'gallery'; address: string}
  | {kind: 'team' | 'sidebar'; argument: string};

export function localCommand(input: string): LocalCommand | undefined {
  const text = input.trim();
  if (!text.startsWith('/')) return;
  const query = sessionQuery(text);
  if (query) return {kind: 'query', query};
  if (text === '/resume') return {kind: 'sessions'};
  const gallery = /^\/gallery(?:[ \t]+([^\s]+))?$/i.exec(text);
  if (gallery && galleryPosition(gallery[1] ?? '')) return {kind: 'gallery', address: gallery[1] ?? ''};
  switch (text.toLowerCase()) {
    case '/jobs': return {kind: 'jobs'};
    case '/notices': return {kind: 'notices'};
    case '/ensemble': return {kind: 'ensemble'};
    case '/skills': return {kind: 'skills'};
  }
  const view = /^\/(team|sidebar)(?:\s+([\s\S]*))?$/i.exec(text);
  if (view) return {kind: view[1]!.toLowerCase() === 'team' ? 'team' : 'sidebar', argument: view[2] ?? ''};
}
