import {createHash} from 'node:crypto';
import {packageRevisions} from './skill-revisions.js';

/** Raw content identity for both discovery and use, independent of the path. */
export function skillRevision(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Only user files at a shipped location can be automatic copies. Never infer ownership from a name. */
export function isPackageCopy(path: string, revision: string, packaged: ReadonlyMap<string, string>): boolean {
  const current = packaged.get(path);
  return current !== undefined && !path.endsWith('.reference.md') &&
    (current === revision || packageRevisions.get(path)?.includes(revision) === true);
}
