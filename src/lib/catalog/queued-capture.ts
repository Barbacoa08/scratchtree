import { canonicalJson } from '../sync/intents';
import {
  advanceIndex,
  exactKey,
  indexHeader,
  indexManifest,
  type Command,
  type Receipt,
} from './database';
import type { CatalogSession } from './session';

function requireMatch(condition: unknown): asserts condition {
  if (!condition)
    throw Error('The queued submission changed. Keep its recovery copy.');
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

// A reserved append can follow the exact earlier submissions from the same
// composer. An unrelated write, even a checkpoint, breaks this proof. Never
// silently rebind an edit, an unreserved command, or work from a retired view.
export async function rebindQueuedCapture(
  session: CatalogSession,
  original: Command,
  preceding: readonly Receipt[],
): Promise<Command> {
  requireMatch(session.ownsQueue(original.id, preceding));
  const db = session.db;
  const target = session.bound;
  const command = structuredClone(original);
  const chain = structuredClone(preceding);
  requireMatch(command.change.kind === 'capture' && chain.length > 0);
  const request = command.change.request;
  const epoch = command.bound.epoch;
  const id = exactKey(command.id);

  return db.transaction(
    'rw',
    [db.manifest, db.holds, db.receipts],
    async () => {
      const active = indexManifest(await db.manifest.get('active'), target);
      requireMatch(same(indexHeader(active), target));
      const hold = await db.holds.get([epoch, id]);
      requireMatch(
        hold?.epoch === epoch &&
          hold.id === id &&
          !(await db.receipts.get([epoch, id])),
      );
      // The live repository timestamps a waiting note when its turn arrives.
      // Keep that timestamp on a repeated request, including a lost reply.
      const updated = {
        ...command,
        bound: target,
        at: hold.queuedAt === undefined ? Date.now() : hold.command.at,
      };
      requireMatch(
        // A draft checkpoint can advance a later hold through an earlier
        // receipt before its own turn. It must match the current stored
        // command exactly, or be a retry of the same completed binding.
        same(hold.command, command) ||
          (hold.queuedAt === command.at && same(hold.command, updated)),
      );
      let cursor = command.bound;
      let revision = -1;
      for (const receipt of chain) {
        const earlier = receipt.command.change;
        requireMatch(
          earlier.kind === 'capture' &&
            same(earlier.request.location, request.location) &&
            earlier.request.draft.key === request.draft.key &&
            earlier.request.draft.revision > revision &&
            earlier.request.draft.revision < request.draft.revision &&
            same(receipt.command.bound, cursor) &&
            same(await db.receipts.get([epoch, exactKey(receipt.id)]), receipt),
        );
        revision = earlier.request.draft.revision;
        cursor = advanceIndex(cursor, receipt);
      }
      requireMatch(same(cursor, target));
      if (!same(hold.command, updated))
        await db.holds.put({
          ...hold,
          queuedAt: hold.queuedAt ?? command.at,
          command: updated,
        });
      return updated;
    },
  );
}
