// The catalog remains restricted to disposable profiles. The release opener
// stays on BackupV8 until the two stores have the same command coverage.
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
import { CatalogSession } from './session';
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
    const raw = windowRepository(
      session,
      new WorkspaceWindows(session),
      index,
      timings,
    );
    if ('bind' in backup) Object.assign(raw, backup.bind(session, adopt));
    return { session, index, raw };
  }
  async function adopt(next: Manifest): Promise<WorkspaceSnapshot> {
    // Publication already committed. Never allow the old binding to accept
    // queued work, even if the first read of the new library fails.
    retired = true;
    binding.index.dispose();
    let replacement: Awaited<ReturnType<typeof bind>> | undefined;
    try {
      replacement = await bind();
      if (replacement.session.bound.epoch !== next.epoch)
        throw Error('The library changed during restore.');
      const view = await replacement.raw.loadWorkspace();
      signal.throwIfAborted();
      if (closed) throw Error('The workspace closed.');
      binding = replacement;
      retired = false;
      void binding.index.build().catch(() => {});
      return view;
    } catch (error) {
      replacement?.index.dispose();
      if (!closed && !signal.aborted) reopen?.();
      throw error;
    }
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
    get index() {
      return binding.index;
    },
    get session() {
      return binding.session;
    },
  };
}
