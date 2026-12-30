import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { catalogFiles } from '../../src/lib/catalog/browser-files';
import type { CatalogDatabase } from '../../src/lib/catalog/database';
import { saveNativeCatalog } from '../../src/lib/catalog/native-export';
import type { CatalogSession } from '../../src/lib/catalog/session';
import {
  retiredLibraries,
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
vi.mock('../../src/lib/catalog/transfer', () => ({
  retiredLibraries: vi.fn(),
  async *exportLibrary() {
    yield new TextEncoder().encode('active');
  },
  async *exportRetiredLibrary() {
    yield new TextEncoder().encode('previous');
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(retiredLibraries).mockResolvedValue([{} as RetiredLibrary]);
});

function setup(native = false) {
  const files = catalogFiles(
    {} as CatalogDatabase,
    { kind: 'local' },
    native ? saveNativeCatalog : undefined,
  );
  const repo = Object.assign(
    new MemoryRepository(),
    files.bind({} as CatalogSession, vi.fn()),
  );
  return { files, repo };
}

it('publishes delayed discovery without replacing the active download', async () => {
  const { files, repo } = setup();
  const lookup = Promise.withResolvers<RetiredLibrary[]>();
  vi.mocked(retiredLibraries).mockReturnValueOnce(lookup.promise);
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
