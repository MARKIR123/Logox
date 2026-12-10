import {appendFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import type {PersistedRecord} from './guard.js';
/** Appends approval records to `<sessions>/<id>/permissions.jsonl`, one JSON line each; failures are ignored because the journal is diagnostic only. */
export function permissionJournal(sessionsDir: string): (sessionId: string, entry: PersistedRecord) => void {
  let chain: Promise<unknown> = Promise.resolve();
  return (sessionId, entry) => {
    const directory = join(sessionsDir, sessionId);
    chain = chain.then(() => mkdir(directory, {recursive: true})).then(() => appendFile(join(directory, 'permissions.jsonl'), JSON.stringify({version: 1, ...entry}) + '\n')).catch(() => {});
  };
}
