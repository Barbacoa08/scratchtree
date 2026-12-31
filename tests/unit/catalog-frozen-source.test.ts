import { describe, expect, it } from 'vitest';
import {
  captureFrozenSource,
  recoverFrozenBackup,
  verifyFrozenSource,
} from '../../src/lib/catalog/frozen-source';
import { workspaceGroups } from '../../src/lib/domain/groups';
import { validateCloudBackup, type BackupV8 } from '../../src/lib/sync/backup';
import { cloudConfiguration } from '../../src/lib/sync/configuration';
import { groupRowId } from '../../src/lib/sync/group-metadata';
import {
  libraryIdForUser,
  digest,
  canonicalJson,
} from '../../src/lib/sync/intents';
import type { OrderRow, PurgeRow, SharedItem } from '../../src/lib/sync/types';
import { item } from '../fixtures/items';

const account = 'synthetic-account';
const epoch = 'source-epoch';
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const root = item({
  id: uuid(1),
  markdown: 'Parent\r\n**source**',
  kind: 'tree',
  done: true,
  createdAt: 3,
  updatedAt: 8,
});
const child = item({ id: uuid(2), parentId: root.id, markdown: 'Child 🌱' });
const trash = item({
  id: uuid(3),
  markdown: 'Trash',
  deletedAt: 42,
  restoreParentId: root.id,
  restoreIndex: 1,
});
const group = { id: uuid(4), name: 'Reading', itemIds: [child.id, trash.id] };
const purges: PurgeRow[] = [
  { id: uuid(8), epoch, purgedAt: 79 },
  { id: uuid(9), epoch, purgedAt: 31 },
];
const explicitGroups = [...workspaceGroups({}), group];
const groupRow = {
  epoch,
  id: groupRowId(epoch),
  [`n_${group.id}`]: group.name,
  [`r_${group.id}`]: 5,
  [`m_${group.id}_${child.id}`]: 12,
  [`m_${group.id}_${trash.id}`]: 15,
};

async function fixture() {
  const namespace = await libraryIdForUser(account);
  const backup: BackupV8 = {
    format: 'scratchtree',
    version: 8,
    exportedAt: '2026-12-30T00:00:00.000Z',
    library: {
      items: [trash, child, root],
      purgedIds: [purges[1].id, purges[0].id],
      groups: explicitGroups,
    },
    device: {
      drafts: [
        {
          key: 'compose',
          markdown: 'Private draft',
          revision: 1,
          updatedAt: 2,
        },
      ],
      undoDeleteIds: [trash.id],
      recovery: [
        {
          id: uuid(10),
          kind: 'source',
          itemId: root.id,
          reason: 'unknown',
          originEpoch: epoch,
          recordedAt: 3,
          markdown: 'Private recovery',
        },
      ],
    },
  };
  const rows = {
    notes: [root, child, trash].map(
      ({
        position: _position,
        parentId,
        deletedAt,
        restoreParentId,
        restoreIndex,
        ...note
      }): SharedItem => ({
        ...note,
        epoch,
        placement: { parentId, deletedAt, restoreParentId, restoreIndex },
      }),
    ),
    orders: [
      { epoch, id: 'root-live', parentId: null, scope: 'live', ids: [root.id] },
      {
        epoch,
        id: 'root-trash',
        parentId: null,
        scope: 'trash',
        ids: [trash.id],
      },
    ] as OrderRow[],
    purges: structuredClone(purges),
    groups: { ...groupRow } as typeof groupRow | null,
  };
  const owned = (row: object) => ({ realmId: account, owner: account, ...row });
  let reads = 0;
  const options = {
    account,
    signal: new AbortController().signal,
    remote: {
      databaseUrl: 'https://synthetic-test.dexie.cloud',
      token: 'synthetic-token',
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(init?.headers).toEqual({
          Authorization: 'Bearer synthetic-token',
        });
        expect(init?.cache).toBe('no-store');
        const [, scope, table, id] = url.pathname.split('/');
        expect(scope).toBe('my');
        if (table === 'libraries') {
          if (id === namespace) return Response.json(owned({ id, epoch }));
          expect(decodeURIComponent(id)).toBe(groupRowId(epoch));
          return rows.groups
            ? Response.json(owned(rows.groups))
            : new Response(null, { status: 404 });
        }
        expect(url.searchParams.get('epoch')).toBe(epoch);
        if (table === 'notes') reads++;
        if (table === 'notes' || table === 'orders' || table === 'purges') {
          // Row response order is unspecified. Reverse successive payloads.
          return Response.json(
            (reads % 2 === 0 ? rows[table].toReversed() : rows[table]).map(
              owned,
            ),
          );
        }
        throw Error('Unexpected request.');
      },
    },
  };
  return { backup, namespace, rows, options, reads: () => reads };
}

describe('frozen V8 source archive', () => {
  it('preserves exact application rows and rechecks a reproducible archive', async () => {
    const { backup, namespace, rows, options, reads } = await fixture();
    const text = JSON.stringify(backup);
    const archive = await captureFrozenSource(options, text);
    expect(reads()).toBe(2);
    expect(JSON.parse(archive)).toEqual({
      format: 'scratchtree-frozen-v8-source',
      version: 1,
      issuer: options.remote.databaseUrl,
      namespace,
      rows: {
        epoch,
        notes: rows.notes,
        orders: rows.orders,
        purges: rows.purges,
        groupRow,
      },
    });
    const verified = await verifyFrozenSource(options, text, archive);
    expect(reads()).toBe(4);
    expect(await captureFrozenSource(options, text)).toBe(archive);
    expect(verified).toEqual({
      data: {
        items: [root, child, trash],
        groups: explicitGroups,
        purges: purges.map(({ id, purgedAt }) => ({ id, purgedAt })),
      },
      epoch,
      shared: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(archive).not.toContain('Private');
    expect(archive).not.toContain(options.remote.token);
    const differentIssuer = {
      ...options,
      remote: {
        ...options.remote,
        databaseUrl: 'https://second-test.dexie.cloud',
      },
    };
    await expect(
      verifyFrozenSource(differentIssuer, text, archive),
    ).rejects.toThrow(/archive/i);
    const secondArchive = await captureFrozenSource(differentIssuer, text);
    expect(
      (await verifyFrozenSource(differentIssuer, text, secondArchive)).shared,
    ).not.toBe(verified.shared);
  });

  it('reconstructs a valid shared-only backup offline from the independently recorded fingerprint', async () => {
    const { backup, options, reads } = await fixture();
    const text = JSON.stringify(backup);
    const archive = await captureFrozenSource(options, text);
    const { shared } = await verifyFrozenSource(options, text, archive);
    const restored = validateCloudBackup(
      await recoverFrozenBackup(archive, shared),
    );
    expect(restored).toMatchObject({
      library: {
        items: [root, child, trash],
        purgedIds: purges.map((p) => p.id),
        groups: explicitGroups,
      },
      device: { drafts: [], recovery: [], undoDeleteIds: [] },
    });
    expect(reads()).toBe(4);
    await expect(
      recoverFrozenBackup(archive, '0'.repeat(64)),
    ).rejects.toThrow();
    await expect(
      recoverFrozenBackup(archive.replace('Parent', 'Changed'), shared),
    ).rejects.toThrow();
    const changed = JSON.parse(archive);
    changed.rows.notes[0].epoch = 'different';
    await expect(
      recoverFrozenBackup(canonicalJson(changed), await digest(changed)),
    ).rejects.toThrow();
  });

  it('matches implicit Favorites to an explicit empty default and retains the cloud representation', async () => {
    const { backup, rows, options } = await fixture();
    rows.groups = null;
    backup.library.groups = workspaceGroups({});
    const text = JSON.stringify(backup);
    const archive = await captureFrozenSource(options, text);
    expect(JSON.parse(archive).rows).not.toHaveProperty('groupRow');
    expect(
      (await verifyFrozenSource(options, text, archive)).data,
    ).not.toHaveProperty('groups');
  });

  it('rejects invalid personal exports, differences in submitted fields, and projection notices', async () => {
    const { backup, rows, options, reads } = await fixture();
    await expect(captureFrozenSource(options, '{}')).rejects.toThrow(/backup/i);
    expect(reads()).toBe(0);
    for (const library of [
      { ...backup.library, items: [trash, { ...child, done: true }, root] },
      {
        ...backup.library,
        items: [
          trash,
          child,
          { ...root, markdown: root.markdown.replace('\r\n', '\n') },
        ],
      },
      {
        ...backup.library,
        groups: [
          explicitGroups[0],
          { ...group, itemIds: [...group.itemIds].reverse() },
        ],
      },
      { ...backup.library, purgedIds: [purges[0].id] },
    ]) {
      await expect(
        captureFrozenSource(options, JSON.stringify({ ...backup, library })),
      ).rejects.toThrow(/differ/i);
    }
    rows.notes[1].placement.parentId = uuid(99);
    await expect(
      captureFrozenSource(options, JSON.stringify(backup)),
    ).rejects.toThrow(/notices/i);
  });

  it('rejects source drift during capture or verification even if BackupV8 still matches', async () => {
    const { backup, rows, options, reads } = await fixture();
    const text = JSON.stringify(backup);
    const archive = await captureFrozenSource(options, text);
    await expect(
      verifyFrozenSource(
        options,
        text,
        archive.replace('source-epoch', 'tampered'),
      ),
    ).rejects.toThrow(/archive/i);
    rows.purges[0].purgedAt++;
    await expect(verifyFrozenSource(options, text, archive)).rejects.toThrow(
      /archive/i,
    );
    const before = reads();
    const original = options.remote.fetch;
    options.remote.fetch = async (input, init) => {
      if (
        new URL(String(input)).pathname === '/my/purges' &&
        reads() === before + 2
      )
        rows.purges[0].purgedAt++;
      return original(input, init);
    };
    await expect(captureFrozenSource(options, text)).rejects.toThrow(
      /changed/i,
    );
  });

  it('rejects foreign realm or owner metadata before stripping provider fields', async () => {
    for (const field of ['owner', 'realmId']) {
      const { backup, options, rows } = await fixture();
      Object.assign(rows.notes[0], { [field]: 'other' });
      await expect(
        captureFrozenSource(options, JSON.stringify(backup)),
      ).rejects.toThrow(/private account/);
    }
  });

  it('rejects production before submitting any request', async () => {
    const { backup, options, reads } = await fixture();
    options.remote.databaseUrl = cloudConfiguration.databaseUrl;
    await expect(
      captureFrozenSource(options, JSON.stringify(backup)),
    ).rejects.toThrow(/transfer issuer/i);
    expect(reads()).toBe(0);
  });
});
