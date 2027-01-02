import { recordSync } from './records/profile';
import { checkSnapshot, publishBatch } from './cloud-batch';
import type { WorkspaceController } from '../workspace/controller';
import type { SyncCheckProgress } from '../diagnostics/sync-check';
import type { catalogAccountAccess } from './cloud-account-access';
import type { catalogGrantService } from './cloud-account-grant';
import {
  activeCatalog,
  equal,
  readLedger,
  MaintenanceDraftChanged,
} from './cloud-journal';
import {
  readCatalogHead,
  runCatalogPass,
  verifyCatalogPublication,
} from './cloud-pass';
import { ALLOWANCE, type Head } from './cloud-protocol';
import type { JoinReview, SyncResult } from './cloud-sync';
import type { CatalogDatabase, Manifest } from './database';
import type { openCatalogProfile } from './workspace';

type Saved = Pick<Manifest, 'epoch' | 'sequence' | 'incomingRevision'>;
export interface Confirmation {
  saved: Saved;
  head: Head;
  checkedDay?: number;
}
export function savedRevision({
  epoch,
  sequence,
  incomingRevision,
}: Manifest): Saved {
  return { epoch, sequence, incomingRevision };
}
export function sameContent(before: Saved, after: Saved | undefined) {
  return (
    before.epoch === after?.epoch &&
    before.sequence === after.sequence &&
    (before.incomingRevision ?? 0) === (after.incomingRevision ?? 0)
  );
}
export class CatalogAccountMismatch extends Error {
  constructor() {
    super(
      'The account or library changed. Sign out and use the original account.',
    );
  }
}
function mismatch(): never {
  throw new CatalogAccountMismatch();
}

interface Options {
  db: CatalogDatabase;
  binding: Awaited<ReturnType<typeof openCatalogProfile>>;
  controller: WorkspaceController;
  access: Awaited<ReturnType<typeof catalogAccountAccess>>;
  authorize: ReturnType<typeof catalogGrantService>;
  url: string;
  signal: AbortSignal;
  verified?: Confirmation;
  takePrepared?: () => Worker | undefined;
  consent?: JoinReview;
  restartSetup: boolean;
  granted(remaining: () => number): void;
  merged(): void;
  transferring(reason?: 'peer'): void;
  progress?: SyncCheckProgress;
}

type Outcome =
  | { status: 'merge'; review: JoinReview }
  | { status: 'pending' | 'paused' }
  | { status: 'confirmed'; confirmation: Confirmation };

// Authorize the worker against the durable binding, then verify that its
// receipt still describes the saved notes in the editor and on disk. Draft
// checkpoints advance the generation but do not change the saved revision.
export async function confirmCatalogAccount({
  db,
  binding,
  controller,
  access,
  authorize,
  url,
  signal,
  verified,
  takePrepared,
  consent,
  restartSetup,
  granted,
  merged,
  transferring,
  progress,
}: Options): Promise<Outcome> {
  signal.throwIfAborted();
  const account = access.marker?.account ?? mismatch();
  let selected = binding.session;
  let expected = selected.info;
  const ledger = await readLedger(db, account, expected).catch(mismatch);
  if (!ledger && access.marker?.mode === 'attached') mismatch();
  signal.throwIfAborted();
  progress?.('access');
  const identity = await access.open(signal);
  function check() {
    signal.throwIfAborted();
    if (
      identity.subject() !== account ||
      access.marker?.account !== account ||
      binding.session !== selected ||
      selected.bound.epoch !== expected.epoch
    )
      mismatch();
  }
  check();
  const grant = await authorize(
    identity,
    account,
    signal,
    check,
    restartSetup ? () => selected.info.bytes <= ALLOWANCE : undefined,
  );
  try {
    granted(grant.remaining);
    return await confirm();
  } finally {
    grant.dispose();
  }

  async function confirm(): Promise<Outcome> {
    const signal = grant.signal;
    const records = recordSync ? await import('./records/pass') : undefined;
    grant.current();
    const guardedIdentity = {
      ...identity,
      async token(...args: Parameters<typeof identity.token>) {
        grant.current();
        const token = await identity.token(...args);
        grant.current();
        return token;
      },
      async addSlot(...args: Parameters<typeof identity.addSlot>) {
        grant.current();
        const [subject, slot, caller] = args;
        if (checked) transferring();
        await identity.addSlot(subject, slot, caller, async (attempt) => {
          grant.current();
          await verifyCatalogPublication(
            slot,
            db,
            identity,
            subject,
            url,
            attempt,
          );
          grant.current();
          await db.transaction('r', db.manifest, db.holds, async () => {
            const active = await db.manifest.get('active');
            if (!active) mismatch();
            const latest = await readLedger(db, subject, active);
            if (!latest || latest.pending?.id !== slot.head.id)
              throw Error('Sync changed during publication.');
            if (
              latest.maintenanceRevision !== undefined &&
              latest.maintenanceRevision !== (await activeCatalog(db)).revision
            )
              throw new MaintenanceDraftChanged();
          });
          grant.current();
        });
        grant.current();
      },
    };
    grant.current();
    const day = Math.floor(grant.serverTime / 86_400_000);
    let checked: Head | undefined;
    let batchBase: Head | undefined;
    let stale: Head | undefined;
    const ordinary =
      !grant.setup &&
      !consent &&
      verified &&
      ledger &&
      !ledger.replacing &&
      !ledger.pending &&
      equal(verified.head, ledger.baseline);
    const attempt = identity.withAttempt;
    // For the daily record pass defer the moving-tip read until the worker
    // has checked the local journal and considered any maintenance. Writes
    // still require an atomic slot insert and their own independent proof.
    if (
      records &&
      ordinary &&
      verified &&
      verified.checkedDay !== day &&
      sameContent(verified.saved, expected)
    ) {
      checked = verified.head;
    } else if (
      ordinary &&
      verified &&
      sameContent(verified.saved, expected) &&
      (attempt || verified.checkedDay === day)
    ) {
      progress?.('discovery');
      const head = attempt
        ? await attempt(account, signal, (scope) =>
            records
              ? records.checkRecordSnapshot(
                  {
                    ...scope,
                    check() {
                      scope.check();
                      grant.current();
                    },
                  },
                  verified.head,
                )
              : checkSnapshot(scope, db, verified.head),
          )
        : await readCatalogHead(
            guardedIdentity,
            account,
            url,
            signal,
            verified.head,
            db,
          );
      grant.current();
      if (equal(head, verified.head)) checked = verified.head;
      else if (records && attempt) stale = verified.head;
      if (checked && verified.checkedDay === day) {
        progress?.('confirmation');
        const current = await db.manifest.get('active');
        grant.current();
        return sameContent(expected, current)
          ? { status: 'confirmed', confirmation: verified }
          : { status: 'pending' };
      }
    }

    if (
      ordinary &&
      verified &&
      attempt &&
      !sameContent(verified.saved, expected) &&
      (records || verified.head.chunks.length === 1)
    )
      batchBase = verified.head;

    if (!checked) transferring(stale ? 'peer' : undefined);
    grant.current();
    progress?.('reconciliation');
    const deferred = Error('Waiting for a private draft checkpoint.');
    const request = {
      name: db.name,
      url,
      account,
      expectedEpoch: expected.epoch,
      ...(batchBase && { batchBase }),
      ...(checked && { checked }),
      ...(consent && { consent }),
      ...(!grant.setup &&
        !consent &&
        ledger?.baseline && { sweepAt: grant.serverTime }),
    };
    const adopt: Parameters<typeof runCatalogPass>[3] = async (activate) => {
      grant.current();
      const handoff = binding.adoptionOptions();
      let pendingComposer = false;
      const adopted = await controller.adoptCatalog(
        async () => {
          grant.current();
          // Once committed, finish rebinding even if logout was requested.
          let next: Manifest;
          try {
            next = await activate();
          } catch {
            return handoff.interrupted(async () => {
              const current = await db.manifest.get('active');
              if (current && equal(current, selected.info)) return null;
              if (!current || !(await readLedger(db, account, current)))
                mismatch();
              return current;
            });
          }
          return handoff.incoming(next);
        },
        {
          ...handoff,
          pendingComposer: () => {
            pendingComposer = true;
          },
        },
      );
      if (
        !adopted &&
        pendingComposer &&
        ledger?.baseline &&
        !grant.setup &&
        !consent &&
        !ledger.replacing
      )
        throw deferred;
      if (adopted) {
        selected = binding.session;
        expected = selected.info;
      }
      return adopted;
    };
    const pass = records
      ? records.runRecords(
          () => grant.current(),
          request,
          signal,
          guardedIdentity,
          adopt,
          progress,
          { stale, expected, transferring, takePrepared },
        )
      : runCatalogPass(
          request,
          signal,
          guardedIdentity,
          adopt,
          progress,
          batchBase && attempt
            ? async (batch) => {
                grant.current();
                if (!equal(batch.base, batchBase)) mismatch();
                const proof = await attempt(account, signal, (scope) =>
                  publishBatch(
                    {
                      ...scope,
                      check: () => {
                        scope.check();
                        grant.current();
                      },
                    },
                    db,
                    batch,
                    progress,
                  ),
                );
                grant.current();
                return proof;
              }
            : undefined,
        );
    const result = await pass.catch((error): SyncResult => {
      if (error !== deferred) throw error;
      return { status: 'pending', head: null };
    });
    progress?.('confirmation');
    grant.current();
    if (result.status === 'merge') return result;
    const receipt = await readLedger(db, account, expected).catch(mismatch);
    grant.current();
    if (!receipt) mismatch();
    const current = await db.manifest.get('active');
    grant.current();
    if (!current || current.epoch !== expected.epoch) mismatch();
    const unchanged = sameContent(expected, current);
    const head = result.status === 'confirmed' ? result.head : null;
    if (
      result.status === 'confirmed' &&
      (!head ||
        receipt.pending ||
        !equal(receipt.baseline, head) ||
        (unchanged && head.bytes !== expected.bytes))
    )
      throw Error('Catalog confirmation does not match the ledger.');
    if (access.marker?.mode === 'cleanup') await access.attach(account);
    grant.current();
    if (!unchanged) return { status: 'pending' };
    if (result.status === 'paused' || expected.bytes > ALLOWANCE)
      return { status: 'paused' };
    if (!head) return { status: 'pending' };
    if (consent) merged();
    if (grant.setup) {
      // Starting the trial is separate from publishing notes. Never start
      // it on a merge prompt, a paused library, or a superseded receipt.
      if (!(await controller.flush()) || !sameContent(expected, selected.info))
        return { status: 'pending' };
      grant.current();
      if (
        !(await grant.ready(head, () => sameContent(expected, selected.info)))
      )
        return { status: 'pending' };
      grant.current();
      if (!sameContent(expected, selected.info)) return { status: 'pending' };
    }
    return {
      status: 'confirmed',
      confirmation: {
        saved: savedRevision(expected),
        head,
        ...(!grant.setup &&
          !consent &&
          !ledger?.pending &&
          !ledger?.replacing &&
          (equal(ledger?.baseline, head) || (records && result.trashClear)) && {
            checkedDay: day,
          }),
      },
    };
  }
}
