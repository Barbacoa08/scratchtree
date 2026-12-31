import { directEntries, itemLocation } from '../domain/hierarchy';
import { deletionDescendants } from '../domain/items';
import type { Location } from '../domain/notes';
import type { DeleteAttempt } from '../platform/workspace';
import { canonicalJson, historyOperationId } from '../sync/intents';
import { exactKey, type Command } from './database';
import type { CatalogSession } from './session';
import type { StructuralIntent } from './structure-intent';
import { compactIntent } from './structure-receipt';
import type { WorkspaceWindows } from './workspace-windows';

function check(valid: unknown): asserts valid {
  if (!valid)
    throw Error('The saved hierarchy changed. Review the action again.');
}

export async function captureDeletion(
  session: CatalogSession,
  id: string,
): Promise<DeleteAttempt> {
  const snapshot = await session.readStructure();
  const target = snapshot.items.find((item) => item.id === id);
  check(target);
  const from = itemLocation(snapshot.items, id);
  check(from.scope === 'live');
  return {
    id: crypto.randomUUID(),
    from,
    before: directEntries(snapshot, from).map((item) => item.id),
    trash: directEntries(snapshot, { scope: 'trash', itemId: null }).map(
      (item) => item.id,
    ),
    deletedAt: Math.max(Date.now(), target.updatedAt + 1),
    descendants: deletionDescendants(snapshot, id),
  };
}

// Operation IDs are supplied by the controller for history-bearing writes.
// Other commands can lose a view acknowledgment too. Accept the exact last
// receipt only while no subsequent saved command has superseded it.
export async function structuralCommand(
  session: CatalogSession,
  input: StructuralIntent,
): Promise<Command> {
  const command = session.command({ kind: 'structure', intent: input });
  check(command.change.kind === 'structure');
  const { intent } = command.change;
  const id =
    historyOperationId(intent) ??
    (intent.kind === 'createChildTree' ? intent.request.id : undefined);
  const { epoch, sequence } = command.bound;
  if (id !== undefined) command.id = id;
  const previous = id
    ? await session.db.receipts.get([epoch, exactKey(id)])
    : sequence
      ? await session.db.receipts
          .where('[epoch+sequence]')
          .equals([epoch, sequence])
          .first()
      : undefined;
  if (
    previous &&
    previous.result.revision < (session.info.incomingRevision ?? 0)
  ) {
    check(id === undefined);
    return command;
  }
  if (previous) {
    const prior = previous.command;
    const matches =
      prior.change.kind === 'structure-proof'
        ? canonicalJson(prior.change.intent) ===
          canonicalJson(compactIntent(intent))
        : prior.change.kind === 'structure' &&
          prior.change.intent.kind === intent.kind &&
          canonicalJson(prior.change.intent) === canonicalJson(intent);
    if (id !== undefined) check(matches && previous.sequence === sequence);
    if (matches) {
      // commit checks every reconstructed field and proof digest before an
      // existing receipt may acknowledge this request.
      return { ...command, id: prior.id, bound: prior.bound, at: prior.at };
    }
  }
  return command;
}

function nextEntry(before: string[], ids: string[], after: string[]) {
  const removed = new Set(ids);
  const index = before.findIndex((id) => removed.has(id));
  if (index >= 0) return after[Math.min(index, after.length - 1)];
}

// Neither purge nor restore stores a sibling order in its intent. Capture
// the surviving neighbor while the old order is still authoritative.
export async function removalNeighbor(
  session: CatalogSession,
  current: Location,
  a: StructuralIntent,
) {
  if (a.kind !== 'purgeItem' && a.kind !== 'restoreItem') return;
  const at = a.kind === 'purgeItem' ? a.request.location : current;
  if (at.scope !== 'trash') return;
  const ids =
    a.kind === 'restoreItem'
      ? [a.id]
      : 'ids' in a.request
        ? a.request.ids
        : [a.request.id];
  const { order } = await session.displayOrder(at);
  const removed = new Set(ids);
  let previous: string | undefined;
  let found = false;
  for (const id of order) {
    if (removed.has(id)) found = true;
    else if (found) return id;
    else previous = id;
  }
  if (found) return previous;
}

// Re-read the destination after commit. A structural operation can remove
// every mounted card or change the scope of the current tree.
export async function loadAfterStructure(
  session: CatalogSession,
  views: WorkspaceWindows,
  a: StructuralIntent,
  neighbor?: string,
) {
  let location: Location = views.current();
  let hint: string | undefined;
  switch (a.kind) {
    case 'transitionLocation':
      return views.load(
        a.request.to,
        a.request.expectedChildId,
        a.request.windowFocus,
      );
    case 'createChildTree':
      if (a.request.leave)
        return views.load({
          scope: a.request.parent.scope,
          itemId: a.request.id,
        });
      hint = a.request.id;
      break;
    case 'deleteItem': {
      const t = a.attempt!;
      if (a.leave && location.itemId === a.leave.itemId) location = t.from;
      hint = nextEntry(
        t.before,
        [a.id],
        t.before.filter((id) => id !== a.id),
      );
      break;
    }
    case 'purgeItem':
      hint = neighbor;
      if (
        location.itemId !== null &&
        a.request.expectedSubtreeIds.includes(location.itemId)
      )
        location = a.request.location;
      break;
    case 'moveItems': {
      const r = a.request;
      hint =
        r.from.itemId === r.to.itemId && r.from.scope === r.to.scope
          ? r.ids[0]
          : nextEntry(r.beforeFrom, r.ids, r.afterFrom);
      break;
    }
    case 'reorderItem':
      hint = a.request.id;
      break;
    case 'applyHistory':
      hint = a.request.edit.ids[0];
      break;
    case 'promoteItem':
    case 'restoreItem':
      hint = neighbor ?? a.id;
      break;
    case 'undoDelete':
      hint = a.request.ids[0];
      break;
  }
  const target = await session.resolveLocation(location);
  return views.load(target, undefined, hint);
}
