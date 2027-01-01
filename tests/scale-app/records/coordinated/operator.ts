import { uuid } from '../../../../src/lib/domain/validation';
import { libraryIdForUser } from '../../../../src/lib/sync/intents';
import {
  catalogSlotId,
  privateCatalogRow,
} from '../../../../src/lib/catalog/cloud-head';
import {
  assemble,
  equal,
  freeze,
} from '../../../../src/lib/catalog/cloud-journal';
import { ordered } from '../../../../src/lib/catalog/cloud-local';
import {
  CHUNK_BYTES,
  chunkDigest,
  encodeShared,
  validCatalogAccount,
  validateShared,
} from '../../../../src/lib/catalog/cloud-protocol';
import { base64 } from '../../../../src/lib/catalog/cloud-rest';
import {
  decodeRows,
  encodeRows,
  type RecordRows,
} from '../../../../src/lib/catalog/record-layout';
import { recordHistory } from '../../../../src/lib/catalog/records/history';
import {
  compact,
  recordTipId,
  reconstruct,
} from '../../../../src/lib/catalog/records/receipt';
import { check, fields } from '../../../../src/lib/catalog/transfer-validation';

export interface JournalView {
  libraries: unknown[];
  slots: unknown[];
  parts: unknown[];
}

export interface BlockArchive extends JournalView {
  format: 'scratchtree-block-journal-v1';
  issuer: string;
  account: string;
}

interface PrivateRow {
  id: string;
  realmId: string;
  owner?: string;
}

export interface PrivateRecordTip extends PrivateRow {
  publication: string;
}

export interface PrivateRecordRow extends PrivateRecordTip {
  data: string;
}

export interface PrivateRecordSlot extends PrivateRow {
  format: 4;
  head: Awaited<ReturnType<typeof compact>>;
}

export interface CoordinatedProvider {
  readonly issuer: string;
  // Return the complete committed account scope from an independent authority.
  // A page, cached writer replica, or view with local writes mixed in is invalid.
  read(account: string): Promise<JournalView>;
  // Insert absent keys only. A request may leave a subset if it is interrupted.
  stage(account: string, rows: readonly PrivateRecordRow[]): Promise<void>;
  // Insert both absent keys in one transaction, or leave both unchanged.
  publish(
    account: string,
    slot: PrivateRecordSlot,
    tip: PrivateRecordTip,
  ): Promise<void>;
}

const blockKey =
  /^p1-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}-([a-f0-9]{64})$/;
const batchRows = 1000;
const batchBytes = 1024 * 1024;
const utf8 = new TextEncoder();

function index(
  rows: unknown[],
  account: string,
): Map<string, PrivateRow & Record<string, unknown>> {
  check(Array.isArray(rows), 'An authoritative journal table is missing.');
  const indexed = new Map<string, PrivateRow & Record<string, unknown>>();
  for (const raw of rows) {
    const row = raw as PrivateRow & Record<string, unknown>;
    check(
      typeof row?.id === 'string' && row.id && !indexed.has(row.id),
      'Journal row identity is missing or duplicated.',
    );
    privateCatalogRow(row, row.id, account);
    indexed.set(row.id, row);
  }
  return indexed;
}

function openView(view: JournalView, account: string) {
  return {
    libraries: index(view.libraries, account),
    slots: index(view.slots, account),
    parts: index(view.parts, account),
  };
}

type IndexedTable = ReturnType<typeof index>;

function decodeBlock(row: PrivateRow, account: string) {
  const value = privateCatalogRow(row, row.id, account);
  check(
    fields(value, ['id', 'data']) &&
      typeof value.data === 'string' &&
      value.data.length <= 4 * Math.ceil(CHUNK_BYTES / 3),
    'Invalid archived journal block.',
  );
  const decoded = atob(value.data);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  check(base64(bytes) === value.data, 'Invalid archived journal encoding.');
  return bytes;
}

async function openArchive(archive: BlockArchive) {
  const original = openView(archive, archive.account);
  const history = await recordHistory(
    archive.issuer,
    archive.account,
    archive.libraries,
    archive.slots,
  );
  const latest = history.blocks.at(-1);
  check(
    latest && history.records.length === 0,
    'Expected a block-only journal.',
  );
  // A retired body may be gone. Its receipt still proves exactly which
  // keys the next revision could inherit from this one.
  let previous = new Set<string>();
  for (const { head, sources } of history.blocks) {
    const keys = new Set<string>();
    for (const [i, source] of sources.entries()) {
      const key = 'p1-' + source + '-' + head.chunks[i];
      check(
        source === head.id || previous.has(key),
        'Unexpected block source.',
      );
      keys.add(key);
    }
    previous = keys;
  }
  const used = new Set<string>();
  const { data } = await assemble(latest.head, async (index) => {
    const id = 'p1-' + latest.sources[index] + '-' + latest.head.chunks[index];
    const row = original.parts.get(id);
    check(row, 'An active journal block is missing.');
    used.add(id);
    return decodeBlock(row, archive.account);
  });

  // Retired bodies need not be available, but every archived body is retained
  // exactly, including valid unreferenced parts from interrupted uploads.
  for (const [key, row] of original.parts) {
    const match = blockKey.exec(key);
    check(match, 'The archive contains unexpected journal parts.');
    if (!used.has(key))
      check(
        (await chunkDigest(decodeBlock(row, archive.account))) === match[1],
        'An archived journal block failed its digest check.',
      );
  }
  return { original, head: latest.head, history, data: ordered(data) };
}

export async function archiveBlockJournal(
  provider: CoordinatedProvider,
  account: string,
): Promise<BlockArchive> {
  const issuer = provider.issuer;
  check(validCatalogAccount(account) && new URL(issuer).origin === issuer);
  const { libraries, slots, parts } = structuredClone(
    await provider.read(account),
  );
  const archive: BlockArchive = {
    format: 'scratchtree-block-journal-v1',
    issuer,
    account,
    libraries,
    slots,
    parts,
  };
  await openArchive(archive);
  return archive;
}

function exactOldRows(current: IndexedTable, original: IndexedTable) {
  for (const [id, row] of original)
    check(equal(current.get(id), row), 'The archived journal changed.');
}

function* stageBatches(
  pending: PrivateRecordRow[],
): Generator<PrivateRecordRow[]> {
  let rows: PrivateRecordRow[] = [];
  let bytes = 2;
  for (const row of pending) {
    const size = utf8.encode(JSON.stringify(row)).length;
    check(
      size + 2 <= batchBytes,
      'A record exceeds the migration request limit.',
    );
    if (
      rows.length === batchRows ||
      (rows.length > 0 && bytes + size + 1 > batchBytes)
    ) {
      yield rows;
      rows = [];
      bytes = 2;
    }
    bytes += size + Number(rows.length > 0);
    rows.push(row);
  }
  if (rows.length) yield rows;
}

// Keep the account quiescent. An authoritative read can prove the exact
// snapshot only at its read point. The slot's insert guards the revision;
// it is not an account-wide lock against an old editor or maintenance job.
export async function migrateBlockJournal(
  provider: CoordinatedProvider,
  archived: BlockArchive,
  publication: string,
) {
  const archive = structuredClone(archived);
  const { account, issuer } = archive;
  check(
    archive.format === 'scratchtree-block-journal-v1' &&
      validCatalogAccount(account) &&
      provider.issuer === issuer &&
      new URL(issuer).origin === issuer &&
      uuid(publication) &&
      publication === publication.toLowerCase(),
    'Invalid reviewed journal or publication identity.',
  );
  const { original, head: old, history, data } = await openArchive(archive);
  check(
    publication !== old.library &&
      history.blocks.every(
        ({ head, sources }) =>
          head.id !== publication && !sources.includes(publication),
      ) &&
      !archive.parts.some((part) =>
        (part as PrivateRow).id.startsWith('p1-' + publication + '-'),
      ),
    'The migration publication identity was already used.',
  );
  const { proposal } = await freeze(account, old.library, old.revision, data);
  const head = {
    ...proposal,
    id: publication,
    revision: old.revision + 1,
    bytes: validateShared(data, old.library),
  };
  const slot: PrivateRecordSlot = {
    id: catalogSlotId(await libraryIdForUser(account), head.revision),
    realmId: account,
    format: 4,
    head: await compact(head),
  };
  const tip: PrivateRecordTip = {
    id: recordTipId(head.library),
    realmId: account,
    publication,
  };
  const records = encodeRows(head.library, data);
  const expected = new Map(
    [...records].map(([id, data]) => [
      id,
      { id, data, publication, realmId: account },
    ]),
  );
  check(equal(decodeRows(head.library, records), data));

  async function inspect() {
    check(provider.issuer === issuer, 'The provider issuer changed.');
    const current = openView(
      structuredClone(await provider.read(account)),
      account,
    );
    exactOldRows(current.libraries, original.libraries);
    exactOldRows(current.slots, original.slots);
    exactOldRows(current.parts, original.parts);

    const actualSlot = current.slots.get(slot.id);
    const actualTip = current.parts.get(tip.id);
    check(
      current.libraries.size === original.libraries.size &&
        current.slots.size === original.slots.size + Number(!!actualSlot) &&
        !!actualSlot === !!actualTip,
      'The journal has an unexpected or incomplete publication.',
    );
    if (actualSlot && actualTip) {
      const actual = privateCatalogRow(actualSlot, slot.id, account);
      const marker = privateCatalogRow(actualTip, tip.id, account);
      check(
        fields(actual, ['id', 'format', 'head']) &&
          actual.format === slot.format &&
          equal(actual.head, slot.head) &&
          fields(marker, ['id', 'publication']) &&
          marker.publication === publication,
        'A different journal publication occupies the target revision.',
      );
    }
    const staged: RecordRows = new Map();
    for (const [id, row] of current.parts) {
      if (id === tip.id || original.parts.has(id)) continue;
      const payload = privateCatalogRow(row, id, account);
      check(
        fields(payload, ['id', 'data', 'publication']) &&
          typeof payload.data === 'string' &&
          payload.data === records.get(id) &&
          payload.publication === publication,
        'A staged record differs from the reviewed publication.',
      );
      staged.set(id, payload.data);
    }
    return { staged, published: !!actualSlot };
  }

  async function verifyComplete(staged: RecordRows) {
    check(
      staged.size === expected.size,
      'Staged journal records are incomplete.',
    );
    const readback = decodeRows(head.library, staged);
    check(
      equal(readback, data) &&
        validateShared(readback, head.library) === head.bytes &&
        equal(await reconstruct(slot.head, encodeShared(readback)), head),
      'Record reconstruction differs from the reviewed journal.',
    );
  }

  const before = await inspect();
  if (before.published) {
    await verifyComplete(before.staged);
    return { status: 'already-published' as const, head };
  }
  const pending = [...expected.values()].filter(
    ({ id }) => !before.staged.has(id),
  );
  // Materialize the batches before writing so an oversized row stops the plan.
  const batches = [...stageBatches(pending)];
  for (const rows of batches)
    await provider.stage(account, structuredClone(rows));

  const ready = await inspect();
  await verifyComplete(ready.staged);
  check(!ready.published, 'Another writer published during staging.');
  await provider.publish(account, structuredClone(slot), structuredClone(tip));

  const after = await inspect();
  check(after.published, 'The publication was not read back.');
  await verifyComplete(after.staged);
  return { status: 'published' as const, head };
}

// Rehearse the exact archived bytes and reviewed publication ID offline.
// Only the private copy below is writable. Use a fresh cloud comparison
// again when the separately authorized transfer starts.
export async function preflightBlockJournal(
  archive: BlockArchive,
  publication: string,
) {
  const { libraries, slots, parts } = structuredClone(archive);
  let batches = 0,
    largestBatchBytes = 0,
    stagedRows = 0;
  const result = await migrateBlockJournal(
    {
      issuer: archive.issuer,
      async read() {
        return { libraries, slots, parts };
      },
      async stage(_account, rows) {
        batches++;
        largestBatchBytes = Math.max(
          largestBatchBytes,
          utf8.encode(JSON.stringify(rows)).length,
        );
        stagedRows += rows.length;
        parts.push(...rows);
      },
      async publish(_account, slot, tip) {
        slots.push(slot);
        parts.push(tip);
      },
    },
    archive,
    publication,
  );
  check(result.status === 'published');
  return { head: result.head, batches, largestBatchBytes, stagedRows };
}
