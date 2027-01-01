import { uuid } from '../domain/validation';
import { canonicalJson } from '../sync/intents';
import { validateHead, type Head } from './cloud-protocol';
import { check, fields } from './transfer-validation';

// Slots are small immutable publication records. Staged transfers publish
// only a slot. Single-block replacements can include parts in the same write.
export interface Slot {
  id: string;
  head: Head;
  sources: string[];
}

export const CATALOG_SLOT_BYTES = 64 * 1024;
export const catalogSlotKey = /^s1-[a-f0-9]{64}-[1-9][0-9]{0,15}$/;

export function catalogSlotId(namespace: string, revision: number) {
  check(Number.isSafeInteger(revision) && revision > 0);
  const key = `s1-${namespace}-${revision}`;
  check(catalogSlotKey.test(key));
  return key;
}

export function privateCatalogRow(
  value: unknown,
  key: string,
  account: string,
) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  const { owner, realmId, ...payload } = value as Record<string, unknown>;
  check(
    payload.id === key &&
      realmId === account &&
      (!Object.hasOwn(value, 'owner') || owner === account),
  );
  return payload;
}

export function validateCatalogSlot(
  value: unknown,
  key: string,
  revision: number,
  account: string,
): asserts value is Slot {
  check(fields(value, ['id', 'head', 'sources']));
  const slot = value as Slot;
  check(slot.id === key);
  validateHead(slot.head, account);
  check(
    slot.head.revision === revision &&
      Array.isArray(slot.sources) &&
      slot.sources.length === slot.head.chunks.length,
  );
  for (const source of slot.sources)
    check(uuid(source) && source === source.toLowerCase());
}

/** Discover the head through sequential exact reads of the contiguous slots. */
export async function discoverCatalogHead<
  T extends { head: { library: string; revision: number } },
>(read: (revision: number) => Promise<T | null>, floor?: T['head']) {
  let revision = floor?.revision ?? 1;
  let current = await read(revision);
  if (floor)
    check(current && canonicalJson(current.head) === canonicalJson(floor));
  if (!current) return null;
  let step = 1;
  for (;;) {
    const next = await read(revision + step);
    if (!next) break;
    check(next.head.library === current.head.library);
    current = next;
    revision += step;
    step *= 2;
  }
  while (step > 1) {
    step /= 2;
    const next = await read(revision + step);
    if (next) {
      check(next.head.library === current.head.library);
      current = next;
      revision += step;
    }
  }
  return current;
}
