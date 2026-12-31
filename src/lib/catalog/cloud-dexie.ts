import { libraryIdForUser, canonicalJson } from '../sync/intents';
import { uuid } from '../domain/validation';
import { check, fields, integer } from './transfer-validation';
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

// A slot is small immutable publication metadata. Large staged objects use
// the user-scoped data API and are never included in the SDK schema here.
export interface Slot {
  id: string;
  head: Head;
  sources: string[];
}
export interface CatalogStorage {
  slot(key: string): Promise<Slot | null>;
  add(slot: Slot): Promise<void>;
  read(key: string): Promise<Uint8Array | null>;
  present?(key: string, size: number): Promise<boolean>;
  put(key: string, data: Uint8Array): Promise<void>;
  remove(key: string): Promise<void>;
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function verify(slot: Slot, key: string, revision: number, account: string) {
  check(fields(slot, ['id', 'head', 'sources']) && slot.id === key);
  validateHead(slot.head, account);
  check(
    slot.head.revision === revision &&
      Array.isArray(slot.sources) &&
      slot.sources.length === slot.head.chunks.length,
  );
  for (const id of slot.sources) check(uuid(id) && id === id.toLowerCase());
}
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
  const name = async (n: number) => 's1-' + (await namespace) + '-' + n;
  let latest = floor;
  let verified: Slot | undefined;
  async function read(n: number) {
    check(integer(n) && n > 0);
    const key = await name(n);
    const slot = await storage.slot(key);
    if (slot !== null) verify(slot, key, n, account);
    return slot;
  }
  async function head() {
    // Exact lookups avoid treating a truncated collection or local SDK view
    // as authoritative. Cold lookup is logarithmic, a warm check reads two slots.
    let n = latest?.revision ?? 1;
    let current = await read(n);
    if (latest) check(current && same(current.head, latest));
    if (!current) return null;
    let step = 1;
    for (;;) {
      const next = await read(n + step);
      if (!next) break;
      check(next.head.library === current.head.library);
      current = next;
      n += step;
      step *= 2;
    }
    while (step > 1) {
      step /= 2;
      const next = await read(n + step);
      if (next) {
        check(next.head.library === current.head.library);
        current = next;
        n += step;
      }
    }
    verified = current;
    latest = current.head;
    return current.head;
  }
  async function plan(p: Proposal) {
    validateProposal(p, account);
    const previous = p.base === 0 ? null : await read(p.base);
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
      const { sources } = await plan(p);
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
      return missing;
    },
    async put(p, i, bytes) {
      validateProposal(p, account);
      await verifyPart(p, i, bytes);
      const key = block(p.id, p.chunks[i]);
      await storage.put(key, bytes);
      // Verify after all puts, immediately before submitting the slot.
    },
    async publish(p, bytes) {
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
      await storage.add(structuredClone(expected));
      const actual = await read(revision);
      check(actual, 'Publication has not been verified.');
      return outcome(p, actual, previous, expected);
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
