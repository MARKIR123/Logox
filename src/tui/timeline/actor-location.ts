import type {SceneAction} from './scene.js';

interface ActorRow {
  readonly messageId: string;
  readonly actorId?: string;
  readonly ownerId?: string;
  readonly action?: Pick<SceneAction, 'owner'>;
  readonly hits?: readonly {readonly action?: Pick<SceneAction, 'owner'>}[];
}

/** Locate the latest actor card using the owners carried by its row and actions. */
export function findLatestActorRowIndex(rows: readonly ActorRow[], actorId: string): number {
  const target = actorId.toLowerCase();
  const matches = (owner: string | undefined) => Boolean(owner && owner.toLowerCase() === target);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) continue;
    if (matches(row.actorId) || matches(row.ownerId) || matches(row.action?.owner)
      || row.hits?.some(hit => matches(hit.action?.owner))) return i;
  }
  return -1;
}
