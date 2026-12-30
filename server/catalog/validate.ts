import {
  MAX_WIRE_BYTES,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';
import { LIMITS } from '../../src/lib/catalog/database';
import {
  check,
  fields,
  MAX_METADATA,
  TransferValidation,
} from '../../src/lib/catalog/transfer-validation';
import {
  MAX_GROUP_NAME_LENGTH,
  MAX_SOURCE,
  type Item,
  type NoteGroup,
} from '../../src/lib/domain/notes';
import { uuid, validNoteGroup } from '../../src/lib/domain/validation';
import { canonicalJson } from '../../src/lib/sync/intents';

const code = (value: string) => value.charCodeAt(0);
const QUOTE = code('"');
const BACKSLASH = code('\\');
const UUID_STRING_BYTES = 38;
const ASCII_KEY_BYTES = 64;
const MAX_ROW_FIELDS = 16;
const MAX_ITEM_ROW_BYTES = 6 * MAX_SOURCE + 1024;
const MAX_GROUP_STRING_BYTES = 6 * MAX_GROUP_NAME_LENGTH + 2;
const MAX_GROUP_ROW_BYTES =
  LIMITS.items * (UUID_STRING_BYTES + 1) + MAX_GROUP_STRING_BYTES + 256;
const MAX_PURGE_ROW_BYTES = 256;
const MAX_GROUP_ARRAY_BYTES =
  MAX_METADATA - (JSON.stringify({ groups: [], undoDeleteIds: [] }).length - 2);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class Wire {
  private source: Iterator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private offset = 0;
  private seen = 0;
  private done = false;

  constructor(parts: Iterable<Uint8Array>) {
    this.source = parts[Symbol.iterator]();
  }

  get position() {
    return this.seen - this.chunk.length + this.offset;
  }

  peek(): number {
    if (this.offset === this.chunk.length) {
      if (this.done) return -1;
      const next = this.source.next();
      if (next.done) {
        this.done = true;
        return -1;
      }
      const chunk = next.value;
      check(chunk instanceof Uint8Array && chunk.length > 0);
      this.seen += chunk.length;
      check(this.seen <= MAX_WIRE_BYTES);
      this.chunk = chunk;
      this.offset = 0;
    }
    return this.chunk[this.offset];
  }

  take(): number {
    const next = this.peek();
    check(next !== -1);
    this.offset++;
    return next;
  }

  literal(text: string): void {
    for (let i = 0; i < text.length; i++)
      check(this.take() === text.charCodeAt(i));
  }

  close(): void {
    if (!this.done) this.source.return?.();
  }
}

// Record grammar is deliberately narrow before JSON.parse: flat scalar rows,
// plus a single bounded array of short strings in a group. Canonical JSON
// comparison then proves exact syntax, and TransferValidation owns the schema.
class Records {
  private buffer = new Uint8Array(512);
  private size = 0;
  private limit = 0;

  constructor(private readonly wire: Wire) {}

  private take(): number {
    check(this.size < this.limit);
    if (this.size === this.buffer.length) {
      const larger = new Uint8Array(
        Math.min(this.limit, this.buffer.length * 2),
      );
      larger.set(this.buffer);
      this.buffer = larger;
    }
    const next = this.wire.take();
    this.buffer[this.size++] = next;
    return next;
  }

  private expect(character: string): void {
    check(this.take() === code(character));
  }

  private quoted(max: number): void {
    this.expect('"');
    const end = this.size + max - 1;
    while (this.size < end) {
      const next = this.take();
      if (next === QUOTE) return;
      check(next >= 32);
      if (next === BACKSLASH) {
        const escape = this.take();
        if (escape === code('u')) {
          for (let i = 0; i < 4; i++) {
            const hex = this.take();
            check(
              (hex >= 48 && hex <= 57) ||
                (hex >= 65 && hex <= 70) ||
                (hex >= 97 && hex <= 102),
            );
          }
        } else
          check(
            escape === QUOTE ||
              escape === BACKSLASH ||
              '/bfnrt'.includes(String.fromCharCode(escape)),
          );
      }
    }
    throw Error('Catalog string exceeds its wire bound.');
  }

  private members(): void {
    this.expect('[');
    if (this.wire.peek() !== code(']')) {
      for (let count = 0; ; count++) {
        check(count < LIMITS.items);
        this.quoted(UUID_STRING_BYTES);
        if (this.wire.peek() !== code(',')) break;
        this.expect(',');
      }
    }
    this.expect(']');
  }

  private scalar(stringLimit: number): void {
    if (this.wire.peek() === QUOTE) {
      this.quoted(stringLimit);
    } else {
      // Non-string fields in these rows are booleans, null, or safe integers.
      const start = this.size;
      let next = this.wire.peek();
      while (next !== code(',') && next !== code('}')) {
        check(
          this.size - start < 16 && next !== code('[') && next !== code('{'),
        );
        this.take();
        next = this.wire.peek();
      }
    }
  }

  read(limit: number, stringLimit: number, allowMembers = false): unknown {
    this.size = 0;
    this.limit = limit;
    this.expect('{');
    if (this.wire.peek() !== code('}')) {
      for (let count = 0; ; count++) {
        check(count < MAX_ROW_FIELDS);
        this.quoted(ASCII_KEY_BYTES);
        this.expect(':');
        if (allowMembers && this.wire.peek() === code('[')) {
          this.members();
          allowMembers = false;
        } else {
          this.scalar(stringLimit);
        }
        if (this.wire.peek() !== code(',')) break;
        this.expect(',');
      }
    }
    this.expect('}');
    const text = decoder.decode(this.buffer.subarray(0, this.size));
    const value: unknown = JSON.parse(text);
    check(canonicalJson(value) === text);
    return value;
  }
}

function collection(wire: Wire, limit: number, accept: () => void): void {
  wire.literal('[');
  if (wire.peek() !== code(']')) {
    for (let count = 0; ; count++) {
      check(count < limit);
      accept();
      if (wire.peek() !== code(',')) break;
      wire.literal(',');
    }
  }
  wire.literal(']');
}

/** Validate canonical V1 chunks and retain only the state needed for CAS. */
export function validatePublication(
  chunks: Iterable<Uint8Array>,
  library: string,
): { bytes: number; items: string[]; purges: SharedCatalog['purges'] } {
  check(uuid(library) && library === library.toLowerCase());
  const wire = new Wire(chunks);
  const records = new Records(wire);
  try {
    wire.literal('{"');
    const hasGroups = wire.peek() === code('g');
    const groups: NoteGroup[] = [];
    const validation = new TransferValidation({
      undoDeleteIds: [],
      ...(hasGroups && { groups }),
    });
    if (hasGroups) {
      wire.literal('groups":');
      const start = wire.position;
      // Count the canonical metadata bytes during ingestion. This keeps the
      // existing validator's metadata bound without serializing all groups.
      const remaining = () => MAX_GROUP_ARRAY_BYTES - (wire.position - start);
      collection(wire, MAX_GROUP_ARRAY_BYTES, () => {
        const value = records.read(
          Math.min(MAX_GROUP_ROW_BYTES, remaining() - 1),
          MAX_GROUP_STRING_BYTES,
          true,
        );
        check(validNoteGroup(value));
        groups.push(value);
      });
      check(remaining() >= 0);
      wire.literal(',"');
    }

    const items: string[] = [];
    wire.literal('items":');
    collection(wire, LIMITS.items, () => {
      const item = records.read(MAX_ITEM_ROW_BYTES, 6 * MAX_SOURCE + 2) as Item;
      // Keep UUIDs independent of the parsed row's large source string.
      for (const field of ['id', 'parentId', 'restoreParentId'] as const) {
        const id = item[field];
        if (uuid(id)) item[field] = Buffer.from(id, 'ascii').toString('ascii');
      }
      validation.accept(['item', item]);
      items.push(item.id);
    });

    const purges: SharedCatalog['purges'] = [];
    wire.literal(',"purges":');
    collection(wire, LIMITS.purges, () => {
      const purge = records.read(
        MAX_PURGE_ROW_BYTES,
        UUID_STRING_BYTES,
      ) as SharedCatalog['purges'][number];
      check(fields(purge, ['id', 'purgedAt']));
      validation.accept(['purge', purge.id, purge.purgedAt]);
      purges.push(purge);
    });

    wire.literal('}');
    check(wire.peek() === -1);
    validation.finish(library);
    return { bytes: validation.counts.bytes, items, purges };
  } finally {
    wire.close();
  }
}
