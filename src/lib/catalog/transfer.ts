import type { Draft, Item, NoteGroup } from '../domain/notes';
import type { RecoveryRecord } from '../sync/backup';
import {
  exactKey,
  splitItem,
  type Binding,
  type CatalogDatabase,
  type Checkpoint,
  type Header,
  type Manifest,
  type Profile,
  type Recovery,
  type Source,
  type Tombstone,
} from './database';
import {
  check,
  fields,
  integer,
  sameProfile,
  TransferValidation,
  validateProfile,
  type Counts,
  type Metadata,
  type Row,
  type TransferSummary,
} from './transfer-validation';
import { readTransfer, writeTransfer } from './transfer-stream';
import { validateCatalogMetadata } from './metadata';
import { verifyJournal, verifyLocalJournal } from './transfer-journal';
import { retire, retirement } from './transfer-retired';
import {
  finishStage,
  requireStage,
  withStage,
  type Attempt,
} from './transfer-cleanup';

export {
  retirementStatus,
  retiredLibraries,
  type RetiredLibrary,
} from './transfer-retired';
export { reclaimInterruptedTransfers } from './transfer-cleanup';
export type { TransferSummary } from './transfer-validation';

export interface RestoreOptions {
  checksum?: string;
  validate?: (summary: Readonly<TransferSummary>) => void | Promise<void>;
}

type Sequence<T> = AsyncIterable<T> | Iterable<T>;
export interface LibraryInput {
  items: Sequence<Item>;
  drafts: Sequence<Draft>;
  purgedIds: Sequence<string>;
  groups?: NoteGroup[];
  undoDeleteIds: string[];
  recovery?: RecoveryRecord[];
}

// A shared copy carries the known purge times. Portable V8 files only
// supply IDs, so the two inputs are deliberately mutually exclusive.
type TimedLibraryInput = Omit<LibraryInput, 'purgedIds'> & {
  purges: Sequence<Pick<Tombstone, 'id' | 'purgedAt'>>;
};

function binding(expected: Binding | null) {
  if (expected === null) return null;
  check(
    exactKey(expected.epoch) === expected.epoch && integer(expected.revision),
  );
  return { epoch: expected.epoch, revision: expected.revision };
}
async function guard(
  db: CatalogDatabase,
  profile: Profile,
  expected: Binding | null,
) {
  validateProfile(profile);
  const current = await db.manifest.get('active');
  if (!current) {
    check(expected === null, 'Missing active catalog.');
    check(
      !(await db.holds.count()) && !(await db.receipts.count()),
      'Unbound catalog work.',
    );
    return;
  }
  check(
    expected &&
      current.epoch === expected.epoch &&
      current.revision === expected.revision &&
      sameProfile(current.profile, profile),
    'Catalog changed.',
  );
  await transferable(db, current);
  return current;
}

async function transferable(db: CatalogDatabase, current: Manifest) {
  check(
    current.pending === 0 &&
      !(await db.holds.where('epoch').equals(current.epoch).count()),
    'Outstanding catalog work.',
  );
  if (current.profile.kind === 'offline') await verifyJournal(db, current);
  else await verifyLocalJournal(db, current);
}

function countMatches(expected: Counts, actual: Counts) {
  for (const key of Object.keys(actual) as (keyof Counts)[])
    check(expected[key] === actual[key], 'Incomplete catalog.');
}

async function stage(
  db: CatalogDatabase,
  profile: Profile,
  expected: Binding | null,
  metadata: Metadata,
  rows: AsyncIterable<Row>,
  trailer?: () => { counts: Counts; checksum: string },
  options?: RestoreOptions,
  activate?: (next: Manifest) => Promise<void>,
  permit?: (commit: () => Promise<Manifest>) => Promise<void>,
  reservation?: string,
) {
  const validation = new TransferValidation(metadata);
  // A standalone replacement must leave a usable, independently readable
  // safety copy. Validate the prior data in pages before any staging writes.
  const prior =
    profile.kind === 'local' && expected
      ? await verifyBeforeReplacement(db, profile, expected)
      : undefined;
  return withStage(
    db,
    profile,
    () => guard(db, profile, expected),
    write,
    reservation,
  );

  async function write(attempt: Attempt) {
    const { epoch } = attempt;
    // Recovery has its own 32 MiB validation ceiling. Only insert it in
    // the publication transaction so cleanup never deletes recovery data.
    const recovery: Recovery[] = [];
    let headers: Header[] = [],
      sources: Source[] = [],
      drafts: Checkpoint[] = [],
      tombstones: Tombstone[] = [];
    let size = 0,
      records = 0;
    async function flush() {
      await db.transaction(
        'rw',
        [db.manifest, db.headers, db.sources, db.drafts, db.tombstones],
        async () => {
          await requireStage(db, attempt);
          if (headers.length) {
            await db.headers.bulkAdd(headers);
            await db.sources.bulkAdd(sources);
          }
          if (drafts.length) await db.drafts.bulkAdd(drafts);
          if (tombstones.length) await db.tombstones.bulkAdd(tombstones);
        },
      );
      headers = [];
      sources = [];
      drafts = [];
      tombstones = [];
      size = 0;
      records = 0;
    }
    for await (const row of rows) {
      size += validation.accept(row);
      switch (row[0]) {
        case 'item': {
          const [header, source] = splitItem(epoch, row[1], 0);
          headers.push(header);
          sources.push(source);
          break;
        }
        case 'draft':
          drafts.push({ ...row[1], epoch });
          break;
        case 'purge':
          tombstones.push({
            epoch,
            id: row[1],
            key: exactKey(row[1]),
            purgedAt: row[2],
          });
          break;
        case 'recovery':
          recovery.push({
            epoch,
            id: row[1].id,
            record: row[1],
            index: validation.counts.recovery - 1,
          });
          continue;
      }
      if (++records >= 512 || size >= 2 * 1024 * 1024) await flush();
    }
    if (records) await flush();
    const { orders, summary } = validation.validateTransfer(epoch);
    const footer = trailer?.();
    if (footer) {
      const { counts, checksum } = footer;
      countMatches(counts, validation.counts);
      check(
        options?.checksum === undefined || checksum === options.checksum,
        'The backup changed after preview.',
      );
    }
    for (let i = 0; i < orders.length; i += 512)
      await db.transaction('rw', db.manifest, db.orders, async () => {
        await requireStage(db, attempt);
        await db.orders.bulkAdd(orders.slice(i, i + 512));
      });
    if (footer && options?.validate)
      await options.validate(
        Object.freeze({ ...summary, checksum: footer.checksum }),
      );
    const manifest: Manifest = {
      key: 'active',
      profile,
      epoch,
      revision: 0,
      pending: 0,
      sequence: 0,
      ...metadata,
      ...validation.counts,
    };
    // Only the publication transaction changes what a foreground reader sees.
    // No catalog writer can address an unpublished random generation.
    const commit = async () => {
      await db.transaction('rw', db.tables, async () => {
        await finishStage(db, attempt);
        const current = await guard(db, profile, expected);
        // Direct imports can bypass preview. Check the staged rows before
        // activation, while keeping oversized libraries readable for export.
        await validateCatalogMetadata(db, manifest);
        if (prior !== undefined) {
          check(
            current && JSON.stringify(current) === prior.manifest,
            'Catalog changed.',
          );
          await retire(db, current, prior.checksum);
        }
        for (let i = 0; i < recovery.length; i += 512)
          await db.recovery.bulkAdd(recovery.slice(i, i + 512));
        for (const [table, count] of [
          [db.headers, manifest.items],
          [db.sources, manifest.items],
          [db.orders, orders.length],
          [db.drafts, manifest.drafts],
          [db.tombstones, manifest.purges],
          [db.recovery, manifest.recovery],
          [db.holds, 0],
          [db.receipts, 0],
        ] as const)
          check(
            (await table.where('epoch').equals(epoch).count()) === count,
            'Incomplete staging.',
          );
        // A sync adoption and its verified account baseline must take effect
        // together, even when the browser exits during activation.
        await activate?.(manifest);
        await db.manifest.put(manifest);
      });
      return manifest;
    };
    if (!permit) return commit();
    let committed = false;
    await permit(async () => {
      const result = await commit();
      committed = true;
      return result;
    });
    check(committed, 'Catalog publication was interrupted.');
    return manifest;
  }
}

export async function stageLibrary(
  db: CatalogDatabase,
  profile: Profile,
  data: LibraryInput | TimedLibraryInput,
  expected: Binding | null,
  activate?: (next: Manifest) => Promise<void>,
  permit?: (commit: () => Promise<Manifest>) => Promise<void>,
  reservation?: string,
): Promise<Manifest> {
  check(
    fields(data, [
      'items',
      'drafts',
      'purges' in data ? 'purges' : 'purgedIds',
      'undoDeleteIds',
      ...['groups', 'recovery'].filter((key) => Object.hasOwn(data, key)),
    ]),
  );
  const { items, drafts } = data;
  const facts:
    Pick<TimedLibraryInput, 'purges'> | Pick<LibraryInput, 'purgedIds'> =
    'purges' in data ? { purges: data.purges } : { purgedIds: data.purgedIds };
  const metadata = structuredClone({
    ...(data.groups !== undefined && { groups: data.groups }),
    undoDeleteIds: data.undoDeleteIds,
  });
  const recovery = structuredClone(
    data.recovery === undefined ? [] : data.recovery,
  );
  check(Array.isArray(recovery));
  async function* input(): AsyncGenerator<Row> {
    for await (const item of items) yield ['item', structuredClone(item)];
    for await (const draft of drafts) yield ['draft', structuredClone(draft)];
    if ('purges' in facts) {
      for await (const fact of facts.purges) {
        check(fields(fact, ['id', 'purgedAt']));
        yield ['purge', fact.id, fact.purgedAt];
      }
    } else {
      // Zero represents an unknown purge time for ID-only input.
      for await (const id of facts.purgedIds) yield ['purge', id, 0];
    }
    for (const record of recovery) yield ['recovery', record];
  }
  return stage(
    db,
    structuredClone(profile),
    binding(expected),
    metadata,
    input(),
    undefined,
    undefined,
    activate,
    permit,
    reservation,
  );
}

export function activeReader(
  db: CatalogDatabase,
  profile: Profile,
  expected: Binding,
) {
  const captured = structuredClone(profile),
    before = binding(expected);
  check(before !== null);
  return () =>
    db.transaction('r', db.tables, async () => {
      const current = await guard(db, captured, before);
      check(current);
      return current;
    });
}

async function verifyBeforeReplacement(
  db: CatalogDatabase,
  profile: Profile,
  expected: Binding,
) {
  const read = activeReader(db, profile, expected);
  let manifest = '';
  const stream = writeTransfer(db, async () => {
    const current = await read();
    manifest = JSON.stringify(current);
    return current;
  });
  for (;;) {
    const chunk = await stream.next();
    if (chunk.done) return { checksum: chunk.value, manifest };
  }
}

export function exportLibrary(
  db: CatalogDatabase,
  profile: Profile,
  expected: Binding,
): AsyncGenerator<Uint8Array> {
  return writeTransfer(db, activeReader(db, profile, expected));
}

// Restore from this stream like any other backup. A fresh generation prevents
// old sessions, retries, and cached views from acquiring write access again.
export function exportRetiredLibrary(
  db: CatalogDatabase,
  profile: Profile,
  expected: Binding,
): AsyncGenerator<Uint8Array> {
  const captured = structuredClone(profile),
    before = binding(expected);
  check(before !== null);
  return stream(before);
  async function* stream(selected: Binding) {
    const { checksum } = await retirement(db, captured, selected);
    yield* writeTransfer(
      db,
      () =>
        db.transaction('r', db.tables, async () => {
          const row = await retirement(db, captured, selected);
          const active = await db.manifest.get('active');
          check(
            active &&
              active.epoch !== selected.epoch &&
              sameProfile(active.profile, captured) &&
              row.checksum === checksum,
            'Changed retired catalog.',
          );
          await transferable(db, row.manifest);
          return row.manifest;
        }),
      checksum,
    );
  }
}

// Preview is read-only. Validate the same fields, graph, and terminal
// checksum as restore, then bind the user's confirmation to that checksum.
export async function previewLibrary(
  chunks: Sequence<Uint8Array>,
  profile: Profile,
): Promise<TransferSummary> {
  const reader = await readTransfer(chunks, structuredClone(profile));
  try {
    const validation = new TransferValidation(reader.metadata);
    for await (const row of reader.rows) validation.accept(row);
    const { counts, checksum } = reader.trailer();
    countMatches(counts, validation.counts);
    const { summary } = validation.validateTransfer('');
    return { ...summary, checksum };
  } finally {
    await reader.close();
  }
}

export async function restoreLibrary(
  db: CatalogDatabase,
  profile: Profile,
  chunks: Sequence<Uint8Array>,
  expected: Binding | null,
  options?: RestoreOptions,
  activate?: (next: Manifest) => Promise<void>,
): Promise<Manifest> {
  const captured = structuredClone(profile),
    before = binding(expected),
    review = { ...options };
  const reader = await readTransfer(chunks, captured);
  try {
    return await stage(
      db,
      captured,
      before,
      reader.metadata,
      reader.rows,
      reader.trailer,
      review,
      activate,
    );
  } finally {
    await reader.close();
  }
}
