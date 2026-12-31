import {
  activeCatalog,
  assemble,
  equal,
} from '../../src/lib/catalog/cloud-journal';
import { ordered } from '../../src/lib/catalog/cloud-local';
import type { Head } from '../../src/lib/catalog/cloud-protocol';
import { syncCatalog } from '../../src/lib/catalog/cloud-sync';
import { readV8Profile } from '../../src/lib/catalog/export-v8';
import { CatalogSession } from '../../src/lib/catalog/session';
import { check } from '../../src/lib/catalog/transfer-validation';
import type { prepare } from './catalog-cutover';

type Fixture = Awaited<ReturnType<typeof prepare>>;

export async function exercise(
  f: Fixture,
  seed: Head,
  resumeLead: () => Promise<void>,
) {
  const { right: sender, left: receiver } = f;
  const devices = [sender, receiver];
  for (const { db } of devices) db.close();
  await Promise.all(devices.map(({ db }) => db.open()));

  async function confirm(device: typeof sender) {
    const { db, options } = device;
    const result = await syncCatalog(db, options.account, f.ordinary(device), {
      signal: options.signal,
      adopt: async (commit) => {
        await commit();
      },
    });
    check(
      result.status === 'confirmed' && result.head,
      'Ordinary sync did not confirm.',
    );
    return result.head;
  }

  const reopened = await confirm(sender);
  check(equal(reopened, seed), 'Restart did not preserve the active seed.');

  const seedParts = f.parts();
  const { items, groups } = sender.original.library;
  const child = items.find(({ id }) => id === f.child);
  check(child, 'Missing synthetic child note.');
  const session = await CatalogSession.open(sender.db, { kind: 'local' });
  const markdown = '## 雪 🪴\r\n\r\n- **Saved after activation**\n- `é`  \r\n';
  const command = session.command({
    kind: 'edit',
    id: child.id,
    markdown,
    version: (await session.header(child.id)).version,
    draft: { key: child.id, revision: 2 },
  });
  await session.reserve(command);
  await session.commit(command);

  const expected = ordered({
    items: items.map((row) =>
      row.id === child.id ? { ...row, markdown, updatedAt: command.at } : row,
    ),
    ...(groups && { groups }),
    purges: f.purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
  });
  const head = await confirm(sender);
  check(
    head.revision === seed.revision + 1 && head.library === seed.library,
    'The edit did not advance the activated library.',
  );

  // The larger rehearsal can retain unchanged blocks. A cold read below
  // verifies that all required blocks are still available.
  const currentParts = new Set(f.parts());
  check(
    seedParts.length === new Set(seed.chunks).size &&
      seedParts.some((key) => !currentParts.has(key)) &&
      currentParts.size === new Set(head.chunks).size,
    'The obsolete seed part was not retired.',
  );
  await resumeLead();
  check(
    equal(await confirm(receiver), head),
    'The peer did not confirm the edit.',
  );

  for (const { db, original, rollback } of devices) {
    const { backup, purges } = await readV8Profile(db, await activeCatalog(db));
    check(
      equal(
        ordered({
          items: backup.library.items,
          groups: backup.library.groups,
          purges,
        }),
        expected,
      ),
      'A local copy lost shared data or exact Markdown.',
    );
    check(
      equal(backup.device, original.device),
      'Sync changed device-private data.',
    );
    const copy = await rollback();
    check(
      equal(
        ordered({
          items: copy.library.items,
          groups: copy.library.groups,
          purges: copy.purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
        }),
        expected,
      ) &&
        equal(copy.device, original.device) &&
        equal(copy.library.purgedIds, backup.library.purgedIds),
      'The separate V8 copy lost the latest edit or private data.',
    );
  }

  // Use a fresh port and fetch all current parts without any saved block cache.
  const fresh = f.ordinary(receiver);
  check(
    equal(await fresh.head(), head),
    'The current head depends on a retired seed part.',
  );
  const { data } = await assemble(head, (index) => fresh.get(head, index));
  check(equal(data, expected), 'The remote copy differs from the saved edit.');
  return head;
}
