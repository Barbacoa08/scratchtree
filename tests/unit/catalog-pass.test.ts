import { afterEach, expect, it, vi } from 'vitest';
import {
  runCatalogPass,
  type WorkerReply,
} from '../../src/lib/catalog/cloud-pass';
import type { SyncResult } from '../../src/lib/catalog/cloud-sync';
import { freeze } from '../../src/lib/catalog/cloud-journal';

class SyntheticWorker {
  static opened: SyntheticWorker;
  onmessage: ((event: { data: WorkerReply }) => void) | null = null;
  terminate = vi.fn();
  postMessage = vi.fn();
  constructor() {
    SyntheticWorker.opened = this;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['cleanup timeout', 'owner cancellation'] as const)(
  'settles a confirmed pass after %s',
  async (reason) => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', SyntheticWorker);
    const account = 'synth';
    const epoch = crypto.randomUUID();
    const { proposal } = await freeze(account, epoch, 0, {
      items: [],
      purges: [],
    });
    const result: SyncResult = {
      status: 'confirmed',
      head: { ...proposal, revision: 1, bytes: 0 },
    };
    const owner = new AbortController();
    const pass = runCatalogPass(
      {
        account,
        name: 'synthetic',
        url: 'https://fixture.dexie.cloud',
        expectedEpoch: epoch,
      },
      owner.signal,
      { token: async () => 'test', addSlot: async () => {} },
      async () => false,
    );
    const completed = pass.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    const worker = SyntheticWorker.opened;
    worker.onmessage?.({ data: { kind: 'reconciled', result } });
    if (reason === 'owner cancellation') {
      const error = Error('Signed out');
      owner.abort(error);
      expect(await completed).toEqual({ error });
    } else {
      await vi.advanceTimersByTimeAsync(3000);
      expect(await completed).toEqual({ result });
    }
    expect(worker.terminate).toHaveBeenCalledOnce();
  },
);
