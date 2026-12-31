import { libraryIdForUser, canonicalJson } from '../sync/intents';
import { check, integer } from './transfer-validation';
import {
  catalogSlotId,
  discoverCatalogHead,
  validateCatalogSlot,
  type Slot,
} from './cloud-head';
import {
  ALLOWANCE,
  partStart,
  partEnd,
  chunkDigest,
  validateHead,
  validateProposal,
  validCatalogAccount,
  type CatalogPort,
  type Head,
  type Proposal,
  type PublishResult,
} from './cloud-protocol';

export type { Slot } from './cloud-head';

export interface CatalogStorage {
  authority?(): Promise<Slot | undefined>;
  confirmUnprepared?(): Promise<void>;
  slot(key: string, signal?: AbortSignal): Promise<unknown>;
  add(slot: Slot): Promise<void>;
  read(key: string): Promise<Uint8Array | null>;
  present?(key: string, size: number): Promise<boolean>;
  put(key: string, data: Uint8Array): Promise<void>;
  remove(key: string, signal?: AbortSignal): Promise<void>;
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function block(source: string, digest: string) {
  return 'p1-' + source + '-' + digest;
}
function keysFor(slot: Slot) {
  return slot.sources.map((id, i) => block(id, slot.head.chunks[i]));
}
async function verifyPart(p: Proposal, i: number, bytes: Uint8Array | null) {
  check(
    integer(i) &&
      i < p.chunks.length &&
      bytes instanceof Uint8Array &&
      bytes.length === partEnd(p, i) - partStart(p, i) &&
      (await chunkDigest(bytes)) === p.chunks[i],
    'A catalog part could not be verified.',
  );
  return bytes;
}

// Only inherit an object referenced by the immediate predecessor. A retired
// key can never re-enter a later revision through ordinary clients. Keep old
// receipts to identify a losing upload even after a newer commit wins.
export function dexieCatalog(
  account: string,
  storage: CatalogStorage,
  floor?: Head,
): CatalogPort {
  check(validCatalogAccount(account));
  if (floor) validateHead(floor, account);
  const namespace = libraryIdForUser(account);
  const name = async (revision: number) =>
    catalogSlotId(await namespace, revision);
  let latest = floor;
  let verified: Slot | undefined;
  let anchor: Slot | undefined;
  async function read(revision: number, signal?: AbortSignal) {
    if (revision === 1 && anchor) return anchor;
    const key = await name(revision);
    const slot = await storage.slot(key, signal);
    if (slot !== null) validateCatalogSlot(slot, key, revision, account);
    return slot;
  }
  async function head() {
    const seed = await storage.authority?.();
    if (anchor) check(same(seed, anchor));
    anchor = seed;
    const current = await discoverCatalogHead(read, latest);
    if (seed) check(current?.head.library === seed.head.library);
    if (!current) return null;
    if (!seed) await storage.confirmUnprepared?.();
    verified = current;
    latest = current.head;
    return current.head;
  }
  async function plan(p: Proposal, signal?: AbortSignal) {
    validateProposal(p, account);
    const previous = p.base === 0 ? null : await read(p.base, signal);
    check(!p.base || previous?.head.library === p.library);
    const refs = new Map(
      previous?.head.chunks.map((digest, index) => [
        digest,
        previous.sources[index],
      ]),
    );
    return {
      previous,
      sources: p.chunks.map((hash) => refs.get(hash) ?? p.id),
    };
  }
  async function part(slot: Slot, i: number) {
    check(integer(i) && i < slot.sources.length);
    const key = block(slot.sources[i], slot.head.chunks[i]);
    return verifyPart(slot.head, i, await storage.read(key));
  }
  async function retire(keys: string[]) {
    // The on-device pending proposal is the retry record. Never release
    // it while an idempotent DELETE is outstanding, even after publication.
    for (const key of new Set(keys)) await storage.remove(key);
  }
  async function outcome(
    p: Proposal,
    slot: Slot,
    previous: Slot | null,
    expected: Slot,
  ): Promise<PublishResult> {
    if (slot.head.id !== p.id) {
      check(!slot.sources.includes(p.id));
      await retire(
        keysFor(expected).filter((_, i) => expected.sources[i] === p.id),
      );
      return { status: 'stale', head: slot.head };
    }
    check(same(slot, expected), 'Upload identity changed.');
    if (previous) {
      const current = new Set(keysFor(slot));
      await retire(keysFor(previous).filter((k) => !current.has(k)));
    }
    return { status: 'accepted', head: slot.head };
  }
  return {
    head,
    reuseParts: true,
    async prepare(p) {
      const { sources, previous } = await plan(p);
      if (await read(p.base + 1)) return [];
      const missing: number[] = [];
      const seen = new Set<string>();
      for (const [i, hash] of p.chunks.entries()) {
        const key = block(sources[i], hash);
        if (seen.has(key)) continue;
        seen.add(key);
        if (sources[i] !== p.id) continue;
        const bytes = await storage.read(key);
        if (!bytes) {
          missing.push(i);
          continue;
        }
        await verifyPart(p, i, bytes);
      }
      // Computing a large proposal and checking its blocks may take long
      // enough for another installation to create a V8 library.
      if (missing.length) {
        const seed = await storage.authority?.();
        if (anchor) check(same(seed, anchor));
        if (seed)
          check(
            p.base > 0 &&
              p.library === seed.head.library &&
              (p.base !== 1 || same(seed, previous)),
          );
      }
      return missing;
    },
    async put(p, i, bytes) {
      validateProposal(p, account);
      await verifyPart(p, i, bytes);
      const key = block(p.id, p.chunks[i]);
      await storage.put(key, bytes);
      // Verify after all puts, immediately before submitting the slot.
    },
    async publish(p, bytes, beforeInsert) {
      check(typeof bytes === 'number' && integer(bytes) && bytes <= ALLOWANCE);
      const { previous, sources } = await plan(p);
      const revision = p.base + 1;
      const expected: Slot = {
        id: await name(revision),
        head: { ...p, revision, bytes },
        sources,
      };
      const winner = await read(revision);
      if (winner) return outcome(p, winner, previous, expected);
      // Check each new object in full at publication time. An inherited
      // immutable key was already checked against the predecessor. Probe
      // its continued presence, falling back to a complete read if needed.
      const checked = new Set<string>();
      for (const [i, key] of keysFor(expected).entries()) {
        if (checked.has(key)) continue;
        if (
          sources[i] === p.id ||
          !(await storage.present?.(key, partEnd(p, i) - partStart(p, i)))
        )
          await part(expected, i);
        checked.add(key);
      }
      // The SDK can decorate its input with owner and realm metadata.
      await beforeInsert?.();
      await storage.add(structuredClone(expected));
      const actual = await read(revision);
      check(actual, 'Publication has not been verified.');
      return outcome(p, actual, previous, expected);
    },
    async retireAbandoned(p, retired, signal) {
      validateProposal(p, account);
      const winner = await read(p.base + 1, signal);
      if (!winner) return retired;
      const { revision: _, bytes: __, ...accepted } = winner.head;
      if (accepted.id === p.id) {
        check(same(accepted, p), 'Upload identity changed.');
        return null;
      }
      const { previous, sources } = await plan(p, signal);
      // A different immutable winner is the positive proof. The observed
      // slot and its predecessor cannot carry keys from this losing upload.
      check(!p.base || accepted.library === p.library);
      check(
        !winner.sources.includes(p.id) && !previous?.sources.includes(p.id),
      );
      const keys = [
        ...new Set(
          p.chunks.flatMap((hash, i) =>
            sources[i] === p.id ? [block(p.id, hash)] : [],
          ),
        ),
      ];
      check(integer(retired) && retired <= keys.length);
      const end = Math.min(keys.length, retired + 8);
      for (let i = retired; i < end; i++) {
        if (signal.aborted) return i;
        try {
          await storage.remove(keys[i], signal);
        } catch {
          return i;
        }
      }
      return end === keys.length ? null : end;
    },
    async get(h, i, prior) {
      validateHead(h, account);
      const slot =
        verified && same(h, verified.head) ? verified : await read(h.revision);
      check(slot && same(h, slot.head));
      if (prior && slot.sources[i] !== h.id && storage.present) {
        const bytes = await verifyPart(h, i, prior);
        if (
          await storage.present(
            block(slot.sources[i], h.chunks[i]),
            bytes.length,
          )
        )
          return bytes;
      }
      return part(slot, i);
    },
  };
}
