// The catalog remains restricted to disposable profiles. The release opener
// stays on BackupV8 until the two stores have the same command coverage.
import { check, TransferValidation } from './transfer-validation';
import { canonicalJson } from '../sync/intents';
import type { RecoveryRecord } from '../sync/backup';
import { interruptedWorkspace } from './interrupted';
import type { BrowserBackupFiles } from '../platform/browser-backup-files';
import type { WebWorkspace } from '../platform/web-workspace';
import {
  bindSessionRepository,
  sessionWriteQueue,
} from '../sync/repository-facade';
import type { CatalogFiles } from './browser-files';
import type { WorkspaceSnapshot } from '../domain/notes';
import type { Manifest, CatalogDatabase, Profile } from './database';
import { CatalogSession, verifyManifest } from './session';
import { WorkspaceWindows } from './workspace-windows';
import { windowRepository } from './window-repository';
import { CatalogWorkspaceIndex } from './workspace-index';

export async function openCatalogProfile(
  db: CatalogDatabase,
  profile: Profile,
  backup: BrowserBackupFiles | CatalogFiles,
  signal: AbortSignal,
  timings = { reserved: 0, committed: 0 },
) {
  let closed = false;
  let retired = false;
  let reopen: (() => void) | undefined;
  async function bind() {
    const session = await CatalogSession.open(db, profile);
    signal.throwIfAborted();
    if (closed) throw Error('The workspace closed.');
    if (session.interrupted) throw interruptedWorkspace(db.name, session.bound);
    const index = new CatalogWorkspaceIndex(session);
    const views = new WorkspaceWindows(session);
    const raw = windowRepository(session, views, index, timings);
    if ('bind' in backup) Object.assign(raw, backup.bind(session, adopt));
    return { session, index, raw, views };
  }
  async function adopt(
    next: Manifest,
    reopenOnError = true,
    warmIndex = true,
  ): Promise<WorkspaceSnapshot> {
    // Publication already committed. Never allow the old binding to accept
    // queued work, even if the first read of the new library fails.
    retired = true;
    binding.index.dispose();
    let replacement: Awaited<ReturnType<typeof bind>> | undefined;
    try {
      replacement = await bind();
      if (replacement.session.bound.epoch !== next.epoch)
        throw Error('The library changed during restore.');
      const view =
        next.epoch === binding.session.bound.epoch
          ? await replacement.views.resume(binding.views)
          : await replacement.raw.loadWorkspace();
      signal.throwIfAborted();
      if (closed) throw Error('The workspace closed.');
      const replaced =
        binding.session.bound.epoch !== replacement.session.bound.epoch;
      binding = replacement;
      retired = false;
      if (replaced && 'discoverPreviousNotes' in backup)
        void backup.discoverPreviousNotes().catch(() => {});
      if (warmIndex) void binding.index.build().catch(() => {});
      return view;
    } catch (error) {
      replacement?.index.dispose();
      if (reopenOnError && !closed && !signal.aborted) reopen?.();
      throw error;
    }
  }
  function adoptionOptions(status?: string, deferIndex = false) {
    const prior = binding.session.info;
    let removed: string[] = [];
    let pending: (() => Promise<WorkspaceSnapshot | null>) | undefined;
    async function reopenCommitted(
      next: Manifest,
      before?: () => Promise<void>,
    ) {
      retired = true;
      binding.index.dispose();
      const reload = async () => {
        await before?.();
        const view = await adopt(next, false, !deferIndex);
        pending = undefined;
        return view;
      };
      pending = reload;
      return reload();
    }
    return {
      status,
      removed: () => removed,
      pendingBinding: () => pending,
      // A lost worker reply is ambiguous even if the first verification
      // read fails. Keep this editor alive until an exact outcome is known.
      async interrupted(read: () => Promise<Manifest | null>) {
        retired = true;
        pending = async () => {
          const next = await read();
          if (next) return this.incoming(next);
          retired = false;
          pending = undefined;
          return null;
        };
        return pending();
      },
      async incoming(next: Manifest) {
        return reopenCommitted(next, async () => {
          if (next.epoch === prior.epoch && next.purges > prior.purges) {
            const delta = next.purges - prior.purges;
            const receipt =
              next.sequence === prior.sequence + 1
                ? await db.receipts
                    .where('[epoch+sequence]')
                    .equals([next.epoch, next.sequence])
                    .first()
                : undefined;
            if (receipt?.command.change.kind === 'retention') {
              removed = receipt.command.change.removed;
              check(removed.length === delta);
            } else {
              const rows = await db.tombstones
                .where('epoch')
                .equals(next.epoch)
                .toArray();
              check(rows.length === next.purges);
              removed = rows.map((row) => row.id);
            }
          }
        });
      },
      async archive(
        buffers: { key: string; markdown: string; revision: number }[],
      ) {
        const expected = binding.session.info;
        const next = await db.transaction(
          'rw',
          [db.manifest, db.recovery, db.holds],
          async () => {
            const active = await db.manifest.get('active');
            verifyManifest(active, profile);
            const { epoch } = active;
            check(
              canonicalJson(active) === canonicalJson(expected) &&
                !(await db.holds.where('epoch').equals(epoch).count()),
            );
            const rows = await db.recovery
              .where('epoch')
              .equals(epoch)
              .sortBy('index');
            check(rows.length === (active.recovery ?? 0));
            const validator = new TransferValidation({ undoDeleteIds: [] });
            for (const [i, row] of rows.entries()) {
              check(row.index === i && row.id === row.record.id);
              validator.accept(['recovery', row.record]);
            }
            let index = rows.length;
            for (const buffer of buffers) {
              const record: RecoveryRecord = {
                id: crypto.randomUUID(),
                kind: 'draft',
                draftKey: buffer.key,
                markdown: buffer.markdown,
                recordedAt: Date.now(),
                originEpoch: prior.epoch,
                reason: 'detached-conflict',
              };
              validator.accept(['recovery', record]);
              await db.recovery.add({
                epoch,
                id: record.id,
                index: index++,
                record,
              });
            }
            active.recovery = index;
            active.revision++;
            verifyManifest(active, profile);
            await db.manifest.put(active);
            return active;
          },
        );
        return reopenCommitted(next);
      },
    };
  }
  let binding = await bind();
  const repository = bindSessionRepository({
    current: () => binding.raw,
    writes: sessionWriteQueue(),
    closed: () => closed || retired,
    recoveryOnly: () => false,
    preservingInput: () => false,
    // The catalog binds each hold to a generation. Let a pending draft
    // transaction publish its generation before reserving a later submission.
    plainLocal: () => false,
    load: () => binding.raw.loadWorkspace(),
  });
  const workspace: WebWorkspace = {
    repository,
    backup,
    onRestoreReadFailure(listener) {
      reopen = listener;
    },
    close() {
      reopen = undefined;
      if (closed) return;
      closed = true;
      try {
        binding.index.dispose();
      } finally {
        try {
          backup.dispose();
        } finally {
          db.close();
        }
      }
    },
  };
  return {
    workspace,
    adopt,
    adoptionOptions,
    get index() {
      return binding.index;
    },
    get session() {
      return binding.session;
    },
  };
}
