import { describe, expect, it } from 'vitest';
import { channel, serve } from '../../src/lib/catalog/records/control';
import { MaintenanceDraftChanged } from '../../src/lib/catalog/cloud-journal';
import { CatalogSyncError } from '../../src/lib/catalog/cloud-diagnostic-error';

describe('Record worker handoff', () => {
  it('copies only the requested segment and leaves the remaining snapshot available', async () => {
    const snapshot = new Uint8Array(8 * 1024 * 1024).fill(77);
    const { port1, port2 } = new MessageChannel();
    const { signal } = new AbortController();
    const api = {
      async segment() {
        return snapshot.subarray(2000, 2333);
      },
    };
    try {
      serve(port2, api, signal);
      const call = channel<typeof api>(port1, signal);
      const segment = await call('segment');
      expect(segment.buffer.byteLength).toBe(333);
      expect(segment).toEqual(snapshot.subarray(2000, 2333));
      expect(snapshot.byteLength).toBe(8 * 1024 * 1024);
    } finally {
      port1.close();
      port2.close();
    }
  });
  it('keeps nested replies paired, preserves refusals, and sends only error categories', async () => {
    const { port1, port2 } = new MessageChannel();
    const { signal } = new AbortController();
    const api = {
      async read(id: string) {
        if (id === 'guard') throw new MaintenanceDraftChanged();
        if (id === 'invalid')
          throw new CatalogSyncError('network', 'private value');
        return id;
      },
      async nested(port: MessagePort) {
        try {
          return await channel<{ get(): Promise<string> }>(port, signal)('get');
        } finally {
          port.close();
        }
      },
    };
    const aux = new MessageChannel();
    try {
      serve(port2, api, signal);
      serve(
        aux.port1,
        {
          async get() {
            return 'nested';
          },
        },
        signal,
      );
      const call = channel<typeof api>(port1, signal);
      expect(
        await Promise.all([call('nested', aux.port2), call('read', 'other')]),
      ).toEqual(['nested', 'other']);
      await expect(call('read', 'guard')).rejects.toBeInstanceOf(
        MaintenanceDraftChanged,
      );
      await expect(call('read', 'invalid')).rejects.toMatchObject({
        category: 'network',
        message: 'Catalog request failed.',
      });
    } finally {
      aux.port1.close();
      port1.close();
      port2.close();
    }
  });
  it('rejects an in-flight call and prevents reuse after the owner aborts', async () => {
    const { port1, port2 } = new MessageChannel();
    const owner = new AbortController();
    const reason = new DOMException('Cancelled', 'AbortError');
    let calls = 0;
    const api = {
      async open() {
        calls++;
        owner.abort(reason);
        return 'stale';
      },
    };
    try {
      serve(port2, api, owner.signal);
      const call = channel<typeof api>(port1, owner.signal);
      await expect(call('open')).rejects.toBe(reason);
      await expect(call('open')).rejects.toBe(reason);
      expect(calls).toBe(1);
    } finally {
      port1.close();
      port2.close();
    }
  });
});
