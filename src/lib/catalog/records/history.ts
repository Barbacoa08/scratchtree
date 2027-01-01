import { groupRowId, projectGroups } from '../../sync/group-metadata';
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

// V8 stored its pointer and optional group metadata in the same table.
// Only the pointer has preparation and release controls. Never replay frozen
// memberships into the current Catalog.
export async function retainedRelease(
  issuer: string,
  namespace: string,
  account: string,
  libraries: unknown[],
  payload: (id: string) => Promise<unknown>,
) {
  if (!libraries.length) return undefined;
  check(libraries.length <= 2);
  const frozen = privateRows(libraries, account);
  const pointer = frozen.get(namespace);
  check(
    pointer && typeof pointer.epoch === 'string' && pointer.epoch.length > 0,
  );
  const epoch = pointer.epoch;
  check(equal(pointer, { id: namespace, epoch }));
  if (frozen.size === 2) {
    const metadata = frozen.get(groupRowId(epoch));
    check(metadata);
    projectGroups(metadata, epoch, []);
  }
  const prepId = 'b1-' + namespace,
    releaseId = 'r1-' + namespace;
  const [prep, release] = await Promise.all([
    payload(prepId),
    payload(releaseId),
  ]);
  validateCloudReceipt(prep, issuer, prepId);
  check(epoch === prep.epoch && equal(release, { ...prep, id: releaseId }));
  return prep;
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
  const prep = await retainedRelease(
    issuer,
    ns,
    account,
    libraries,
    async (id) => rows.get(id),
  );
  const publications = new Set<string>();
  const blocks: Slot[] = [];
  const records = [];
  const count = rows.size - (prep ? 2 : 0);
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
  if (prep) {
    const seed = blocks[0];
    check(
      seed &&
        seed.sources.every((source) => source === seed.head.id) &&
        (await digest(seed)) === prep.seed,
    );
  }
  return { blocks, records };
}
