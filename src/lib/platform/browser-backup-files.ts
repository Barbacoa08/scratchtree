import { MAX_ENVELOPE } from '../domain/notes';
import type { ScratchtreeDatabase } from '../sync/database';
import type { BackupExport } from './workspace';
import type { BackupFiles } from './backup-files';

const safetyKey = 'browser-restore-safety';

interface PreparedDownload {
  kind: BackupExport | 'oldest' | 'recovery';
  filename: string;
  url: string;
}

export interface BrowserBackupState {
  download: PreparedDownload | null;
  overflowRecovery?: PreparedDownload;
  retryInterruptedCheck?: () => Promise<void>;
  exportInterrupted?: () => Promise<string | null>;
  hasPreviousNotes: boolean;
  /** Replacement discovery must distinguish unverified copies from an empty list. */
  previousCheck?: 'pending' | 'failed';
  cleanupPending?: boolean;
  replacement?: { conflict: boolean; dismiss(): Promise<void> };
  oldest?: {
    token: string;
    items: number;
    retiredAt: number;
    export(): Promise<string | null>;
    remove(saved: File): Promise<void>;
  };
}

export interface BrowserBackupControls extends BackupFiles {
  readonly accept?: string;
  readonly writesDirectly?: boolean;
  /** Discard any prior portable result before the new export's save checkpoint. */
  beginV8Export?(): void;
  stageRestoreFile(file: File): Promise<void>;
  discardRestoreFile(): void;
  subscribe(listener: (state: BrowserBackupState) => void): () => void;
  dispose(): void;
}

// Small safety files can be prepared on open. Streaming profiles only
// discover availability here and export through the repository on request.
export type BrowserBackupFiles = BrowserBackupControls &
  (
    | { preparePreviousNotesDownload(): Promise<void> }
    | { discoverPreviousNotes(): Promise<void> }
  );

export function createBrowserBackupFiles(
  db: ScratchtreeDatabase,
): BrowserBackupFiles {
  let staged: File | null = null;
  let disposed = false;
  let downloadRequest = 0;
  let state: BrowserBackupState = { download: null, hasPreviousNotes: false };
  const listeners = new Set<(state: BrowserBackupState) => void>();

  function publish(next: BrowserBackupState) {
    if (state.download && state.download !== next.download)
      URL.revokeObjectURL(state.download.url);
    if (
      state.overflowRecovery &&
      next.overflowRecovery !== state.overflowRecovery
    )
      URL.revokeObjectURL(state.overflowRecovery.url);
    state = next;
    for (const listener of listeners) listener(state);
  }

  function prepare(
    parts: BlobPart[],
    kind: 'backup' | 'previous' | 'recovery',
  ) {
    const filename = {
      backup: 'scratchtree-backup.json',
      previous: 'scratchtree-previous-notes.json',
      recovery: 'scratchtree-recovery.json',
    }[kind];
    return {
      kind,
      filename,
      url: URL.createObjectURL(new Blob(parts, { type: 'application/json' })),
    };
  }

  return {
    restoreWarning: 'This replaces the notes in this browser.',
    async stageRestoreFile(file) {
      if (!disposed) staged = file;
    },
    discardRestoreFile() {
      staged = null;
    },
    async chooseRead() {
      const file = staged;
      staged = null;
      if (!file) return null;
      if (file.size > MAX_ENVELOPE)
        throw new Error('Backup exceeds the 10 MiB capacity.');
      const buffer = await file.arrayBuffer();
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        throw new Error('Backup must be a valid UTF-8 file.');
      }
    },
    async chooseWrite(text) {
      if (disposed) return null;
      downloadRequest++;
      const download = prepare([text], 'backup');
      publish({ hasPreviousNotes: state.hasPreviousNotes, download });
      return download.filename;
    },
    async chooseBackupAndRecovery(text, chunks) {
      if (disposed) return null;
      const request = ++downloadRequest;
      const parts: string[] = [];
      for await (const chunk of chunks) {
        if (disposed || request !== downloadRequest) return null;
        parts.push(chunk);
      }
      if (disposed || request !== downloadRequest) return null;
      const download = prepare([text], 'backup');
      let overflowRecovery: PreparedDownload;
      try {
        overflowRecovery = prepare(parts, 'recovery');
      } catch (error) {
        URL.revokeObjectURL(download.url);
        throw error;
      }
      publish({
        hasPreviousNotes: state.hasPreviousNotes,
        download,
        overflowRecovery,
      });
      return download.filename;
    },
    async chooseRecoveryWrite(chunks) {
      if (disposed) return null;
      const request = ++downloadRequest;
      const parts: string[] = [];
      for await (const chunk of chunks) {
        if (disposed || request !== downloadRequest) return null;
        parts.push(chunk);
      }
      if (disposed || request !== downloadRequest) return null;
      const download = prepare(parts, 'recovery');
      publish({ hasPreviousNotes: state.hasPreviousNotes, download });
      return download.filename;
    },
    async writeSafety(text) {
      if (disposed) throw new Error('The browser workspace closed.');
      try {
        if (new TextEncoder().encode(text).byteLength > MAX_ENVELOPE)
          throw new Error('Safety backup exceeds the 10 MiB capacity.');
        await db.transaction('rw', db.device, () =>
          db.device.put({ key: safetyKey, value: text }),
        );
      } catch {
        throw new Error(
          'Could not save the previous notes in this browser. Restore can be retried.',
        );
      }
      if (disposed) throw new Error('The browser workspace closed.');
      downloadRequest++;
      let download = state.download;
      if (!download || download.kind === 'previous') {
        try {
          download = prepare([text], 'previous');
        } catch {
          // The saved copy remains available for another download attempt.
          download = null;
        }
      }
      publish({ download, hasPreviousNotes: true });
    },
    async preparePreviousNotesDownload() {
      if (disposed) return;
      const request = ++downloadRequest;
      const text = (await db.device.get(safetyKey))?.value;
      if (disposed || typeof text !== 'string') return;
      let download = state.download;
      try {
        if (request === downloadRequest) download = prepare([text], 'previous');
      } finally {
        publish({ download, hasPreviousNotes: true });
      }
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      staged = null;
      listeners.clear();
      publish({ download: null, hasPreviousNotes: false });
    },
  };
}
