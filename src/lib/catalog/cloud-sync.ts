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
import { adoptReplacement } from './cloud-restore';
import { expiredCatalogTrash } from './cloud-maintenance';
import { retireAbandonedUploads } from './cloud-abandoned';
import { mergeIncomingShared, safeReductions } from './cloud-merge';

interface Options {
  expectedEpoch?: string;
  sweepAt?: number;
  signal: AbortSignal;
  // Only the owner of the editor may arrange an incoming activation.
  adopt: AdoptCatalog;
  consent?: JoinReview;
  beforeCleanup?: (result: SyncResult) => void;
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
  const beforeInsert =
    link.maintenanceRevision === undefined
      ? undefined
      : async () => {
          const latest = await activeCatalog(db);
          check(
            equal(m, latest) &&
              equal(link, await readLedger(db, link.account, latest)),
            'Local notes changed.',
          );
          signal.throwIfAborted();
        };
  const result = await port.publish(p, sourceBytes, beforeInsert);
  signal.throwIfAborted();
  if (result.status !== 'accepted') {
    const next = updateLedger(
      link.account,
      m,
      link.baseline,
      null,
      link.replacing,
    );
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
  if (link.maintenanceRevision !== undefined) {
    // Keep the last common base. Advancing it here could let the old local
    // notes undo a confirmed purge after a crash or an interrupted adoption.
    const next = updateLedger(link.account, local, link.baseline, null);
    await saveLedger(db, local, link, next, signal);
    return { status: 'pending', head: link.baseline };
  }
  // The original generation remains editable throughout the upload. Only
  // confirm after reading the actual current outcome on both sides.
  const published = noteContents(data);
  const matches =
    latest &&
    local.bytes === accepted.bytes &&
    equal((await readLocal(db, local)).shared, ordered(published));
  // If the user restored while this upload was unresolved, its receipt
  // belongs to the retired copy. Only a new publication can confirm the restore.
  const next = updateLedger(
    link.account,
    local,
    accepted,
    null,
    !!link.priorUpload,
  );
  await saveLedger(db, local, link, next, signal);
  if (
    !link.priorUpload &&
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

function noteContents({ generation: _, ...notes }: SharedCatalog) {
  return notes;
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
  if (link?.pending) {
    // If the slot is still open, never submit a stale automatic deletion.
    // An occupied slot can only resolve an existing outcome, so keep the
    // receipt path for interrupted uploads, even after later local edits.
    if (
      link.maintenanceRevision !== undefined &&
      head?.revision === link.pending.base &&
      (link.maintenanceRevision !== m.revision || options.sweepAt === undefined)
    ) {
      await saveLedger(
        db,
        m,
        link,
        updateLedger(account, m, link.baseline, null),
        signal,
        undefined,
        { cancelledMaintenance: true },
      );
      return { status: 'pending', head: link.baseline };
    }
    return send(db, m, link, port, head, signal);
  }
  const library = head?.library ?? crypto.randomUUID();
  const paused = m.bytes > ALLOWANCE;
  // An unconfirmed first upload can lose to a different first device.
  // Even without a saved baseline, the winner supersedes a detached restore.
  if (link?.replacing && !link.baseline)
    check(head, 'The winning upload is unavailable.');
  if (paused && !link?.baseline && !link?.replacing) {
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
  if (base?.generation && remote)
    check(remote.data.generation, 'A newer sync format is required.');
  // An explicit restore only supersedes the particular cloud revision
  // reviewed on that device. Preserve both copies if another revision won.
  if (
    link &&
    remote &&
    head &&
    (link.replacing || (base && remote.data.generation !== base.generation))
  ) {
    check(equal(await port.head(), head), 'The synced library changed.');
    await adoptReplacement(db, m, link, remote, head, signal, options.adopt);
    return { status: 'pending', head };
  }
  if (paused && link?.replacing)
    return { status: 'paused', head: link.baseline };
  const replacing = link?.replacing;
  const generation = replacing
    ? m.epoch
    : (remote?.data.generation ?? base?.generation);
  // Reconciliation operates on the note contents. The wire marker belongs
  // to the whole history, including later edits and over-limit reductions.
  const shared = remote && noteContents(remote.data);
  const local = await readLocal(
    db,
    m,
    paused && base ? { base, current: shared ?? base } : undefined,
  );
  let candidate = local.shared;
  let recoverySourceIds: ReadonlySet<string> | undefined;
  if (head && remote && shared) {
    const joining = !base && content(local.shared) && content(shared);
    if (joining) {
      const review: JoinReview = {
        account,
        epoch: m.epoch,
        revision: m.revision,
        head,
        localNotes: m.items,
        cloudNotes: shared.items.length,
      };
      if (!equal(options.consent, review)) return { status: 'merge', review };
      candidate = firstJoin(local.shared, shared, library);
    } else if (base) {
      const incoming = mergeIncomingShared(
        base,
        local.shared,
        shared,
        local.held,
      );
      candidate = ordered(incoming.shared);
      recoverySourceIds = incoming.recoverySourceIds;
    } else candidate = content(local.shared) ? local.shared : ordered(shared);
    check(equal(await port.head(), head), 'The synced library changed.');
    if (joining || recoverySourceIds?.size || !equal(candidate, local.shared)) {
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
        recoverySourceIds,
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
    candidate = ordered(safeReductions(shared ?? base, candidate));
  }
  if (generation) candidate = { ...candidate, generation };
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
    if (
      !paused &&
      !replacing &&
      base &&
      link?.baseline &&
      wire &&
      options.sweepAt !== undefined &&
      !options.consent
    ) {
      const swept = expiredCatalogTrash(
        candidate,
        options.sweepAt,
        local.draftKeys,
      );
      if (swept) {
        const next = ordered(swept);
        validateShared(next, library);
        const cleanup = await freeze(
          account,
          library,
          head.revision,
          next,
          port.reuseParts ? { proposal: head, bytes: wire.bytes } : undefined,
        );
        const request: Ledger = {
          ...updateLedger(account, m, head, cleanup.proposal),
          maintenanceRevision: m.revision,
          ...(port.retireAbandoned && { retireOnCancellation: true as const }),
        };
        await saveLedger(db, m, link, request, signal, cleanup);
        return send(db, m, request, port, head, signal);
      }
    }
    return { status: paused ? 'paused' : 'confirmed', head };
  }
  check(validateShared(candidate, library) <= ALLOWANCE);
  const next = updateLedger(account, m, head, frozen.proposal, replacing);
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
    async () => {
      const result = await reconcile(db, account, port, options);
      if (
        result.status === 'confirmed' &&
        result.head &&
        port.retireAbandoned
      ) {
        options.beforeCleanup?.(result);
        await retireAbandonedUploads(
          db,
          account,
          result.head.revision,
          port.retireAbandoned,
          options.signal,
        );
      }
      return result;
    },
  );
  options.signal.throwIfAborted();
  return result;
}
