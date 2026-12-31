import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { catalogFiles } from '../../src/lib/catalog/browser-files';
import type { CatalogDatabase } from '../../src/lib/catalog/database';
import { hasInterruptedArchive } from '../../src/lib/catalog/interrupted-archive';
import { exportV8 } from '../../src/lib/catalog/export-v8';
import { saveNativeCatalog } from '../../src/lib/catalog/native-export';
import type { CatalogSession } from '../../src/lib/catalog/session';
import {
  retiredLibraries,
  retirementStatus,
  type RetiredLibrary,
} from '../../src/lib/catalog/transfer';
import type { BrowserBackupState } from '../../src/lib/platform/browser-backup-files';
import {
  bindSessionRepository,
  sessionWriteQueue,
} from '../../src/lib/sync/repository-facade';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { MemoryRepository } from '../fixtures/memory';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../src/lib/catalog/export-v8', () => ({ exportV8: vi.fn() }));
vi.mock('../../src/lib/catalog/interrupted-archive', () => ({
  hasInterruptedArchive: vi.fn(),
  async *exportInterruptedArchive() {
    yield new TextEncoder().encode('private 雪');
  },
}));
vi.mock('../../src/lib/catalog/transfer', () => ({
  retiredLibraries: vi.fn(),
  retirementStatus: vi.fn(),
  async *exportLibrary() {
    yield new TextEncoder().encode('active');
  },
  async *exportRetiredLibrary() {
    yield new TextEncoder().encode('previous');
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(hasInterruptedArchive).mockResolvedValue(false);
  vi.mocked(retiredLibraries).mockResolvedValue([{} as RetiredLibrary]);
  vi.mocked(retirementStatus).mockResolvedValue({
    copies: [{} as RetiredLibrary],
    cleanupPending: false,
  });
});

function setup(native = false) {
  const files = catalogFiles(
    {
      table: () => ({ get: async () => undefined }),
    } as unknown as CatalogDatabase,
    { kind: 'local' },
    native ? saveNativeCatalog : undefined,
  );
  const repo = Object.assign(
    new MemoryRepository(),
    files.bind(
      { bound: { epoch: 'active', revision: 0 } } as CatalogSession,
      vi.fn(),
    ),
  );
  return { files, repo };
}

it('publishes delayed discovery without replacing the active download', async () => {
  const { files, repo } = setup();
  const lookup = Promise.withResolvers<RetiredLibrary[]>();
  vi.mocked(retirementStatus).mockReturnValueOnce(
    lookup.promise.then((copies) => ({ copies, cleanupPending: false })),
  );
  const changes: BrowserBackupState[] = [];
  files.subscribe((state) => changes.push(state));
  const discovery = files.discoverPreviousNotes();
  await repo.exportBackup();
  lookup.resolve([{} as RetiredLibrary]);
  await discovery;
  expect(changes.at(-1)).toMatchObject({
    hasPreviousNotes: true,
    download: { kind: 'backup' },
  });
  files.dispose();
});

it('holds lifecycle flush and a current export behind the previous export', async () => {
  const { files, repo } = setup(true);
  const controller = new WorkspaceController(
    bindSessionRepository({
      current: () => repo,
      writes: sessionWriteQueue(),
      closed: () => false,
      recoveryOnly: () => false,
      preservingInput: () => false,
      plainLocal: () => false,
      load: () => repo.loadWorkspace(),
    }),
  );
  await controller.start();
  const dialog = Promise.withResolvers<null>();
  vi.mocked(invoke).mockReturnValueOnce(dialog.promise).mockResolvedValue(null);
  const previous = controller.export('Previous notes exported', 'previous');
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  expect(invoke).toHaveBeenCalledWith('recovery_begin', {
    catalog: true,
    previous: true,
  });
  expect(controller.state.operation).toBe('export');
  const flushed = vi.fn();
  const flush = controller.flush().then(flushed);
  const current = controller.export();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(flushed).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(1);
  dialog.resolve(null);
  await Promise.all([previous, flush, current]);
  expect(flushed).toHaveBeenCalledWith(true);
  expect(invoke).toHaveBeenLastCalledWith('recovery_begin', { catalog: true });
  expect(controller.state.status).toBe('Export cancelled');
  expect(controller.state.operation).toBeNull();
  controller.dispose();
  files.dispose();
});

it.each(['recovery_begin', 'recovery_append'])(
  'aborts native export on disposal during %s, even on the last chunk',
  async (phase) => {
    const { files, repo } = setup(true);
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === phase) files.dispose();
      return command === 'recovery_begin' ? 'job' : undefined;
    });
    await expect(repo.exportBackup()).rejects.toThrow(/closed/);
    expect(invoke).toHaveBeenLastCalledWith('recovery_abort', { id: 'job' });
    expect(invoke).not.toHaveBeenCalledWith(
      'recovery_finish',
      expect.anything(),
    );
  },
);

it('only offers the native JSON save dialog after successful portable validation', async () => {
  const { files, repo } = setup(true);
  vi.mocked(exportV8).mockRejectedValueOnce(Error('Too large'));
  await expect(repo.exportV8Backup!()).rejects.toThrow('Too large');
  expect(invoke).not.toHaveBeenCalled();
  const text = '{"format":"scratchtree","version":8}';
  vi.mocked(exportV8).mockResolvedValue({ text, recheck: vi.fn() });
  vi.mocked(invoke).mockResolvedValueOnce(null);
  await expect(repo.exportV8Backup!()).resolves.toBeNull();
  expect(invoke).toHaveBeenCalledExactlyOnceWith('recovery_begin', {
    catalog: true,
    portable: true,
  });
  files.dispose();
});

it.each(['dialog', 'append', 'disposed'])(
  'aborts V8 publication on invalidation during %s',
  async (phase) => {
    const { files, repo } = setup(true);
    const wait = Promise.withResolvers<string>();
    let stale = false;
    vi.mocked(exportV8).mockResolvedValue({
      text: '{"version":8}',
      recheck: async () => {
        if (stale) throw Error('Catalog changed.');
      },
    });
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'recovery_begin') return wait.promise;
      if (command === 'recovery_append') stale = true;
    });
    const pending = repo.exportV8Backup!();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    if (phase === 'disposed') files.dispose();
    if (phase === 'dialog') stale = true;
    wait.resolve('job');
    await expect(pending).rejects.toThrow(/changed|closed/);
    expect(vi.mocked(invoke).mock.calls.map(([name]) => name)).toEqual([
      'recovery_begin',
      ...(phase === 'append' ? ['recovery_append'] : []),
      'recovery_abort',
    ]);
    files.dispose();
  },
);

it('suggests a distinct native destination for the oldest copy', async () => {
  const { files } = setup(true);
  const copies = [
    {} as RetiredLibrary,
    { items: 1, retiredAt: 123 } as RetiredLibrary,
  ];
  vi.mocked(retirementStatus).mockResolvedValue({
    copies,
    cleanupPending: false,
  });
  let state!: BrowserBackupState;
  files.subscribe((next) => (state = next));
  await files.discoverPreviousNotes();
  vi.mocked(invoke).mockResolvedValueOnce(null);
  await state.oldest!.export();
  expect(invoke).toHaveBeenCalledExactlyOnceWith('recovery_begin', {
    catalog: true,
    oldest: true,
  });
  files.dispose();
});

it('aborts an older export when discovery changes the displayed target during a native save', async () => {
  const { files } = setup(true);
  const copies = [
    {} as RetiredLibrary,
    { items: 1, retiredAt: 123 } as RetiredLibrary,
  ];
  vi.mocked(retirementStatus).mockResolvedValue({
    copies,
    cleanupPending: false,
  });
  let state!: BrowserBackupState;
  files.subscribe((next) => (state = next));
  await files.discoverPreviousNotes();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === 'recovery_begin') return 'job';
    if (command === 'recovery_append') await files.discoverPreviousNotes();
  });
  await expect(state.oldest!.export()).rejects.toThrow(/changed/);
  expect(invoke).toHaveBeenLastCalledWith('recovery_abort', { id: 'job' });
  files.dispose();
});

it('uses the recovery picker for a separate private archive and invalidates stale exports', async () => {
  const { files } = setup(true);
  let current!: BrowserBackupState;
  files.subscribe((state) => (current = state));
  await files.discoverPreviousNotes();
  expect(current.exportInterrupted).toBeUndefined();
  vi.mocked(hasInterruptedArchive).mockResolvedValue(true);
  await files.discoverPreviousNotes();
  const save = current.exportInterrupted!;
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === 'recovery_begin'
      ? 'archive'
      : command === 'recovery_finish'
        ? 'saved.json'
        : undefined,
  );
  await expect(save()).resolves.toBe('saved.json');
  expect(invoke).toHaveBeenCalledWith('recovery_begin', {
    catalog: true,
    interrupted: true,
  });
  expect(invoke).toHaveBeenCalledWith('recovery_append', {
    id: 'archive',
    index: 0,
    chunk: 'private 雪',
  });
  expect(invoke).toHaveBeenLastCalledWith('recovery_finish', { id: 'archive' });
  files.dispose();
  expect(save).toThrow('closed');
});

it('keeps older copies discoverable when the separate archive lookup fails', async () => {
  const { files } = setup();
  let current!: BrowserBackupState;
  files.subscribe((state) => (current = state));
  vi.mocked(hasInterruptedArchive).mockRejectedValueOnce(Error('unavailable'));
  await files.discoverPreviousNotes();
  expect(current.hasPreviousNotes).toBe(true);
  expect(current.retryInterruptedCheck).toBeDefined();
  await current.retryInterruptedCheck!();
  expect(current.retryInterruptedCheck).toBeUndefined();
  expect(retirementStatus).toHaveBeenCalledTimes(1);
  files.dispose();
});

it('exports retained work while preserving a failed checkpoint and its retry', async () => {
  const { repo, files } = setup();
  const controller = new WorkspaceController(repo);
  await controller.start();
  repo.fail = 'checkpoint';
  controller.editSource('Keep this draft');
  const action = vi.fn(async () => 'private.json');
  expect(await controller.backupAction('Backup exported', action)).toBe(false);
  expect(action).not.toHaveBeenCalled();
  const error = controller.state.error;
  expect(error).toMatch(/checkpoint/);
  expect(await controller.exportInterruptedWork(action)).toBe('private.json');
  expect(action).toHaveBeenCalledTimes(1);
  expect(controller.state.error).toBe(error);
  expect(controller.state.operation).toBeNull();
  repo.fail = null;
  expect(await controller.flush()).toBe(true);
  expect(
    (await repo.loadWorkspace()).drafts.some(
      (d) => d.markdown === 'Keep this draft',
    ),
  ).toBe(true);
  controller.dispose();
  files.dispose();
});

it('keeps recovery reachable when checking a replacement fails and ignores late results from an old library', async () => {
  const { files } = setup();
  let state!: BrowserBackupState;
  files.subscribe((value) => (state = value));
  const first = Promise.withResolvers<RetiredLibrary[]>();
  vi.mocked(retirementStatus).mockReturnValueOnce(
    first.promise.then((copies) => ({ copies, cleanupPending: false })),
  );
  const late = files.discoverPreviousNotes();
  await vi.waitFor(() => expect(retirementStatus).toHaveBeenCalledTimes(1));
  files.bind(
    { bound: { epoch: 'replacement', revision: 0 } } as CatalogSession,
    vi.fn(),
  );
  expect(state.previousCheck).toBe('pending');
  vi.mocked(retirementStatus).mockRejectedValueOnce(Error('unavailable'));
  await expect(files.discoverPreviousNotes()).rejects.toThrow('unavailable');
  first.resolve([]);
  await late;
  expect(state.previousCheck).toBe('failed');
  await files.discoverPreviousNotes();
  expect(state.previousCheck).toBeUndefined();
  expect(state.hasPreviousNotes).toBe(true);
  files.dispose();
});
