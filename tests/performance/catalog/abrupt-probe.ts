import { exactKey } from '../../../src/lib/catalog/database';
import type { Command, Receipt } from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { canonicalJson } from '../../../src/lib/sync/intents';
import { workspaceFixture } from './workspace-fixture';
import { controller, db } from './workspace-opener';
import { profile, uuid } from './workload';

export async function seedCrashFixture() {
  await workspaceFixture(db);
  const session = await CatalogSession.open(db, profile);
  // One real offline command exercises queue equality on the quick path.
  await session.commit(
    session.command({ kind: 'done', id: uuid(500), done: true, version: 0 }),
  );
  return { notes: 602, width: 300, pending: 1 };
}

declare global {
  interface Window {
    abruptPaused?: Command;
    abruptSaved?: string;
  }
}

export function pauseCaptureCommit(markdown: string, afterCommit = false) {
  const original = CatalogSession.prototype.commit;
  CatalogSession.prototype.commit = function (command) {
    const { change } = command;
    if (change.kind !== 'capture' || change.request.markdown !== markdown)
      return original.call(this, command);
    CatalogSession.prototype.commit = original;
    if (afterCommit) {
      return original.call(this, command).then((receipt) => {
        if (receipt.id !== command.id)
          throw Error('Unexpected operation persisted.');
        window.abruptPaused = structuredClone(command);
        return new Promise<Receipt>(() => {});
      });
    }
    // The mounted repository reached commit after reserving this exact
    // request. Hold here without entering its write transaction.
    window.abruptPaused = structuredClone(command);
    return new Promise<Receipt>(() => {});
  };
}

export function watchAcknowledgment(markdown: string) {
  let id: string | undefined;
  controller.subscribe((state) => {
    if (window.abruptSaved) return;
    const pending = state.pendingCaptures[0];
    if (pending?.markdown === markdown) id = pending.id;
    if (
      id &&
      !pending &&
      (state.outcome === 'saved' || state.status === 'Saved') &&
      state.snapshot.window?.order.at(-1) === id
    )
      window.abruptSaved = id;
  });
}

export async function crashQueue(original: number) {
  const { epoch } = (await CatalogSession.open(db, profile)).info;
  const rows = await db.receipts
    .where('[epoch+sequence]')
    .between([epoch, 1], [epoch, original], true, true)
    .toArray();
  if (
    rows.length !== original ||
    rows.some(
      (row, i) => row.sequence !== i + 1 || row.command.change.kind !== 'done',
    )
  )
    throw Error(
      'The original offline queue has a missing or unexpected receipt.',
    );
  // Check all earlier completion outcomes as well as the journal. A
  // receipt alone cannot establish that the change is still applied.
  for (let start = 0; start < rows.length; start += 256) {
    const batch = rows.slice(start, start + 256);
    const headers = await db.headers.bulkGet(
      batch.map((_, i): [string, string] => [
        epoch,
        exactKey(uuid(500 + start + i)),
      ]),
    );
    for (const [i, row] of batch.entries()) {
      const header = headers[i];
      const change = row.command.change;
      if (
        !header ||
        change.kind !== 'done' ||
        change.id !== uuid(500 + start + i) ||
        header.epoch !== epoch ||
        header.id !== change.id ||
        header.done !== change.done ||
        header.updatedAt !== row.command.at
      )
        throw Error('A queued completion is missing from the saved notes.');
    }
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalJson(rows)),
  );
  return {
    epoch,
    original,
    completions: rows.length,
    digest: new Uint8Array(digest).toHex(),
  };
}

export async function inspectCrash(
  saved: string,
  held?: string,
  receiptSequence?: number,
) {
  const session = await CatalogSession.open(db, profile);
  const { epoch, sequence, items, pending, recovery } = session.info;
  const [item] = await session.lookup([saved]);
  const [order, receipt, receipts, heldHeader, heldSource] = await Promise.all([
    db.orders.get([epoch, uuid(0)]),
    db.receipts
      .where('[epoch+sequence]')
      .equals([epoch, receiptSequence ?? sequence])
      .first(),
    db.receipts.count(),
    held ? db.headers.get([epoch, exactKey(held)]) : undefined,
    held ? db.sources.get([epoch, exactKey(held)]) : undefined,
  ]);
  return {
    item,
    receipt,
    receipts,
    items,
    pending,
    sequence,
    recovery: recovery ?? 0,
    holds: session.interrupted,
    width: order?.ids.length,
    last: order?.ids.at(-1),
    penultimate: order?.ids.at(-2),
    copies: order?.ids.filter((id) => id === saved).length,
    heldCopies: held ? order?.ids.filter((id) => id === held).length : 0,
    heldWritten: !!heldHeader || !!heldSource,
  };
}
