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
  head(): Promise<Head | null>;
  prepare(proposal: Proposal): Promise<number[]>;
  put(proposal: Proposal, index: number, bytes: Uint8Array): Promise<void>;
  publish(proposal: Proposal): Promise<PublishResult>;
  get(head: Head, index: number): Promise<Uint8Array>;
}
export interface SharedCatalog {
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
const keys = ['account', 'library', 'id', 'base', 'size', 'chunks'];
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
  check(
    Array.isArray(p.chunks) &&
      p.chunks.length === Math.ceil(p.size / CHUNK_BYTES),
  );
  for (const hash of p.chunks)
    check(typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash));
}
export function validateProposal(
  p: unknown,
  account: string,
): asserts p is Proposal {
  check(fields(p, keys));
  manifest(p, account);
}
export function validateHead(
  value: unknown,
  account: string,
): asserts value is Head {
  check(fields(value, [...keys, 'revision', 'bytes']));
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
        ...(Object.hasOwn(data, 'groups') ? ['groups'] : []),
      ]),
  );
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
  validateShared(data, library);
  check(canonicalJson(data) === text);
  return data;
}
export async function chunkDigest(bytes: Uint8Array): Promise<string> {
  check(bytes.byteLength > 0 && bytes.byteLength <= CHUNK_BYTES);
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('');
}
