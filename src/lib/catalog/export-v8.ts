import { MAX_ENVELOPE, MAX_V8_DRAFTS, MAX_V8_ITEMS } from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import {
  encodeCloudBackup,
  LibraryCapacityError,
  type BackupV8,
} from '../sync/backup';
import type { Binding, CatalogDatabase } from './database';
import { hasInterruptedArchive } from './interrupted-archive';
import { activeReader } from './transfer';
import { validatedRecords } from './transfer-stream';
import { check } from './transfer-validation';

const tooLarge =
  'V8 backups support up to 20,000 notes, 40,002 drafts, and 10 MiB in total. Use Export backup for the full catalog.';

function unsupportedRow(_row: never): never {
  throw Error(
    'V8 cannot represent this record. Use Export backup for the full catalog.',
  );
}

// Only a standalone local generation can return to the ordinary V8 editor.
// A view window may omit both saved sources and drafts, so use the full export reader.
async function readV8(
  db: CatalogDatabase,
  expected: Binding,
  destination: 'file' | 'profile',
) {
  const current = activeReader(db, { kind: 'local' }, expected);
  const manifest = await current();
  async function checkArchive() {
    if (destination === 'profile')
      check(
        !(await hasInterruptedArchive(db, manifest.profile)),
        'This device has a separate interrupted work archive. Keep this profile and export the archive before planning a transfer.',
      );
  }
  await checkArchive();
  check(
    manifest.items <= MAX_V8_ITEMS &&
      manifest.drafts <= MAX_V8_DRAFTS &&
      manifest.bytes + manifest.draftBytes <= MAX_ENVELOPE,
    tooLarge,
  );
  const { metadata, rows } = validatedRecords(db, manifest);
  const purges: { id: string; purgedAt: number }[] = [];
  const library: BackupV8['library'] = {
    items: [],
    purgedIds: [],
    ...(metadata.groups !== undefined && { groups: metadata.groups }),
  };
  const device: BackupV8['device'] = {
    drafts: [],
    undoDeleteIds: metadata.undoDeleteIds,
    recovery: [],
  };

  // Bound accumulation even if counters are wrong or JSON escaping expands
  // the source. The V8 codec checks the exact size including the envelope.
  let bytes = utf8Bytes(JSON.stringify(metadata));
  check(bytes <= MAX_ENVELOPE, tooLarge);
  for await (const row of rows) {
    bytes += utf8Bytes(JSON.stringify(row[1]));
    check(bytes <= MAX_ENVELOPE, tooLarge);
    switch (row[0]) {
      case 'item':
        library.items.push(row[1]);
        break;
      case 'draft':
        device.drafts.push(row[1]);
        break;
      case 'recovery':
        device.recovery.push(row[1]);
        break;
      case 'purge':
        // Only V8's ID-only purge facts use zero for the unknown time.
        check(
          destination === 'profile' || row[2] === 0,
          'V8 cannot preserve purge times. Use Export backup for the full catalog.',
        );
        if (destination === 'profile')
          purges.push({ id: row[1], purgedAt: row[2] });
        library.purgedIds.push(row[1]);
        break;
      default:
        unsupportedRow(row);
    }
  }
  async function recheck() {
    await checkArchive();
    check(
      JSON.stringify(await current()) === JSON.stringify(manifest),
      'Catalog changed.',
    );
  }
  await recheck();
  try {
    const exportedAt = new Date().toISOString();
    const text = encodeCloudBackup({ library, device }, exportedAt);
    const backup: BackupV8 = {
      format: 'scratchtree',
      version: 8,
      exportedAt,
      library,
      device,
    };
    return { text, recheck, backup, purges };
  } catch (error) {
    if (error instanceof LibraryCapacityError) throw Error(tooLarge);
    throw error;
  }
}

export async function exportV8(db: CatalogDatabase, expected: Binding) {
  const { text, recheck } = await readV8(db, expected, 'file');
  return { text, recheck };
}

// A detached V8 store can carry exact purge times alongside its envelope.
// The portable file cannot, so never offer its ID-only serialization here.
// A writer must call recheck inside its Catalog transaction before using
// the scan. The paged read alone does not pin the generation.
export async function readV8Profile(db: CatalogDatabase, expected: Binding) {
  const { backup, purges, recheck } = await readV8(db, expected, 'profile');
  return { backup, purges, recheck };
}
