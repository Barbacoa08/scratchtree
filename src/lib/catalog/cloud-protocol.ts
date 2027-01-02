import type { Item, NoteGroup } from '../domain/notes';
import { uuid } from '../domain/validation';
import { canonicalJson } from '../sync/intents';
import { STORAGE_LIMIT } from '../sync/storage-usage';
import {
  check,
  fields,
  integer,
  TransferValidation,
} from './transfer-validation';

// Bound transport independently of the paid allowance. A control character
// may take six wire bytes. Even an empty note has placement and identity fields.
export const CHUNK_BYTES = 2 * 1024 * 1024;
export const MAX_WIRE_BYTES = 384 * 1024 * 1024;
export const ALLOWANCE = STORAGE_LIMIT;

export interface Proposal {
  account: string;
  library: string;
  id: string;
  base: number;
  chunks: string[];
  // Cumulative exclusive byte offsets. Older fixed-size uploads omit this.
  ends?: number[];
  size: number;
}
export interface Head extends Proposal {
  revision: number;
  bytes: number;
}
export type PublishResult =
  | { status: 'accepted'; head: Head }
  | { status: 'stale' | 'full'; head: Head | null };
export interface CatalogPort {
  readonly reuseParts?: boolean;
  // The publication result includes the current provider tip. Compare the
  // frozen local snapshot before publishing, then fence it by manifest.
  readonly provesTipOnPublish?: boolean;
  // Opt in to parallel saved-state reads and evidence for daily record
  // maintenance independently of how publication proves its current tip.
  readonly recordSnapshots?: true;
  head(): Promise<Head | null>;
  // A private record reader can hand off the canonical snapshot it already
  // validated and reconstructed against the exact receipt for this head.
  verifiedIncoming?(
    head: Head,
  ): Promise<{ data: SharedCatalog; bytes: Uint8Array } | undefined>;
  prepare(proposal: Proposal): Promise<number[]>;
  put(proposal: Proposal, index: number, bytes: Uint8Array): Promise<void>;
  // Run the final local guard after staging, immediately before an insertion.
  publish(
    proposal: Proposal,
    sourceBytes?: number,
    beforeInsert?: () => Promise<void>,
    // A record transport can compare the two verified journal views. A
    // resumed proposal may have no prior view and must use full discovery.
    frozen?: { data: SharedCatalog; bytes: Uint8Array; prior?: SharedCatalog },
  ): Promise<PublishResult>;
  // Resolve an exact cancelled upload without inserting a slot. Return the
  // next part to retry, or null when the publication outcome settles the record.
  retireAbandoned?(
    proposal: Proposal,
    retired: number,
    signal: AbortSignal,
  ): Promise<number | null>;
  // Only a verified prior revision can supply matching content. New blocks
  // always require a full read, even when the uploader knows their bytes.
  get(head: Head, index: number, prior?: Uint8Array): Promise<Uint8Array>;
}
export interface SharedCatalog {
  // A complete replacement fences older edits even when note IDs overlap.
  generation?: string;
  items: Item[];
  purges: { id: string; purgedAt: number }[];
  groups?: NoteGroup[];
}

function identity(id: unknown) {
  return uuid(id) && id === id.toLowerCase();
}
export function validCatalogAccount(account: unknown): account is string {
  return (
    typeof account === 'string' &&
    account.trim() !== '' &&
    account.length <= 512 &&
    account.isWellFormed() &&
    !account.includes('\0')
  );
}
function keys(value: unknown) {
  return [
    'account',
    'library',
    'id',
    'base',
    'size',
    'chunks',
    ...(value && Object.hasOwn(value, 'ends') ? ['ends'] : []),
  ];
}
export function partStart(p: Proposal, i: number) {
  return p.ends ? (i === 0 ? 0 : p.ends[i - 1]) : i * CHUNK_BYTES;
}
export function partEnd(p: Proposal, i: number) {
  return p.ends ? p.ends[i] : Math.min((i + 1) * CHUNK_BYTES, p.size);
}
function manifest(value: unknown, account: string) {
  const p = value as Proposal;
  check(
    validCatalogAccount(account) &&
      p.account === account &&
      identity(p.library) &&
      identity(p.id),
  );
  check(
    integer(p.base) &&
      p.base < Number.MAX_SAFE_INTEGER &&
      integer(p.size) &&
      p.size > 0 &&
      p.size <= MAX_WIRE_BYTES,
  );
  check(Array.isArray(p.chunks));
  if (Object.hasOwn(p, 'ends')) {
    check(
      Array.isArray(p.ends) &&
        p.ends.length === p.chunks.length &&
        p.ends.length <= (2 * MAX_WIRE_BYTES) / CHUNK_BYTES &&
        p.ends.at(-1) === p.size,
    );
    for (const [i, end] of p.ends.entries()) {
      const size = end - partStart(p, i);
      check(
        integer(end) &&
          size > 0 &&
          size <= CHUNK_BYTES &&
          (size >= CHUNK_BYTES / 2 || end === p.size),
      );
    }
  } else check(p.chunks.length === Math.ceil(p.size / CHUNK_BYTES));
  for (const hash of p.chunks)
    check(typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash));
}
export function validateProposal(
  p: unknown,
  account: string,
): asserts p is Proposal {
  check(fields(p, keys(p)));
  manifest(p, account);
}
export function validateHead(
  value: unknown,
  account: string,
): asserts value is Head {
  check(fields(value, [...keys(value), 'revision', 'bytes']));
  manifest(value, account);
  const h = value as Head;
  check(integer(h.bytes) && h.bytes <= ALLOWANCE && h.revision === h.base + 1);
}
export function validateShared(data: SharedCatalog, library: string): number {
  check(
    identity(library) &&
      fields(data, [
        'items',
        'purges',
        ...(Object.hasOwn(data, 'generation') ? ['generation'] : []),
        ...(Object.hasOwn(data, 'groups') ? ['groups'] : []),
      ]),
  );
  if (Object.hasOwn(data, 'generation')) check(identity(data.generation));
  check(Array.isArray(data.items) && Array.isArray(data.purges));
  const validation = new TransferValidation({
    undoDeleteIds: [],
    ...(Object.hasOwn(data, 'groups') ? { groups: data.groups } : {}),
  });
  for (const item of data.items) validation.accept(['item', item]);
  for (const purge of data.purges) {
    check(fields(purge, ['id', 'purgedAt']));
    validation.accept(['purge', purge.id, purge.purgedAt]);
  }
  validation.finish(library);
  return validation.counts.bytes;
}
export function encodeShared(data: SharedCatalog): Uint8Array {
  const bytes = new TextEncoder().encode(canonicalJson(data));
  check(bytes.length <= MAX_WIRE_BYTES);
  return bytes;
}
export function decodeShared(
  bytes: Uint8Array,
  library: string,
): SharedCatalog {
  return decodeSnapshot(bytes, library).data;
}

export function decodeSnapshot(bytes: Uint8Array, library: string) {
  check(
    bytes instanceof Uint8Array &&
      bytes.length > 0 &&
      bytes.length <= MAX_WIRE_BYTES,
  );
  const text = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const data: SharedCatalog = JSON.parse(text);
  const sourceBytes = validateShared(data, library);
  check(canonicalJson(data) === text);
  return { data, sourceBytes };
}
export async function chunkDigest(bytes: Uint8Array): Promise<string> {
  check(bytes.byteLength > 0 && bytes.byteLength <= CHUNK_BYTES);
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('');
}
