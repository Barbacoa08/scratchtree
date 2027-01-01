import { digest, libraryIdForUser } from '../../sync/intents';
import {
  catalogSlotId,
  privateCatalogRow,
  validateCatalogSlot,
  type Slot,
} from '../cloud-head';
import { validateCloudReceipt } from '../cloud-release';
import { check } from '../transfer-validation';
import { equal } from '../cloud-journal';
import { recordSlot } from './receipt';

function privateRows(input: unknown[], account: string) {
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of input) {
    check(
      row &&
        typeof row === 'object' &&
        'id' in row &&
        typeof row.id === 'string' &&
        !rows.has(row.id),
    );
    rows.set(row.id, privateCatalogRow(row, row.id, account));
  }
  return rows;
}

// Keep the original contiguous sequence. The old cloud-only transfer left
// a frozen library pointer and two signed-off release rows outside the slots.
export async function recordHistory(
  issuer: string,
  account: string,
  libraries: unknown[],
  slots: unknown[],
) {
  const ns = await libraryIdForUser(account);
  const rows = privateRows(slots, account);
  const pointers = privateRows(libraries, account);
  const publications = new Set<string>();
  const blocks: Slot[] = [];
  const records = [];
  const prepId = 'b1-' + ns,
    releaseId = 'r1-' + ns;
  const count = rows.size - (pointers.size ? 2 : 0);
  let library: string | undefined;
  for (let revision = 1; revision <= count; revision++) {
    const id = catalogSlotId(ns, revision);
    const row = rows.get(id);
    check(row);
    if (row.format === 4) {
      records.push(recordSlot(row, account, revision));
    } else {
      check(!records.length);
      validateCatalogSlot(row, id, revision, account);
      blocks.push(row);
    }
    const head = records.at(-1)?.head ?? blocks.at(-1)!.head;
    library ??= head.library;
    check(library === head.library && !publications.has(head.id));
    publications.add(head.id);
  }
  if (pointers.size) {
    const prep = rows.get(prepId);
    validateCloudReceipt(prep, issuer, prepId);
    const seed = blocks[0];
    check(
      pointers.size === 1 &&
        equal(pointers.get(ns), { id: ns, epoch: prep.epoch }) &&
        equal(rows.get(releaseId), { ...prep, id: releaseId }) &&
        seed &&
        seed.sources.every((source) => source === seed.head.id) &&
        (await digest(seed)) === prep.seed,
    );
  }
  return { blocks, records };
}
