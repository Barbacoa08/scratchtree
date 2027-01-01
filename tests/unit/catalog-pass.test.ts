import { afterEach, expect, it, vi } from 'vitest';
import {
  runCatalogPass,
  runCatalogWorker,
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

it('forwards worker stages and a safe failure category without the work payload', async () => {
  vi.stubGlobal('Worker', SyntheticWorker);
  const stage = vi.fn();
  const pass = runCatalogPass(
    {
      account: 'synthetic',
      name: 'synthetic',
      url: 'https://fixture.dexie.cloud',
      expectedEpoch: crypto.randomUUID(),
    },
    new AbortController().signal,
    { token: async () => 'test', addSlot: async () => {} },
    async () => false,
    stage,
  );
  const outcome = pass.catch((error: unknown) => error);
  const worker = SyntheticWorker.opened;
  expect(worker.postMessage.mock.calls[0][0].request.trace).toBe(true);
  worker.onmessage?.({ data: { kind: 'stage', stage: 'discovery' } });
  worker.onmessage?.({
    data: { kind: 'failed', category: 'invalid-response' },
  });
  const error = await outcome;
  expect(stage.mock.calls).toEqual([['discovery']]);
  expect(error).toMatchObject({
    message: 'Catalog sync was interrupted. Retry sync.',
    category: 'invalid-response',
  });
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('distinguishes the worker deadline from an unknown worker failure', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('Worker', SyntheticWorker);
  const stage = vi.fn();
  const pass = runCatalogPass(
    {
      account: 'synthetic',
      name: 'synthetic',
      url: 'https://fixture.dexie.cloud',
      expectedEpoch: crypto.randomUUID(),
    },
    new AbortController().signal,
    { token: async () => 'test', addSlot: async () => {} },
    async () => false,
    stage,
  );
  const outcome = pass.catch((error: unknown) => error);
  SyntheticWorker.opened.onmessage?.({
    data: { kind: 'stage', stage: 'transfer' },
  });
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(stage.mock.calls).toEqual([['transfer']]);
  expect(await outcome).toMatchObject({ category: 'timeout' });
});

it('refuses credential requests from the record journal worker', async () => {
  const worker = new SyntheticWorker();
  const pass = runCatalogWorker(
    {
      name: 'synthetic',
      url: 'https://fixture.dexie.cloud',
      account: 'fixture',
      expectedEpoch: crypto.randomUUID(),
    },
    new AbortController().signal,
    worker as unknown as Worker,
    async () => false,
  );
  worker.onmessage?.({ data: { kind: 'token' } });
  await expect(pass).rejects.toThrow();
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  expect(worker.terminate).toHaveBeenCalled();
});
