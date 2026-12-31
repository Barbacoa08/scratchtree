// Operator-only. Run under the editor lease after stopping every old writer.
// A new grant, ledger, V8 snapshot, and immutable slot read are required on
// retry. No SDK reply is itself proof of a committed transition.
import { awaitCatalogSignal } from './cloud-http';
import {
  chooseTransfer,
  stationId,
  checkWithdrawalAllowed,
} from './editor-admission';
export { stationId } from './editor-admission';
import { uuid } from '../domain/validation';
import { digest, libraryIdForUser } from '../sync/intents';
import {
  captureStation,
  inspectStation,
  verifyStation,
  type Station,
  type Checkpoint,
} from './coordinated-transfer';
import type { CatalogDatabase } from './database';
import { check } from './transfer-validation';
import {
  activationId,
  readinessFor,
  stationActivation,
  CatalogWithdrawn,
  resolutionId,
  resolutionFor,
  preparationFor,
  pinActivation,
  type Activation,
  type StationPair,
  type UpgradeControl,
} from './cloud-activation';
import type { TransferIdentity } from './cloud-identity';
import { catalogStorage } from './cloud-rest';
import { catalogSlotId, validateCatalogSlot, type Slot } from './cloud-head';
import {
  activeCatalog,
  readLedger,
  stored,
  equal,
  assemble,
} from './cloud-journal';
import { ordered } from './cloud-local';
import { dexieCatalog } from './cloud-dexie';
import { syncCatalog, type JoinReview } from './cloud-sync';
import { verifyUpgradeInventory } from './profile-inventory';
import { verifyTransferCompanion } from './profile-marker';
import { withDetachedProfile, verifyCopy } from './profile-transfer-v8';
import { verifyNoAbandonedUploads } from './cloud-abandoned';
import type { catalogGrantService } from './cloud-account-grant';
import type { Head, Proposal } from './cloud-protocol';

// Both operator sessions hold their editor leases until the final response.
// The relay must ask the peer again for each challenge. No private profile
// name, source stamp, draft, or credential crosses this boundary.
type Phase = 'activate' | 'active' | 'withdraw' | 'withdrawn';
type ConfirmPeer = (
  phase: Phase,
  challenge: string,
  signal: AbortSignal,
) => Promise<{
  station: string;
  challenge: string;
  phase: Phase;
  receipt: Activation;
}>;

interface Access {
  // Transport fixtures can model two device inventories in one origin.
  // A compiled editor always uses the browser's own inventory.
  inventory?: () => Promise<IDBDatabaseInfo[]>;
  identity: Pick<
    TransferIdentity,
    'issuer' | 'token' | 'subject' | 'addSeed' | 'addControl'
  >;
  grant: Pick<
    Awaited<ReturnType<ReturnType<typeof catalogGrantService>>>,
    'signal' | 'matches' | 'current' | 'setup'
  >;
}

export async function upgradeStation(
  db: CatalogDatabase,
  options: Station,
  reviewed: Checkpoint,
  { lead, peer: second }: StationPair,
  { identity, grant, inventory }: Access,
) {
  const checkpoint = structuredClone(reviewed);
  const station = captureStation(options);
  check(
    !inventory || !db.name.startsWith('scratchtree-synthetic-catalog-editor'),
  );
  const { account, sourceName, remote } = station;
  const issuer = remote.databaseUrl;
  const signal = AbortSignal.any([
    station.signal,
    grant.signal,
    AbortSignal.timeout(300_000),
  ]);
  function current(attempt = signal) {
    attempt.throwIfAborted();
    signal.throwIfAborted();
    grant.current();
    check(
      grant.matches(identity, account) &&
        !grant.setup &&
        identity.issuer === issuer &&
        identity.subject() === account,
    );
  }
  current();
  const namespace = await libraryIdForUser(account);
  const first = catalogSlotId(namespace, 1);
  async function fresh(attempt: AbortSignal) {
    current(attempt);
    const token = await identity.token(account, attempt);
    current(attempt);
    return { ...station, signal: attempt, remote: { ...remote, token } };
  }
  async function inspect(attempt = signal) {
    await verifyUpgradeInventory(db, sourceName, issuer, inventory);
    const result = await inspectStation(await fresh(attempt));
    check(equal(result.checkpoint, checkpoint));
    await verifyTransferCompanion(db, sourceName, {
      source: checkpoint.source,
      account,
    });
    const m = await activeCatalog(db);
    await withDetachedProfile(
      sourceName,
      account,
      attempt,
      async (original) => {
        check(original.stamp === checkpoint.source);
        await verifyCopy(db, m, original.transfer);
        original.check();
      },
    );
    await verifyNoAbandonedUploads(db, account);
    const ledger = await readLedger(db, account, m);
    check(
      !ledger?.replacing &&
        !ledger?.priorUpload &&
        !ledger?.maintenanceRevision,
    );
    check(equal(m, await activeCatalog(db)));
    current(attempt);
    return { ...result, ledger };
  }
  const { epoch, data } = await inspect();
  const own = await stationId(db);
  check(
    uuid(lead) &&
      uuid(second) &&
      lead !== second &&
      (own === lead || own === second),
  );
  const preparation = preparationFor(
    { issuer, epoch, shared: checkpoint.shared, lead, peer: second },
    namespace,
  );
  function storage(attempt = signal, reviewOnly = false) {
    return catalogStorage({
      account,
      url: issuer,
      signal: attempt,
      request: remote.fetch,
      station: db,
      ...(reviewOnly && { allowPendingActivation: true as const }),
      token: async (force) => {
        current(attempt);
        const value = await identity.token(account, attempt, force);
        current(attempt);
        return value;
      },
      add: async () => {
        throw Error('Use the designated station for the initial upload.');
      },
    });
  }
  const read = async (id: string, attempt = signal) => {
    current(attempt);
    const row = await storage(attempt).readControl(id);
    current(attempt);
    return row;
  };
  async function write(
    row: UpgradeControl,
    before: (attempt: AbortSignal) => Promise<void>,
  ) {
    const expected = structuredClone(row);
    const prior = await read(expected.id);
    if (prior === null) {
      const guard = async (attempt: AbortSignal) => {
        await before(attempt);
        current(attempt);
      };
      await identity.addControl(account, expected, signal, guard);
    } else check(equal(prior, expected));
    check(equal(await read(expected.id), expected));
  }
  async function unrevoked(attempt = signal) {
    check((await read(resolutionId(namespace), attempt)) === null);
  }
  async function preparing(attempt = signal) {
    check(equal(await read(preparation.id, attempt), preparation));
    await unrevoked(attempt);
    check((await read(activationId(namespace), attempt)) === null);
  }
  async function begin(peerShared: string) {
    check(own === lead && peerShared === checkpoint.shared);
    const guard = async (attempt: AbortSignal) => {
      await inspect(attempt);
      await unrevoked(attempt);
      check(
        (await read(activationId(namespace), attempt)) === null &&
          (await read(first, attempt)) === null,
      );
    };
    await write(preparation, guard);
    await preparing();
  }
  async function pending(expected: Proposal, attempt = signal) {
    const { ledger } = await inspect(attempt);
    const proposal = ledger?.pending;
    check(proposal && proposal.base === 0 && !ledger?.baseline);
    check(equal(proposal, expected));
    check(equal(ordered((await stored(db, proposal)).data), data));
    await preparing(attempt);
    current(attempt);
  }
  // Only the lead can create revision one. The peer can adopt precisely
  // that head with normal merge consent, and can never emit a second slot.
  async function seed(expected?: Head, consent?: JoinReview) {
    const peer = expected && structuredClone(expected);
    check(peer ? own === second : own === lead);
    const { ledger } = await inspect();
    await preparing();
    const base = storage();
    const port = dexieCatalog(account, {
      ...base,
      authority: async () => {
        await preparing();
        return undefined;
      },
      confirmUnprepared: undefined,
      remove: async () => {
        throw Error('Seed cleanup is disabled.');
      },
      add: async (slot) => {
        check(!peer && slot.id === first && slot.head.revision === 1);
        const { revision: _revision, bytes: _bytes, ...proposal } = slot.head;
        await pending(proposal);
        await identity.addSeed(account, slot, signal, (attempt) =>
          pending(proposal, attempt),
        );
      },
    });
    const head = await port.head();
    if (peer) check(head && equal(peer, head) && !ledger?.pending);
    if (head) {
      check(
        head.revision === 1 &&
          (peer ||
            equal(head, ledger?.baseline) ||
            head.id === ledger?.pending?.id),
      );
      const loaded = await assemble(head, (i) => port.get(head, i));
      check(equal(ordered(loaded.data), data));
    } else check(!peer && !ledger?.baseline);
    current();
    let confirmed = head;
    const result = await syncCatalog(
      db,
      account,
      {
        get: port.get,
        put: async (p, i, bytes) => {
          check(!peer && p.base === 0);
          // The full frozen copy is checked in prepare and again before
          // publication. Each part is scoped to that same durable proposal.
          current();
          const ledger = await readLedger(db, account, await activeCatalog(db));
          check(
            ledger?.pending &&
              equal(ledger.pending, p) &&
              !ledger.baseline &&
              !ledger.replacing,
          );
          await preparing();
          await port.put(p, i, bytes);
        },
        head: async () => {
          const fresh = await port.head();
          check(
            equal(confirmed, fresh),
            'The initial slot changed during transfer.',
          );
          return fresh;
        },
        prepare: async (p) => {
          check(!peer && p.base === 0);
          await pending(p);
          return port.prepare(p);
        },
        publish: async (p, bytes, guard) => {
          check(!peer && p.base === 0);
          await pending(p);
          const publication = await port.publish(p, bytes, guard);
          check(publication.status === 'accepted');
          confirmed = publication.head;
          return publication;
        },
      },
      {
        signal,
        consent,
        adopt: async (commit) => {
          current();
          await commit();
        },
      },
    );
    current();
    check(
      result.status === 'merge' ||
        (result.status === 'confirmed' && result.head?.revision === 1),
    );
    return result;
  }

  // This read never changes the local pin. In particular a timed-out SDK
  // insertion cannot complete a pin after its owner has stopped waiting.
  async function review(
    attempt: AbortSignal,
    phase: Phase | 'ready' = 'ready',
  ): Promise<Activation> {
    await verifyUpgradeInventory(db, sourceName, issuer, inventory);
    check(own === (await stationId(db, false)));
    check(equal(await read(preparation.id, attempt), preparation));
    const raw = await read(first, attempt);
    validateCatalogSlot(raw, first, 1, account);
    const view = dexieCatalog(account, {
      ...storage(attempt),
      authority: async () => raw,
    });
    const { head, shared } = await verifyStation(
      db,
      await fresh(attempt),
      checkpoint,
      view,
    );
    // A valid remote copy and matching head do not prove this device can
    // load its merge base once another editor retires the initial blocks.
    // Withdrawal instead returns to the unchanged V8 copies.
    if (phase !== 'withdraw' && phase !== 'withdrawn') {
      current(attempt);
      await stored(db, head);
      current(attempt);
    }
    await verifyNoAbandonedUploads(db, account);
    check(equal(head, raw.head) && equal(await read(first, attempt), raw));
    const receipt = {
      id: activationId(namespace),
      lead,
      peer: second,
      issuer,
      epoch,
      shared,
      library: head.library,
      publication: head.id,
      seed: await digest(raw),
    };
    const active = await read(receipt.id, attempt);
    check(active === null || equal(active, receipt));
    return receipt;
  }
  async function ready() {
    await unrevoked();
    const receipt = await review(signal);
    await pinActivation(db, account, issuer, receipt);
    if (own === second) {
      await write(readinessFor(receipt, namespace), async (attempt) => {
        await preparing(attempt);
        check(equal(await review(attempt), receipt));
        check(equal(await stationActivation(db, account, issuer), receipt));
      });
    }
    await unrevoked();
    return receipt;
  }
  async function checkPhase(phase: Phase, attempt: AbortSignal) {
    if (phase === 'withdraw' || phase === 'withdrawn')
      await checkWithdrawalAllowed(db);
    const receipt = await review(attempt, phase);
    check(equal(await stationActivation(db, account, issuer), receipt));
    const peerReady = readinessFor(receipt, namespace);
    check(equal(await read(peerReady.id, attempt), peerReady));
    if (phase === 'activate') {
      await unrevoked(attempt);
    } else {
      // Missing activation could be a delayed insert. Only a settled,
      // exact activation may be withdrawn. Never authorize V8 from absence.
      let withdrawn = false;
      try {
        const head = await dexieCatalog(
          account,
          storage(attempt, phase !== 'withdrawn'),
        ).head();
        check(head?.revision === 1 && head.id === receipt.publication);
      } catch (e) {
        if (!(e instanceof CatalogWithdrawn)) throw e;
        withdrawn = true;
      }
      check(withdrawn === (phase === 'withdrawn'));
      check(
        (await storage(attempt).slot(catalogSlotId(namespace, 2))) === null,
      );
    }
    current(attempt);
    return receipt;
  }
  function evidence(receipt: Activation) {
    return {
      station: own,
      account,
      sourceName,
      source: checkpoint.source,
      receipt,
    };
  }
  const confirm: ConfirmPeer = async (phase, challenge, caller) => {
    check(own === second && uuid(challenge));
    const attempt = AbortSignal.any([signal, caller]);
    const receipt = await checkPhase(phase, attempt);
    return { station: own, receipt, phase, challenge };
  };
  async function both(phase: Phase, relay: ConfirmPeer, attempt: AbortSignal) {
    check(own === lead);
    const challenge = crypto.randomUUID();
    const other = await awaitCatalogSignal(attempt, () =>
      relay(phase, challenge, attempt),
    );
    current(attempt);
    check(
      other.station === second &&
        other.phase === phase &&
        other.challenge === challenge,
    );
    const receipt = await checkPhase(phase, attempt);
    check(equal(receipt, other.receipt));
    return receipt;
  }
  async function activate(relay: ConfirmPeer) {
    const local = await both('activate', relay, signal);
    await write(local, async (attempt) => {
      check(equal(local, await both('activate', relay, attempt)));
      await preparing(attempt);
    });
    check(equal(local, await both('active', relay, signal)));
    const head = await dexieCatalog(account, storage(signal, true)).head();
    check(head?.revision === 1 && head.id === local.publication);
    current();
    return head;
  }
  // Once the lead has committed to a direction, never send its opposite,
  // even when the SDK reply is lost. Both stations are still frozen here.
  async function openEditors(relay: ConfirmPeer) {
    check(own === lead);
    if ((await read(resolutionId(namespace))) === null) {
      const receipt = await both('active', relay, signal);
      await write(
        resolutionFor(receipt, namespace, 'open'),
        async (attempt) => {
          check(equal(receipt, await both('active', relay, attempt)));
          await unrevoked(attempt);
          // Keep withdrawal possible until the last paired check passes.
          // From this point an insert might succeed without a reply. The
          // durable choice must precede enqueue and can never be reversed.
          current(attempt);
          await chooseTransfer(db, evidence(receipt), 'opening', attempt);
        },
      );
    }
    await admitEditor();
  }
  // After the shared decision each device can resume independently.
  // Its peer might have already edited, or retired the original blocks.
  // Recheck this station's own frozen copy and immutable seed slot only.
  async function admitEditor() {
    const { ledger } = await inspect();
    const receipt = await stationActivation(db, account, issuer);
    check(
      receipt &&
        receipt.shared === checkpoint.shared &&
        receipt.epoch === epoch &&
        receipt.lead === lead &&
        receipt.peer === second,
    );
    const seed = await storage().authority();
    check(seed && equal(ledger?.baseline, seed.head) && !ledger?.pending);
    current();
    // Admission can happen in a new process long after the paired review.
    await stored(db, seed.head);
    current();
    await chooseTransfer(db, evidence(receipt), 'open', signal);
  }
  async function withdraw(relay: ConfirmPeer) {
    check(own === lead);
    // This is only an immediate reversal. Once either editor has new
    // work, leave both copies intact for a separate verified export.
    if ((await read(resolutionId(namespace))) === null) {
      const prior = await both('withdraw', relay, signal);
      await chooseTransfer(db, evidence(prior), 'withdraw', signal);
      await write(
        resolutionFor(prior, namespace, 'withdraw'),
        async (attempt) => {
          check(equal(prior, await both('withdraw', relay, attempt)));
        },
      );
    }
    // A lost reply must pass both ordinary readers before V8 can reopen.
    await both('withdrawn', relay, signal);
  }
  return {
    begin,
    seed,
    ready,
    confirm,
    activate,
    openEditors,
    admitEditor,
    withdraw,
  };
}
