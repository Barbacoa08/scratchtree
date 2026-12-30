// Fail the receipt insertion after provisional changes to the order, source,
// and draft tables. The IndexedDB transaction must roll back all of them.
import { controller, db } from './workspace-opener';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { profile, uuid } from './workload';
import { composeKey } from '../../../src/lib/domain/hierarchy';

export function simulateFullDisk(at = 1) {
  let calls = 0;
  const fail = () => {
    if (++calls !== at) return;
    db.receipts.hook('creating').unsubscribe(fail);
    throw new DOMException('Synthetic storage pressure.', 'QuotaExceededError');
  };
  db.receipts.hook('creating', fail);
}

export async function inspectPressure(ids: string[]) {
  const session = await CatalogSession.open(db, profile);
  const owner = uuid(0);
  const { epoch, pending, items } = session.info;
  const draft = await db.drafts.get([epoch, composeKey(owner)]);
  const order = await db.orders.get([epoch, owner]);
  const holds = await db.holds.where('epoch').equals(epoch).toArray();
  const receipts = await db.receipts
    .where('[epoch+sequence]')
    .between([epoch, 1], [epoch, session.bound.sequence], true, true)
    .reverse()
    .limit(ids.length)
    .toArray();
  const entries = await Promise.all(
    ids.map(async (id) => {
      const key: [string, string] = [epoch, id];
      const [header, source] = await Promise.all([
        db.headers.get(key),
        db.sources.get(key),
      ]);
      const held = holds.find(
        ({ command: { change } }) =>
          change.kind === 'capture' && change.request.id === id,
      );
      const receipt = receipts.find(
        ({ command: { change } }) =>
          change.kind === 'capture' && change.request.id === id,
      );
      const heldChange = held?.command.change;
      return {
        id,
        parentId: header?.parentId,
        markdown: source?.markdown,
        held:
          heldChange?.kind === 'capture'
            ? heldChange.request.markdown
            : undefined,
        copies: order?.ids.filter((item) => item === id).length,
        logged: !!receipt,
      };
    }),
  );
  return {
    entries,
    items,
    pending,
    order: order?.ids.length,
    draft: draft?.markdown,
    holds: await db.holds.count(),
    receipts: await db.receipts.count(),
  };
}

export function submitNow(inputs: string[], draft: string) {
  const key = controller.state.activeKey;
  if (key !== composeKey(uuid(0))) throw Error('Unexpected capture context.');
  const ids = inputs.map((input) => {
    controller.editSource(input);
    const submitted = controller.submit(key);
    if (!submitted.capture) throw Error('Failed to submit burst');
    return submitted.capture.id;
  });
  controller.editSource(draft);
  return ids;
}

export {
  crashQueue,
  inspectCrash,
  pauseCaptureCommit,
  seedCrashFixture,
  watchAcknowledgment,
} from './abrupt-probe';
