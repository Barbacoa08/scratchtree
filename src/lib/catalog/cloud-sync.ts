import { trashCutoff } from '../domain/trash-retention';
import type { PreparedSave } from './records/prepare';
import type { Batch, BatchProof } from './cloud-batch';
import type { CatalogDatabase, Manifest } from './database';
import { check } from './transfer-validation';
import {
  ALLOWANCE,
  validCatalogAccount,
  validateHead,
  validateShared,
  type Head,
  type CatalogPort,
  type PublishResult,
  type SharedCatalog,
} from './cloud-protocol';
import {
  activeCatalog,
  assemble,
  equal,
  freeze,
  MaintenanceDraftChanged,
  readLedger,
  sameSavedCatalog,
  saveLedger,
  journalReader,
  verifyBlocks,
  segment,
  stored,
  updateLedger,
  type Ledger,
} from './cloud-journal';
import {
  adoptRemote,
  firstJoin,
  ordered,
  readDraftKeys,
  readLocal,
  type AdoptCatalog,
} from './cloud-local';
import { adoptReplacement } from './cloud-restore';
import { expiredCatalogTrash } from './cloud-maintenance';
import { retireAbandonedUploads } from './cloud-abandoned';
import {
  mergeIncomingShared,
  sameCatalogContents,
  safeReductions,
  verifiedPeerAdvance,
} from './cloud-merge';

interface Options {
  mergeIncoming?: typeof mergeIncomingShared;
  prepared?: PreparedSave;
  checked?: Head;
  batch?: { base: Head; submit: (batch: Batch) => Promise<BatchProof> };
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
  | {
      status: 'confirmed' | 'pending' | 'paused';
      head: Head | null;
      trashClear?: true;
    };

// A newly published or adopted revision can settle today's maintenance only
// if even the earliest explicit deletion cannot expire before tomorrow.
// Otherwise leave the regular draft-aware sweep in charge.
function confirmed(
  head: Head,
  data: SharedCatalog,
  sweepAt?: number,
): SyncResult {
  const day = 86_400_000;
  const cutoff =
    sweepAt === undefined
      ? Infinity
      : trashCutoff((Math.floor(sweepAt / day) + 1) * day);
  const clear = data.items.every(
    (item) => item.deletedAt === null || item.deletedAt >= cutoff,
  );
  return {
    status: 'confirmed',
    head,
    ...(clear && { trashClear: true as const }),
  };
}

async function currentCatalog(
  db: CatalogDatabase,
  account: string,
  expected: Ledger | undefined,
) {
  return db.transaction('r', [db.manifest, db.holds], async () => {
    const active = await activeCatalog(db);
    check(
      equal(expected, await readLedger(db, account, active)),
      'The sync session changed.',
    );
    return active;
  });
}

async function send(
  db: CatalogDatabase,
  m: Manifest,
  link: Ledger,
  port: CatalogPort,
  head: Head | null,
  signal: AbortSignal,
  confirmedBaseline = false,
  batch?: Options['batch'],
  prior?: SharedCatalog,
  fresh?: {
    data: SharedCatalog;
    bytes: Uint8Array;
    sourceBytes: number;
    sweepAt?: number;
  },
): Promise<SyncResult> {
  const p = link.pending!;
  // Only the worker that validated and persisted this exact saved revision
  // can supply it directly. Retries always reconstruct from the journal.
  if (fresh) await verifyBlocks(p, journalReader(db, p));
  const { data, bytes, sourceBytes } = fresh ?? (await stored(db, p));
  check(sourceBytes <= ALLOWANCE);
  signal.throwIfAborted();
  if (!batch && (head?.revision ?? 0) === p.base) {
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
          const latest = await currentCatalog(db, link.account, link);
          signal.throwIfAborted();
          if (!equal(m, latest)) throw new MaintenanceDraftChanged();
        };
  // A record publication reads its moving tip together with the changed
  // rows. Finish the local comparison first so that read is authoritative.
  // A later local save invalidates the comparison, even across suspension.
  const matchesLocal = async (manifest: Manifest) =>
    manifest.bytes === sourceBytes &&
    equal((await readLocal(db, manifest)).shared, ordered(noteContents(data)));
  const compared =
    port.provesTipOnPublish && !beforeInsert
      ? fresh
        ? m.bytes === sourceBytes &&
          sameSavedCatalog(m, await activeCatalog(db))
        : await matchesLocal(m)
      : undefined;
  signal.throwIfAborted();
  let proof: BatchProof | undefined;
  let result: PublishResult;
  try {
    if (batch) {
      check(
        !beforeInsert &&
          equal(batch.base, head) &&
          p.base === batch.base.revision,
      );
      proof = await batch.submit({
        base: batch.base,
        head: { ...p, revision: p.base + 1, bytes: sourceBytes },
        bytes,
      });
      result = proof;
    } else
      result = await port.publish(p, sourceBytes, beforeInsert, {
        data,
        bytes,
        prior,
      });
  } catch (error) {
    if (!(error instanceof MaintenanceDraftChanged) || !beforeInsert)
      throw error;
    // Both guards can refuse before the slot insert. Any other error may
    // leave an uncertain receipt and must preserve the pending proposal.
    const current = await currentCatalog(db, link.account, link);
    check(
      current.revision > m.revision && sameSavedCatalog(m, current),
      'Local notes changed.',
    );
    if (!confirmedBaseline) return { status: 'pending', head: link.baseline };
    const next = updateLedger(link.account, current, link.baseline, null);
    await saveLedger(db, current, link, next, signal, undefined, {
      cancelledMaintenance: true,
    });
    return {
      status:
        equal(await port.head(), link.baseline) &&
        sameSavedCatalog(current, await currentCatalog(db, link.account, next))
          ? 'confirmed'
          : 'pending',
      head: link.baseline,
    };
  }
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
      bytes: sourceBytes,
    }),
    'Unexpected publication receipt.',
  );
  const snapshot = proof?.status === 'accepted' ? proof : undefined;
  const current = snapshot?.current ?? (await port.head());
  validateHead(current, p.account);
  check(
    current.library === accepted.library &&
      current.revision >= accepted.revision,
  );
  const latest = current.revision === accepted.revision;
  if (latest) {
    check(equal(current, accepted));
    const inherited = new Set(link.baseline?.chunks);
    await verifyBlocks(current, (i) => {
      signal.throwIfAborted();
      if (snapshot) {
        check(i === 0 && snapshot.bytes);
        return Promise.resolve(snapshot.bytes);
      }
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
  const matches =
    latest &&
    (compared === undefined
      ? await matchesLocal(local)
      : compared && sameSavedCatalog(m, local));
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
    (snapshot || equal(await port.head(), accepted)) &&
    sameSavedCatalog(local, await currentCatalog(db, link.account, next)) &&
    !signal.aborted
  )
    return port.recordSnapshots
      ? confirmed(accepted, data, fresh?.sweepAt)
      : { status: 'confirmed', head: accepted };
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
  // Prepare an ordinary edit against the verified baseline. The publisher
  // still checks the current cloud view before attempting its exact insert.
  const stable =
    link?.baseline &&
    !link.pending &&
    !link.replacing &&
    !options.consent &&
    m.bytes <= ALLOWANCE;
  const batch =
    stable && options.batch && equal(link?.baseline, options.batch.base)
      ? options.batch
      : undefined;
  const checked =
    stable && options.checked && equal(link?.baseline, options.checked)
      ? options.checked
      : undefined;
  // A later draft checkpoint alone cannot change the prepared saved notes.
  // Recheck the active generation and entire ledger under the sync lock.
  const prepared =
    stable &&
    port.recordSnapshots &&
    options.prepared &&
    sameSavedCatalog(options.prepared.manifest, m) &&
    equal(options.prepared.ledger, link)
      ? options.prepared
      : undefined;
  // The editor reads the disposable replica while its worker verifies the
  // durable baseline. Neither may change the other or publish on its own.
  const [head, prefetched, localSnapshot] = await Promise.all([
    batch?.base ?? checked ?? port.head(),
    stable && link?.baseline && port.recordSnapshots
      ? (prepared?.saved ?? stored(db, link.baseline))
      : undefined,
    stable && port.recordSnapshots
      ? (prepared?.local ?? readLocal(db, m))
      : undefined,
  ]);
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
  const saved =
    prefetched ??
    (link?.baseline ? await stored(db, link.baseline) : undefined);
  const base = saved?.data;
  const prior = link?.baseline;
  const byDigest = new Map(prior?.chunks.map((digest, i) => [digest, i]));
  const advanced = head && !equal(head, prior);
  const verified =
    advanced && prior && !paused && !link?.replacing && !options.consent
      ? await port.verifiedIncoming?.(head)
      : undefined;
  signal.throwIfAborted();
  const remote =
    verified ??
    (advanced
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
      : undefined);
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
    const latest = await currentCatalog(db, account, link);
    check(sameSavedCatalog(m, latest), 'Local notes changed before sync.');
    await adoptReplacement(
      db,
      latest,
      link,
      remote,
      head,
      signal,
      options.adopt,
    );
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
  const ready = advanced ? undefined : prepared;
  const local =
    localSnapshot ??
    (await readLocal(
      db,
      m,
      paused && base ? { base, current: shared ?? base } : undefined,
    ));
  let candidate = local.shared;
  let recoverySourceIds: ReadonlySet<string> | undefined;
  let verifiedCandidate = false;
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
      if (verified && verifiedPeerAdvance(base, local.shared, shared)) {
        candidate = shared;
        verifiedCandidate = true;
      } else {
        const incoming = (options.mergeIncoming ?? mergeIncomingShared)(
          base,
          local.shared,
          shared,
          local.held,
        );
        candidate = ordered(incoming.shared);
        recoverySourceIds = incoming.recoverySourceIds;
      }
    } else candidate = content(local.shared) ? local.shared : ordered(shared);
    check(equal(await port.head(), head), 'The synced library changed.');
    const sameAsLocal = verifiedCandidate
      ? sameCatalogContents(candidate, local.shared)
      : equal(candidate, local.shared);
    if (joining || recoverySourceIds?.size || !sameAsLocal) {
      const latest = await currentCatalog(db, account, link);
      check(
        sameSavedCatalog(m, latest) && (!joining || equal(m, latest)),
        'Local notes changed before sync.',
      );
      const adopted = await adoptRemote(
        db,
        latest,
        link,
        local,
        candidate,
        head,
        remote.bytes,
        signal,
        options.adopt,
        recoverySourceIds,
      );
      link = adopted.link;
      m = await activeCatalog(db);
      check(
        sameSavedCatalog(adopted.installed, m),
        'Local notes changed after sync.',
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
    if (
      !paused &&
      !verifiedCandidate &&
      validateShared(candidate, library) > ALLOWANCE
    )
      return { status: 'paused', head };
  }
  if (paused) {
    check(base);
    candidate = ordered(safeReductions(shared ?? base, candidate));
  }
  if (generation) candidate = { ...candidate, generation };
  const wire = remote ?? saved;
  const frozen = verifiedCandidate
    ? undefined
    : (ready?.frozen ??
      (await freeze(
        account,
        library,
        head?.revision ?? 0,
        candidate,
        port.reuseParts && head && wire
          ? { proposal: head, bytes: wire.bytes }
          : undefined,
      )));
  if (
    batch &&
    (!frozen ||
      frozen.proposal.chunks.length !== 1 ||
      equal(frozen.proposal.chunks, head?.chunks))
  )
    return reconcile(db, account, port, { ...options, batch: undefined });
  if (
    head &&
    (verifiedCandidate ||
      (frozen &&
        equal(frozen.proposal.chunks, head.chunks) &&
        frozen.proposal.size === head.size))
  ) {
    check(
      checked || equal(await port.head(), head),
      'The synced library changed.',
    );
    const current = await currentCatalog(db, account, link);
    check(
      sameSavedCatalog(m, current),
      'The library changed during confirmation.',
    );
    if (
      !paused &&
      !replacing &&
      base &&
      link?.baseline &&
      wire &&
      options.sweepAt !== undefined &&
      !options.consent &&
      candidate.items.some((item) => item.deletedAt !== null)
    ) {
      const { latest, draftKeys } = await db.transaction(
        'r',
        [db.manifest, db.holds, db.drafts],
        async () => {
          const latest = await activeCatalog(db);
          check(sameSavedCatalog(current, latest), 'Local notes changed.');
          return { latest, draftKeys: await readDraftKeys(db, latest) };
        },
      );
      const swept = expiredCatalogTrash(candidate, options.sweepAt, draftKeys);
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
          ...updateLedger(account, latest, head, cleanup.proposal),
          maintenanceRevision: latest.revision,
          ...(port.retireAbandoned && { retireOnCancellation: true as const }),
        };
        try {
          await saveLedger(db, latest, link, request, signal, cleanup);
        } catch (error) {
          if (!(error instanceof MaintenanceDraftChanged)) throw error;
          return { status: 'confirmed', head };
        }
        return send(db, latest, request, port, head, signal, true);
      }
    }
    return paused
      ? { status: 'paused', head }
      : port.recordSnapshots
        ? confirmed(head, candidate, options.sweepAt)
        : { status: 'confirmed', head };
  }
  check(frozen);
  check(frozen.sourceBytes <= ALLOWANCE);
  const next = updateLedger(account, m, head, frozen.proposal, replacing);
  await saveLedger(db, m, link, next, signal, frozen);
  const fresh =
    port.recordSnapshots &&
    port.provesTipOnPublish &&
    !remote &&
    !paused &&
    !replacing &&
    !batch &&
    base
      ? {
          data: candidate,
          bytes: frozen.bytes,
          sourceBytes: frozen.sourceBytes,
          sweepAt: options.sweepAt,
        }
      : undefined;
  return send(db, m, next, port, head, signal, false, batch, wire?.data, fresh);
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
