import type {
  BrowserBackupControls,
  BrowserBackupState,
} from '../platform/browser-backup-files';
import type { BackupExport, Repository } from '../platform/workspace';
import type { WorkspaceSnapshot } from '../domain/notes';
import type { CatalogDatabase, Manifest, Profile } from './database';
import type { CatalogSession } from './session';
import {
  stageLibrary,
  exportLibrary,
  exportRetiredLibrary,
  previewLibrary,
  restoreLibrary,
  retiredLibraries,
  retirementStatus,
  type TransferSummary,
} from './transfer';
import { pruneRetiredLibrary } from './transfer-prune';
import type { RetiredLibrary } from './transfer-retired';
import {
  hasInterruptedArchive,
  exportInterruptedArchive,
} from './interrupted-archive';
import { exportV8 } from './export-v8';
import { reviewV8 } from './import-v8';
import { maxPinned } from './workspace-windows';

import { replacementNotice, reviewRestoreBinding } from './cloud-restore';

type Capabilities = Pick<
  Repository,
  | 'exportBackup'
  | 'exportV8Backup'
  | 'exportPreviousNotes'
  | 'previewRestore'
  | 'confirmRestore'
>;
type Selection = {
  binding: Awaited<ReturnType<typeof reviewRestoreBinding>>;
  file: File;
  format: 'v8' | 'catalog';
  token: string;
  checksum: string;
  epoch: string;
  revision: number;
};

export interface CatalogFiles extends BrowserBackupControls {
  discoverPreviousNotes(): Promise<void>;
  bind(
    session: CatalogSession,
    adopt: (next: Manifest) => Promise<WorkspaceSnapshot>,
  ): Capabilities;
}

function checkView(summary: TransferSummary) {
  if (summary.pinned > maxPinned)
    throw Error(
      `This backup exceeds the sidebar limit of ${maxPinned.toLocaleString()} distinct trees and grouped notes.`,
    );
}

// Read bounded slices on both passes. The first validates without staging.
// The second must match the exact preview before the generation can change.
async function* read(file: File, check: () => void) {
  const chunk = 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += chunk) {
    check();
    const bytes = await file.slice(offset, offset + chunk).arrayBuffer();
    check();
    yield new Uint8Array(bytes);
  }
}

export function catalogFiles(
  db: CatalogDatabase,
  profile: Profile,
  saveFile?: (
    stream: AsyncIterable<Uint8Array>,
    kind: BackupExport | 'oldest' | 'recovery',
  ) => Promise<string | null>,
): CatalogFiles {
  const listeners = new Set<(next: BrowserBackupState) => void>();
  let current: BrowserBackupState = { download: null, hasPreviousNotes: false };
  let staged: File | undefined;
  let preview: Selection | undefined;
  let disposed = false;
  let generation = 0;
  let bound: CatalogSession | undefined;
  let discovery = 0;
  let exporting = false;

  function active() {
    if (disposed) throw Error('The workspace closed.');
  }

  function publish(next: BrowserBackupState) {
    if (current.download && current.download !== next.download)
      URL.revokeObjectURL(current.download.url);
    if (
      current.overflowRecovery &&
      current.overflowRecovery !== next.overflowRecovery
    )
      URL.revokeObjectURL(current.overflowRecovery.url);
    current = next;
    for (const listener of listeners) listener(next);
  }

  function download(
    kind: BackupExport | 'oldest' | 'recovery',
    filename: string,
    file: Blob,
  ) {
    const url = URL.createObjectURL(file);
    const fileLink = { kind, filename, url };
    publish(
      kind === 'recovery'
        ? { ...current, overflowRecovery: fileLink }
        : { ...current, download: fileLink },
    );
    return filename;
  }

  function beginV8Export() {
    if (current.download?.kind === 'v8')
      publish({ ...current, download: null });
  }

  function olderCopy(oldest: RetiredLibrary, session: CatalogSession) {
    const token = crypto.randomUUID();
    const owner = generation;
    function check() {
      active();
      if (
        owner !== generation ||
        session !== bound ||
        current.oldest?.token !== token
      )
        throw Error('The previous copies changed. Review them again.');
    }
    return {
      token,
      items: oldest.items,
      retiredAt: oldest.retiredAt,
      async export() {
        check();
        try {
          return await prepare('previous', session, { copy: oldest, check });
        } catch (error) {
          if (!disposed && owner === generation)
            await discoverPreviousNotes().catch(() => {});
          throw error;
        }
      },
      async remove(saved: File) {
        check();
        try {
          await pruneRetiredLibrary(
            db,
            profile,
            session.bound,
            oldest,
            read(saved, check),
            check,
          );
        } finally {
          // A failure after the removal marker commits can leave cleanup
          // pending. Never leave an obsolete button targeting its successor.
          if (!disposed && owner === generation) {
            publish({
              ...current,
              oldest: undefined,
              download:
                current.download?.kind === 'oldest' ? null : current.download,
            });
            await discoverPreviousNotes().catch(() => {});
          }
        }
      },
    };
  }

  let archiveRequest = 0;
  async function discoverInterrupted() {
    active();
    const owner = generation;
    const request = ++archiveRequest;
    const interrupted = await hasInterruptedArchive(db, profile).catch(
      () => null,
    );
    if (disposed || owner !== generation || request !== archiveRequest) return;
    const session = bound;
    // Older copy discovery can fail separately. Preserve access to the
    // private archive, including after a restore or account sign-out.
    publish({
      ...current,
      retryInterruptedCheck:
        interrupted === null ? discoverInterrupted : undefined,
      exportInterrupted:
        interrupted === null
          ? current.exportInterrupted
          : interrupted && session
            ? () => {
                active();
                if (owner !== generation)
                  throw Error('The library changed. Try again.');
                return prepare('recovery', session);
              }
            : undefined,
    });
  }

  async function discoverPreviousNotes() {
    active();
    const owner = generation;
    const request = ++discovery;
    try {
      await readCopies(owner, request);
    } catch (error) {
      if (disposed || owner !== generation || request !== discovery) return;
      publish({ ...current, previousCheck: 'failed' });
      throw error;
    }
  }

  async function readCopies(owner: number, request: number) {
    await discoverInterrupted();
    if (disposed || owner !== generation || request !== discovery) return;
    const { copies, cleanupPending } = await retirementStatus(db, profile);
    const notice = await replacementNotice(
      db,
      bound?.bound.epoch,
      copies[0]?.epoch,
    );
    if (disposed || owner !== generation || request !== discovery) return;
    const oldest =
      !cleanupPending && copies.length > 1 ? copies.at(-1) : undefined;
    publish({
      ...current,
      previousCheck: undefined,
      hasPreviousNotes: !!copies.length,
      replacement: notice && {
        conflict: notice.conflict,
        async dismiss() {
          await notice.dismiss();
          if (disposed || owner !== generation) return;
          if (request !== discovery) await discoverPreviousNotes();
          else publish({ ...current, replacement: undefined });
        },
      },
      cleanupPending,
      download: current.download?.kind === 'oldest' ? null : current.download,
      ...(oldest && bound
        ? { oldest: olderCopy(oldest, bound) }
        : { oldest: undefined }),
    });
  }

  async function prepare(
    kind: BackupExport | 'recovery',
    session: CatalogSession,
    older?: { copy: RetiredLibrary; check: () => void },
  ) {
    active();
    if (exporting) throw Error('A backup is already in progress.');
    exporting = true;
    const owner = generation;
    function check() {
      active();
      older?.check();
      if (owner !== generation)
        throw Error('The library changed during export.');
    }
    try {
      let input: AsyncIterable<Uint8Array>;
      if (kind === 'recovery') {
        if (current.overflowRecovery)
          publish({ ...current, overflowRecovery: undefined });
        input = exportInterruptedArchive(db, profile);
      } else if (kind === 'v8') {
        beginV8Export();
        const { text, recheck } = await exportV8(db, session.bound);
        check();
        if (!saveFile)
          return download(
            kind,
            'scratchtree-backup-v8.json',
            new Blob([text], { type: 'application/json' }),
          );
        // The native picker and temporary file writes can both outlive the
        // captured catalog. Recheck its binding before and after appending.
        async function* portable() {
          await recheck();
          yield new TextEncoder().encode(text);
          await recheck();
        }
        input = portable();
      } else if (older) {
        input = exportRetiredLibrary(db, profile, older.copy);
      } else if (kind === 'previous') {
        const [last] = await retiredLibraries(db, profile);
        check();
        publish({ ...current, hasPreviousNotes: !!last });
        if (!last) return null;
        input = exportRetiredLibrary(db, profile, last);
      } else {
        input = exportLibrary(db, profile, session.bound);
      }
      // Recheck after the save dialog and each write, including the trailer.
      // Throwing before stream completion aborts the native temporary file.
      async function* owned() {
        check();
        for await (const bytes of input) {
          check();
          yield bytes;
          check();
        }
        check();
      }
      if (saveFile) {
        const path = await saveFile(owned(), older ? 'oldest' : kind);
        check();
        return path;
      }
      const parts: Blob[] = [];
      // Release each JS byte array after handing it to the browser's Blob store.
      // No URL becomes visible until the generator has checked its trailer.
      for await (const bytes of owned())
        parts.push(new Blob([new Uint8Array(bytes)]));
      check();
      if (kind === 'recovery')
        return download(
          kind,
          'scratchtree-interrupted-archive.json',
          new Blob(parts, { type: 'application/json' }),
        );
      const filename = older
        ? 'scratchtree-oldest-copy.jsonl'
        : kind === 'previous'
          ? 'scratchtree-previous-notes.jsonl'
          : 'scratchtree-backup.jsonl';
      return download(
        older ? 'oldest' : kind,
        filename,
        new Blob(parts, { type: 'application/x-ndjson' }),
      );
    } finally {
      exporting = false;
    }
  }

  async function unsupported(): Promise<never> {
    throw Error('Use the streaming backup controls for this profile.');
  }

  return {
    chooseRead: unsupported,
    chooseWrite: unsupported,
    writeSafety: unsupported,
    accept: '.json,.jsonl,application/json,application/x-ndjson',
    writesDirectly: !!saveFile,
    ...(profile.kind === 'local' && { beginV8Export }),
    async stageRestoreFile(file) {
      active();
      staged = file;
    },
    discardRestoreFile() {
      staged = undefined;
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      listener(current);
      return () => listeners.delete(listener);
    },
    discoverPreviousNotes,
    dispose() {
      disposed = true;
      generation++;
      staged = preview = undefined;
      listeners.clear();
      publish({ download: null, hasPreviousNotes: false });
    },
    bind(session, adopt) {
      if (bound && bound.bound.epoch !== session.bound.epoch) {
        // The latest Previous notes copy has changed. Reject late results
        // from the old generation before exposing any replacement controls.
        generation++;
        staged = preview = undefined;
        publish({
          download: null,
          hasPreviousNotes: false,
          previousCheck: 'pending',
        });
      }
      bound = session;
      return {
        exportBackup: () => prepare('backup', session),
        ...(profile.kind === 'local' && {
          exportV8Backup: () => prepare('v8', session),
        }),
        exportPreviousNotes: () => prepare('previous', session),
        async previewRestore() {
          active();
          const file = staged;
          staged = preview = undefined;
          if (!file) return null;
          const { epoch, revision } = session.bound;
          // Catalog frames start with a literal array opener. V8 accepts
          // objects with a UTF-8 BOM or leading JSON whitespace.
          const format =
            (await file.slice(0, 1).text()) === '[' ? 'catalog' : 'v8';
          active();
          const summary =
            format === 'v8'
              ? (await reviewV8(file)).summary
              : await previewLibrary(read(file, active), profile);
          checkView(summary);
          active();
          const token = crypto.randomUUID();
          const binding = await reviewRestoreBinding(db, session.info);
          active();
          preview = {
            binding,
            file,
            format,
            token,
            checksum: summary.checksum,
            epoch,
            revision,
          };
          return {
            token,
            notes: summary.items,
            drafts: summary.drafts,
            trees: summary.trees,
            warning:
              (binding.pending ? 'A pending upload may finish first. ' : '') +
              (binding.shared
                ? 'This replaces the shared notes on every device when sync resumes and the backup fits your storage allowance. Each device keeps its previous notes. If another device syncs changes first, your restored copy stays in Previous notes instead.'
                : saveFile
                  ? 'This replaces the notes on this device. A copy of the current notes will remain on this device.'
                  : 'This replaces the notes in this browser. A copy of the current notes will remain on this device.') +
              (summary.expiredTrash
                ? ' Imported Trash older than 180 days can be permanently deleted during automatic cleanup.'
                : ''),
          };
        },
        async confirmRestore(token, confirm) {
          active();
          if (!preview || token !== preview.token)
            throw Error('Review the backup again.');
          if (!confirm) {
            preview = undefined;
            return null;
          }
          const { file, format, checksum, epoch, revision, binding } = preview;
          const v8 = format === 'v8' ? await reviewV8(file) : null;
          if (v8 && v8.summary.checksum !== checksum)
            throw Error('The backup changed after preview.');
          active();
          const next = v8
            ? await stageLibrary(
                db,
                profile,
                v8.input,
                { epoch, revision },
                binding.activate,
              )
            : await restoreLibrary(
                db,
                profile,
                read(file, active),
                { epoch, revision },
                {
                  checksum,
                  validate(summary) {
                    active();
                    checkView(summary);
                  },
                },
                binding.activate,
              );
          // Publication is atomic. A reload following a lost reply opens the
          // new generation. Never replay the replacement on its successor.
          preview = undefined;
          return adopt(next);
        },
      };
    },
  };
}
