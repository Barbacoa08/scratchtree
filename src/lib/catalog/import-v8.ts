import { MAX_ENVELOPE } from '../domain/notes';
import { validateCloudBackup } from '../sync/backup';
import { TransferValidation, check } from './transfer-validation';
import type { LibraryInput } from './transfer';

// Only an explicitly picked current-format file crosses the profile boundary.
// The V8 validator and byte limit apply before the catalog's own constraints.
export async function reviewV8(file: File) {
  check(file.size <= MAX_ENVELOPE, 'Backup exceeds the 10 MiB capacity.');
  const bytes = await file.arrayBuffer();
  const backup = validateCloudBackup(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
  if ('code' in backup) throw Error(backup.message);
  const { library, device } = backup;
  const input: LibraryInput = { ...library, ...device };
  const validation = new TransferValidation({
    ...(library.groups !== undefined && { groups: library.groups }),
    undoDeleteIds: device.undoDeleteIds,
  });
  for (const item of library.items) validation.accept(['item', item]);
  for (const draft of device.drafts) validation.accept(['draft', draft]);
  for (const id of library.purgedIds) validation.accept(['purge', id, 0]);
  for (const record of device.recovery) validation.accept(['recovery', record]);
  const { summary } = validation.validateTransfer('');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const checksum = Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
  return { input, summary: { ...summary, checksum } };
}
