import type { CatalogDatabase, Manifest } from './database';
import { check } from './transfer-validation';
import {
  ALLOWANCE,
  validCatalogAccount,
  validateHead,
  validateShared,
  type Head,
  type CatalogPort,
  type SharedCatalog,
} from './cloud-protocol';
import {
  activeCatalog,
  assemble,
  equal,
  freeze,
  readLedger,
  saveLedger,
  segment,
  stored,
  updateLedger,
  type Ledger,
} from './cloud-journal';
import {
  adoptRemote,
  firstJoin,
  ordered,
  readLocal,
  type AdoptCatalog,
} from './cloud-local';
import { mergeShared, safeReductions } from './cloud-merge';

interface Options {
  expectedEpoch?: string;
  signal: AbortSignal;
  // Only the owner of the editor may arrange an incoming activation.
  adopt: AdoptCatalog;
  consent?: JoinReview;
}
export interface JoinReview {
  account: string;
  epoch: string;
  revision: number;
  head: Head;
  localNotes: number;
  cloudNotes: number;
}
export type SyncResult =
  | { status: 'merge'; review: JoinReview }
  | { status: 'confirmed' | 'pending' | 'paused'; head: Head | null };

async function send(
  db: CatalogDatabase,
  m: Manifest,
  link: Ledger,
  port: CatalogPort,
  head: Head | null,
  signal: AbortSignal,
): Promise<SyncResult> {
  const p = link.pending!;
  const { data, bytes } = await stored(db, p);
  const sourceBytes = validateShared(data, p.library);
  check(sourceBytes <= ALLOWANCE);
  signal.throwIfAborted();
  if ((head?.revision ?? 0) === p.base) {
    const missing = await port.prepare(p);
    for (const index of missing) {
      signal.throwIfAborted();
      await port.put(p, index, segment(bytes, index, p));
    }
  }
  signal.throwIfAborted();
  // Even after a later writer wins, look up this exact receipt. The request
  // can never be applied against a newer base.
  const result = await port.publish(p, sourceBytes);
  signal.throwIfAborted();
  if (result.status !== 'accepted') {
    const next = updateLedger(link.account, m, link.baseline, null);
    await saveLedger(db, m, link, next, signal);
    return {
      status: result.status === 'full' ? 'paused' : 'pending',
      head: link.baseline,
    };
  }
  const accepted = result.head;
  validateHead(accepted, p.account);
  check(
    equal(accepted, {
      ...p,
      revision: p.base + 1,
      bytes: validateShared(data, p.library),
    }),
    'Unexpected publication receipt.',
  );
  const current = await port.head();
  validateHead(current, p.account);
  check(
    current.library === accepted.library &&
      current.revision >= accepted.revision,
  );
  const latest = current.revision === accepted.revision;
  if (latest) {
    check(equal(current, accepted));
    const inherited = new Set(link.baseline?.chunks);
    await assemble(current, (i) => {
      signal.throwIfAborted();
      return port.get(
        current,
        i,
        inherited.has(current.chunks[i])
          ? segment(bytes, i, current)
          : undefined,
      );
    });
  }
  const local = await activeCatalog(db);
  check(local.epoch === m.epoch);
  // The original generation remains editable throughout the upload. Only
  // confirm after reading the actual current outcome on both sides.
  const matches =
    latest &&
    local.bytes === accepted.bytes &&
    equal((await readLocal(db, local)).shared, ordered(data));
  const next = updateLedger(link.account, local, accepted, null);
  await saveLedger(db, local, link, next, signal);
  if (
    matches &&
    equal(await port.head(), accepted) &&
    equal(await activeCatalog(db), local) &&
    !signal.aborted
  )
    return { status: 'confirmed', head: accepted };
  return {
    status: local.bytes > ALLOWANCE ? 'paused' : 'pending',
    head: accepted,
  };
}

function content(data: SharedCatalog) {
  return !!(data.items.length || data.purges.length || data.groups?.length);
}

async function reconcile(
  db: CatalogDatabase,
  account: string,
  port: CatalogPort,
  options: Options,
): Promise<SyncResult> {
  const { signal } = options;
  signal.throwIfAborted();
  let m = await activeCatalog(db);
  check(
    options.expectedEpoch === undefined || options.expectedEpoch === m.epoch,
    'Local library changed before sync.',
  );
  let link = await readLedger(db, account, m);
  signal.throwIfAborted();
  const head = await port.head();
  signal.throwIfAborted();
  if (head !== null) validateHead(head, account);
  if (link?.baseline) {
    const prior = link.baseline;
    check(
      head &&
        head.library === prior.library &&
        (head.revision > prior.revision || equal(head, prior)),
      'The verified cloud library is unavailable.',
    );
  }
  if (link?.pending) return send(db, m, link, port, head, signal);
  const library = head?.library ?? crypto.randomUUID();
  const paused = m.bytes > ALLOWANCE;
  if (paused && !link?.baseline) {
    // An oversized first upload must not become a partial cloud library.
    if (!link)
      await saveLedger(
        db,
        m,
        undefined,
        updateLedger(account, m, null, null),
        signal,
      );
    return { status: 'paused', head: link?.baseline ?? null };
  }
  const saved = link?.baseline ? await stored(db, link.baseline) : undefined;
  const base = saved?.data;
  const prior = link?.baseline;
  const byDigest = new Map(prior?.chunks.map((digest, i) => [digest, i]));
  const remote =
    head && !equal(head, link?.baseline)
      ? await assemble(head, (i) => {
          signal.throwIfAborted();
          const match = byDigest.get(head.chunks[i]);
          return port.get(
            head,
            i,
            match !== undefined && saved && prior
              ? segment(saved.bytes, match, prior)
              : undefined,
          );
        })
      : undefined;
  const local = await readLocal(
    db,
    m,
    paused && base ? { base, current: remote?.data ?? base } : undefined,
  );
  let candidate = local.shared;
  if (head && remote) {
    const joining = !base && content(local.shared) && content(remote.data);
    if (joining) {
      const review: JoinReview = {
        account,
        epoch: m.epoch,
        revision: m.revision,
        head,
        localNotes: m.items,
        cloudNotes: remote.data.items.length,
      };
      if (!equal(options.consent, review)) return { status: 'merge', review };
      candidate = firstJoin(local.shared, remote.data, library);
    } else
      candidate = base
        ? ordered(mergeShared(base, local.shared, remote.data))
        : content(local.shared)
          ? local.shared
          : ordered(remote.data);
    check(equal(await port.head(), head), 'The synced library changed.');
    if (joining || !equal(candidate, local.shared)) {
      link = await adoptRemote(
        db,
        m,
        link,
        local,
        candidate,
        head,
        remote.bytes,
        signal,
        options.adopt,
      );
      const previous = m;
      m = await activeCatalog(db);
      check(
        m.epoch === link.epoch &&
          (base
            ? m.revision === previous.revision + 1 &&
              m.sequence === previous.sequence
            : m.sequence === 0),
      );
      if (paused && m.bytes <= ALLOWANCE) {
        // A peer reduction has released held local growth. Re-read its
        // actual source before forming the now-eligible proposal.
        return reconcile(db, account, port, options);
      }
    } else {
      const next = updateLedger(account, m, head, null);
      await saveLedger(db, m, link, next, signal, {
        proposal: head,
        bytes: remote.bytes,
      });
      link = next;
    }
    if (!paused && validateShared(candidate, library) > ALLOWANCE)
      return { status: 'paused', head };
  }
  if (paused) {
    check(base);
    candidate = ordered(safeReductions(remote?.data ?? base, candidate));
  }
  const wire = remote ?? saved;
  const frozen = await freeze(
    account,
    library,
    head?.revision ?? 0,
    candidate,
    port.reuseParts && head && wire
      ? { proposal: head, bytes: wire.bytes }
      : undefined,
  );
  if (
    head &&
    equal(frozen.proposal.chunks, head.chunks) &&
    frozen.proposal.size === head.size
  ) {
    check(
      equal(await port.head(), head) && equal(await activeCatalog(db), m),
      'The library changed during confirmation.',
    );
    return { status: paused ? 'paused' : 'confirmed', head };
  }
  check(validateShared(candidate, library) <= ALLOWANCE);
  const next = updateLedger(account, m, head, frozen.proposal);
  await saveLedger(db, m, link, next, signal, frozen);
  return send(db, m, next, port, head, signal);
}

// Each pass publishes at most one immutable revision. A retry can advance a
// newer local revision only after resolving the previous operation ID.
export async function syncCatalog(
  db: CatalogDatabase,
  account: string,
  port: CatalogPort,
  options: Options,
) {
  check(
    validCatalogAccount(account) && navigator.locks,
    'A valid catalog account and Web Locks are required.',
  );
  const result = await navigator.locks.request(
    db.name + ':catalog-sync',
    { signal: options.signal },
    () => reconcile(db, account, port, options),
  );
  options.signal.throwIfAborted();
  return result;
}
