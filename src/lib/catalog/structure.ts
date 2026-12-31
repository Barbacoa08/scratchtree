import * as rules from '../domain/items';
import type { WorkspaceSnapshot } from '../domain/notes';
import { LIMITS } from './database';
import { TransferValidation } from './transfer-validation';

// Use the same hierarchy, ownership, ordering, and manifest checks on both
// sides of a structural write as on transfer. The source and draft byte
// accounting stays in the transaction, independent of this projection.
export function structuralOrders(snapshot: WorkspaceSnapshot, epoch: string) {
  if (snapshot.window || snapshot.drafts.length)
    throw Error('Expected complete catalog metadata.');
  const { groups, undoDeleteIds } = snapshot;
  const validation = new TransferValidation({
    undoDeleteIds,
    ...(groups && { groups }),
  });
  for (const item of snapshot.items) validation.accept(['item', item]);
  return validation.finish(epoch);
}

export const catalogStructure: rules.StructuralPolicy = {
  maxItems: LIMITS.items,
  validate(snapshot) {
    structuralOrders(snapshot, '');
  },
};
