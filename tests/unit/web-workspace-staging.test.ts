import { afterEach, expect, it, vi } from 'vitest';
import { openWebWorkspace } from '../../src/lib/platform/web-workspace';
import type { Repository } from '../../src/lib/platform/workspace';
import type { PersistentSession } from '../../src/lib/sync/session';
import { item } from '../fixtures/items';
import { MemoryRepository } from '../fixtures/memory';

vi.mock('../../src/lib/platform/web-editor', () => ({
  openWebEditor: (_: AbortSignal, open: () => unknown) => open(),
}));
vi.mock('../../src/lib/sync/database-core', () => ({
  ScratchtreeDatabase: class {
    async open() {}
    close() {}
  },
}));
vi.mock('../../src/lib/sync/sync-profile', () => ({
  syncProfile: { policy: { id: 'synthetic' } },
}));
vi.mock('../../src/lib/sync/session', () => ({
  PersistentSession: {
    async open({ present }: Parameters<typeof PersistentSession.open>[0]) {
      const authority = Object.assign(new MemoryRepository(), {
        viewEpoch: 'local',
      });
      authority.snapshot.items = Array.from({ length: 150 }, (_, position) =>
        item({ id: crypto.randomUUID(), position }),
      );
      const repository: Repository =
        present?.(authority, () => authority) ?? authority;
      return { repository, close: () => repository.workspaceIndex?.dispose() };
    },
  },
}));

afterEach(() => vi.unstubAllEnvs());

it.each(['public-web-staging', 'public-web-sync'])(
  'only staging limits the note bodies in the opening Session page (%s)',
  async (mode) => {
    vi.stubEnv('MODE', mode);
    const workspace = await openWebWorkspace(new AbortController().signal);
    try {
      const page = await workspace!.repository.loadWorkspace();
      if (mode === 'public-web-staging') {
        expect(page.window?.order).toHaveLength(150);
        expect(page.items.map(({ id }) => id)).toEqual(
          page.window!.order.slice(0, 40),
        );
      } else {
        expect(page.window).toBeUndefined();
        expect(page.items).toHaveLength(150);
      }
    } finally {
      workspace?.close();
    }
  },
);
