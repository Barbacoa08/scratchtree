import { MAX_ENVELOPE, MAX_V8_DRAFTS, MAX_V8_ITEMS } from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import {
  encodeCloudBackup,
  LibraryCapacityError,
  type BackupV8,
} from '../sync/backup';
import type { Binding, CatalogDatabase } from './database';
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
export async function exportV8(db: CatalogDatabase, expected: Binding) {
  const current = activeReader(db, { kind: 'local' }, expected);
  const manifest = await current();
  check(
    manifest.items <= MAX_V8_ITEMS &&
      manifest.drafts <= MAX_V8_DRAFTS &&
      manifest.bytes + manifest.draftBytes <= MAX_ENVELOPE,
    tooLarge,
  );
  const { metadata, rows } = validatedRecords(db, manifest);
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
          row[2] === 0,
          'V8 cannot preserve purge times. Use Export backup for the full catalog.',
        );
        library.purgedIds.push(row[1]);
        break;
      default:
        unsupportedRow(row);
    }
  }
  async function recheck() {
    check(
      JSON.stringify(await current()) === JSON.stringify(manifest),
      'Catalog changed.',
    );
  }
  await recheck();
  try {
    return { text: encodeCloudBackup({ library, device }), recheck };
  } catch (error) {
    if (error instanceof LibraryCapacityError) throw Error(tooLarge);
    throw error;
  }
}
