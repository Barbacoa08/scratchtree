import { describe, expect, it } from 'vitest';
import { MAX_ENVELOPE, MAX_SOURCE } from '../../src/lib/domain/notes';
import { validateSnapshotStructure } from '../../src/lib/domain/validation';
import {
  LibraryCapacityError,
  measureCloudBackup,
  serializeCloudBackup,
  validateCloudBackup,
  validateIndexedBackup,
  type BackupV8,
} from '../../src/lib/sync/backup';
import { item } from '../fixtures/items';

const id = (i: number) =>
  'aaaaaaaa-0000-4000-8000-' + i.toString(16).padStart(12, '0');
const backup = (): Omit<BackupV8, 'format' | 'version' | 'exportedAt'> => ({
  library: {
    items: [
      item({
        id: id(0),
        kind: 'tree',
        markdown: '🌱\u0000\n \ud800\r\n',
        position: -0,
      }),
      item({ id: id(1), kind: 'tree', deletedAt: 0, position: 0 }),
      item({ id: id(2), kind: 'tree', parentId: id(1), position: 0 }),
      item({ id: id(3), parentId: id(2), deletedAt: 3, position: 0 }),
    ].reverse(),
    groups: [{ id: 'favorites', name: 'Favorites', itemIds: [id(2)] }],
    purgedIds: [id(4)],
  },
  device: {
    drafts: [
      {
        key: 'compose:' + id(0),
        revision: 0,
        updatedAt: 0,
        markdown: '\\\n\u0000\udc00',
      },
    ],
    undoDeleteIds: [id(3), id(1)],
    recovery: [
      {
        id: id(5),
        reason: 'replaced',
        kind: 'library',
        originEpoch: '🍊',
        recordedAt: 1,
        snapshot: {
          items: [item({ id: id(4) })],
          drafts: [],
          undoDeleteIds: [],
        },
      },
    ],
  },
});

describe('full projected backup measurements', () => {
  it('counts exact serialized bytes across independent Trash, recovery, unpaired surrogates, and optional group metadata', () => {
    const b = backup();
    for (const absent of [false, true]) {
      if (absent) delete b.library.groups;
      const before = structuredClone(b);
      const { text } = serializeCloudBackup(b);
      expect(measureCloudBackup(b)).toBe(Buffer.byteLength(text));
      expect(b).toEqual(before);
    }
  });
  it('verifies the actual JSON when a projection has non-JSON values', () => {
    const b = backup();
    Object.assign(b.library.items[0], { ignored: undefined });
    expect(measureCloudBackup(b)).toBe(serializeCloudBackup(b).byteLength);
    Object.defineProperty(b.library.items[1], 'toJSON', { value: () => null });
    expect(() => measureCloudBackup(b)).toThrow('Invalid library fields');
    const next = backup();
    Object.defineProperty(next.device.recovery, 'toJSON', {
      value: () => [null],
    });
    expect(() => measureCloudBackup(next)).toThrow('Invalid library fields');
  });
  it('handles omitted root JSON and ignored array properties exactly like export', () => {
    const omitted = { ...backup(), toJSON: () => undefined };
    expect(() => serializeCloudBackup(omitted)).toThrow(
      'Backup must be valid JSON.',
    );
    expect(() => measureCloudBackup(omitted)).toThrow(
      'Backup must be valid JSON.',
    );
    const b = backup();
    Object.assign(b.device.recovery, { some: 0 });
    expect(measureCloudBackup(b)).toBe(serializeCloudBackup(b).byteLength);
  });
  it('rejects holes in Undo because they would become null references in JSON', () => {
    const b = backup();
    b.device.undoDeleteIds = new Array<string>(1);
    expect(() => serializeCloudBackup(b)).toThrow('Invalid library fields');
    expect(() => measureCloudBackup(b)).toThrow('Invalid library fields');
  });
  it('gives byte overflow precedence over malformed data, including escaped source', () => {
    const b = backup();
    b.library.items[0].markdown = '\u0000'.repeat(Math.ceil(MAX_ENVELOPE / 6));
    expect(() => measureCloudBackup(b)).toThrow(LibraryCapacityError);
  });
  it.each([
    'cycle',
    'wrong owner case',
    'duplicate rank',
    'deleted under live',
    'purged overlap',
    'case collision',
    'draft owner',
    'invalid recovery',
  ])('rejects %s even with no changed items', (kind) => {
    const b = backup(),
      before = measureCloudBackup(b);
    const after = structuredClone(b);
    const [nested, inside, trash, live] = after.library.items;
    if (kind === 'cycle') trash.parentId = inside.id;
    if (kind === 'wrong owner case') inside.parentId = trash.id.toUpperCase();
    if (kind === 'duplicate rank') nested.parentId = trash.id;
    if (kind === 'deleted under live') nested.parentId = live.id;
    if (kind === 'purged overlap')
      after.library.purgedIds.push(live.id.toUpperCase());
    if (kind === 'case collision')
      after.library.items.push(
        item({ id: live.id.toUpperCase(), position: 4 }),
      );
    if (kind === 'draft owner')
      after.device.drafts[0].key = 'compose:' + live.id.toUpperCase();
    if (kind === 'invalid recovery') {
      const r = after.device.recovery[0];
      if (r.kind === 'library') r.snapshot.undoDeleteIds = [id(4)];
    }
    expect(() => measureCloudBackup(after)).toThrow('Invalid library fields');
    expect(() => validateIndexedBackup(b, before, after, [])).toThrow(
      'Invalid library fields',
    );
    expect(
      validateCloudBackup(
        JSON.stringify({
          ...after,
          format: 'scratchtree',
          version: 8,
          exportedAt: new Date().toISOString(),
        }),
      ),
    ).toHaveProperty('code', 'invalid_backup');
  });
  it.each(['x', '雪', '\ud800', '🌱'])(
    'retains the per-source byte boundary for %j',
    (sample) => {
      const size = Buffer.byteLength(sample);
      const atLimit =
        sample.repeat(Math.floor(MAX_SOURCE / size)) +
        'x'.repeat(MAX_SOURCE % size);
      const b = backup();
      const value = {
        items: b.library.items,
        drafts: b.device.drafts,
        undoDeleteIds: b.device.undoDeleteIds,
      };
      for (const field of [value.items[0], value.drafts[0]]) {
        field.markdown = atLimit;
        expect(validateSnapshotStructure(value)).toBe(value);
        field.markdown += 'x';
        expect(validateSnapshotStructure(value)).toHaveProperty(
          'code',
          'invalid_backup',
        );
        field.markdown = '';
      }
    },
  );
});
