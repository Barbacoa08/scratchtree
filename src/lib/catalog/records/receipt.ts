import {
  CHUNK_BYTES,
  MAX_WIRE_BYTES,
  chunkDigest,
  validateHead,
  type Head,
} from '../cloud-protocol';
import { check, fields, integer } from '../transfer-validation';

type Receipt = Omit<Head, 'chunks' | 'ends'> & { digest: string };

// Fixed chunk boundaries make this manifest reproducible from the records.
// The ordered digest list is local to the journal, even for a cold reader.
async function commitment(chunks: string[]) {
  return chunkDigest(new TextEncoder().encode(JSON.stringify(chunks)));
}
export async function compact(head: Head): Promise<Receipt> {
  validateHead(head, head.account);
  const { chunks, ends, ...stamp } = head;
  check(ends === undefined);
  return { ...stamp, digest: await commitment(chunks) };
}
export function validateReceipt(
  value: unknown,
  account: string,
  revision: number,
): asserts value is Receipt {
  check(
    fields(value, [
      'account',
      'library',
      'base',
      'revision',
      'id',
      'size',
      'bytes',
      'digest',
    ]),
  );
  const { digest, ...stamp } = value as Receipt;
  check(
    stamp.revision === revision &&
      integer(stamp.size) &&
      stamp.size > 0 &&
      stamp.size <= MAX_WIRE_BYTES,
  );
  // Validate account, identity, limits, and revision before allocating or
  // reading the body. The actual hashes are checked during reconstruction.
  const chunks = Array<string>(Math.ceil(stamp.size / CHUNK_BYTES)).fill(
    digest,
  );
  validateHead({ ...stamp, chunks }, account);
}
export async function reconstruct(
  receipt: Receipt,
  bytes: Uint8Array,
): Promise<Head> {
  const { digest, ...stamp } = receipt;
  check(bytes.length === stamp.size);
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_BYTES)
    chunks.push(await chunkDigest(bytes.subarray(i, i + CHUNK_BYTES)));
  check((await commitment(chunks)) === digest);
  return { ...stamp, chunks };
}

export const recordTipId = (library: string) => 'n2-' + library + '-tip';

export function recordSlot(
  row: Record<string, unknown>,
  account: string,
  revision: number,
) {
  check(
    fields(row, ['id', 'format', 'head']) &&
      row.format === 4 &&
      typeof row.id === 'string',
  );
  validateReceipt(row.head, account, revision);
  return { id: row.id, format: 4 as const, head: row.head };
}
