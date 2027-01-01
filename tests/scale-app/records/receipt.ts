import { segment } from '../../../src/lib/catalog/cloud-journal';
import {
  CHUNK_BYTES,
  MAX_WIRE_BYTES,
  chunkDigest,
  validateHead,
  type Head,
} from '../../../src/lib/catalog/cloud-protocol';
import {
  check,
  fields,
  integer,
} from '../../../src/lib/catalog/transfer-validation';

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
  for (let i = 0; i < Math.ceil(bytes.length / CHUNK_BYTES); i++)
    chunks.push(await chunkDigest(segment(bytes, i)));
  check((await commitment(chunks)) === digest);
  return { ...stamp, chunks };
}
