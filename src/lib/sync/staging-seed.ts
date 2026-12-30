import { utf8Bytes } from '../domain/utf8';
import { snapshotOf, type Transfer } from './detached';
import { initialGroupRow } from './group-metadata';
import { orderRows, toSharedItem } from './representation';

// The hosted rehearsal rejected a valid V8 backup when the first SDK push
// included over 10 MiB of application rows. This is a staging precaution,
// not a measured HTTP limit or a per-account storage allowance. The SDK adds
// request framing and metadata. Smaller requests can still fail.
const stagingBudget = 10 * 1024 * 1024;
export function initialUploadBytes(
  account: string,
  { epoch, backup, purges }: Pick<Transfer, 'epoch' | 'backup' | 'purges'>,
) {
  const size = (value: unknown) => utf8Bytes(JSON.stringify(value));
  let bytes = size({ id: account, epoch });
  for (const item of backup.library.items)
    bytes += size(toSharedItem(item, epoch));
  for (const row of orderRows(snapshotOf(backup), epoch)) bytes += size(row);
  const group = initialGroupRow(epoch, backup.library);
  if (group) bytes += size(group);
  for (const marker of purges) {
    // Repository.persist submits both the note key and the deletion fact.
    bytes += size([epoch, marker.id]) + size(marker);
  }
  return bytes;
}

export function checkStagingSeed(account: string, transfer: Transfer) {
  if (initialUploadBytes(account, transfer) >= stagingBudget)
    throw Error(
      'This first upload is too large for staging. Your notes are still on this device. Choose Cancel sync setup to keep working locally.',
    );
}
