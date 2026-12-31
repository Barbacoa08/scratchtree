import { composeKey } from '../domain/hierarchy';
import { MAX_ENVELOPE, MAX_SOURCE } from '../domain/notes';
import { uuid } from '../domain/validation';
import type { CaptureItem, RemoteBuffer } from '../platform/workspace';
import type { ScratchtreeDatabase } from './database';
import { canonicalJson } from './intents';

// A device-only checkpoint covers the gap before validation. It is never
// replayed as a command. Only the controller can ask to apply the original ID.
export const LOCAL_INPUT_PREFIX = 'local-capture:';
export class LocalInputCapacity extends Error {}
export interface LocalInput {
  epoch: string;
  request: CaptureItem;
  recordedAt: number;
}
function inputKey(epoch: string, id: string) {
  return LOCAL_INPUT_PREFIX + JSON.stringify([epoch, id.toLowerCase()]);
}
const bytes = (text: string) => new TextEncoder().encode(text).length;
function invalid(): never {
  throw new Error('Invalid local submission. Your input is retained.');
}
function fields(value: unknown, names: string[]) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((key) => Object.hasOwn(value, key))
  );
}
function checked(key: string, value: unknown): LocalInput {
  const input = value as LocalInput;
  if (
    !fields(input, ['epoch', 'request', 'recordedAt']) ||
    typeof input.epoch !== 'string' ||
    !input.epoch ||
    bytes(input.epoch) > 128 ||
    !Number.isSafeInteger(input.recordedAt) ||
    input.recordedAt < 0
  )
    invalid();
  const r = input.request;
  if (
    !fields(r, ['id', 'location', 'markdown', 'draft']) ||
    !uuid(r.id) ||
    inputKey(input.epoch, r.id) !== key ||
    !fields(r.location, ['scope', 'itemId']) ||
    !['live', 'trash'].includes(r.location.scope) ||
    (r.location.itemId !== null && !uuid(r.location.itemId)) ||
    !fields(r.draft, ['key', 'revision']) ||
    r.draft.key !== composeKey(r.location) ||
    !Number.isSafeInteger(r.draft.revision) ||
    r.draft.revision < 0 ||
    typeof r.markdown !== 'string' ||
    !r.markdown.trim() ||
    bytes(r.markdown) > MAX_SOURCE
  )
    invalid();
  return input;
}

export async function localInputs(db: ScratchtreeDatabase) {
  const rows = await db.device
    .where('key')
    .startsWith(LOCAL_INPUT_PREFIX)
    .toArray();
  return rows.map(({ key, value }) => checked(key, value));
}

export async function hasLocalInput(
  db: ScratchtreeDatabase,
  epoch: string,
  input: RemoteBuffer,
) {
  if (!input.captureId || db.cloudEnabled) return false;
  const key = inputKey(epoch, input.captureId);
  const row = await db.device.get(key);
  if (!row) return false;
  const { request } = checked(key, row.value);
  return (
    request.id === input.captureId &&
    request.draft.key === input.key &&
    request.draft.revision === input.revision &&
    request.markdown === input.markdown
  );
}

// The caller checks activation and epoch inside the same transaction. This
// transient input has its own bound, just like emergency input buffers.
export async function reserveInput(
  db: ScratchtreeDatabase,
  epoch: string,
  request: CaptureItem,
) {
  const key = inputKey(epoch, request.id);
  const value = checked(key, { epoch, request, recordedAt: Date.now() });
  const [prior, note, marker, existing, outstanding] = await Promise.all([
    db.device.get(key),
    db.notes.get([epoch, request.id]),
    db.purges.get([epoch, request.id]),
    db.recovery.get(request.id),
    localInputs(db),
  ]);
  if (prior) {
    if (
      canonicalJson(checked(key, prior.value).request) !==
      canonicalJson(request)
    )
      invalid();
    return;
  }
  if (marker || existing || (note && note.markdown !== request.markdown))
    invalid();
  if (note) return;

  if (
    outstanding.length >= 40002 ||
    bytes(JSON.stringify([...outstanding, value])) > MAX_ENVELOPE
  )
    throw new LocalInputCapacity(
      'Local input recovery is full. Your visible input is retained.',
    );
  await db.device.add({ key, value });
}

// Never remove another submission if a caller reused an identity.
export async function releaseInput(
  db: ScratchtreeDatabase,
  epoch: string,
  request: CaptureItem,
) {
  const key = inputKey(epoch, request.id);
  const row = await db.device.get(key);
  if (!row) return;
  const current = checked(key, row.value);
  if (canonicalJson(current.request) !== canonicalJson(request)) invalid();
  await db.device.delete(key);
}
