import type { Item } from '../../src/lib/domain/notes';
import type { DraftAck, RemoteRefresh } from '../../src/lib/platform/workspace';
import { validateCloudBackup, type BackupV8 } from '../../src/lib/sync/backup';
import { MemoryRepository } from '../fixtures/memory';

export const broadSize = 120;
export const initialTerm = 'orionledger';
export const localTerm = 'pebbleledger';
export const remoteTerm = 'willowledger';

export function prepareSidebarFixture(backup: BackupV8) {
  const items = backup.library.items;
  if (items.length !== 19_500) throw new Error('Unexpected fixture size');
  const start = items.length - broadSize;
  const projectNames = [
    'Cedar',
    'Elm',
    'Birch',
    'Ash',
    'Maple',
    'Alder',
    'Oak',
  ];
  for (const [index, item] of items.entries()) {
    if (item.kind === 'tree') continue;
    const title = item.markdown;
    const project = projectNames[index % projectNames.length];
    if (index < start) {
      item.markdown = [
        title,
        project + ' journal entry ' + index,
        'Saved work for Monday.',
      ].join('\n');
      continue;
    }
    // Reverse some of the timestamp order independently of IDs and positions.
    const rank = ((index - start) * 73) % broadSize;
    item.updatedAt = 1_760_000_000_000 + rank;
    const lines = [
      title,
      '',
      '## Planning record',
      '',
      '- Choose the smallest change.',
      '- Capture the next step.',
      '',
    ];
    for (let n = 0; n < 17; n++)
      lines.push(project + ' journal record ' + index + '-' + n + '.');
    lines.push(
      '',
      'We agreed on one change for Friday.',
      '**Quick** meeting notes from the `C++` review.' +
        (index === items.length - 1 ? ' ' + initialTerm : ''),
      '*Follow up* with Maya before the demo.',
      '',
      '```ts',
      'const milestone = "Friday";',
      '```',
    );
    item.markdown = lines.join('\n');
  }
  const serialized = JSON.stringify(backup);
  const valid = validateCloudBackup(serialized);
  if ('code' in valid) throw new Error(valid.message);
  return new TextEncoder().encode(serialized).length;
}

export function orderedIds(items: Item[]) {
  return [...items]
    .sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1),
    )
    .map(({ id }) => id);
}

export class SidebarTimingRepository extends MemoryRepository {
  saveAcknowledgedAt = 0;
  incomingDeliveredAt = 0;
  readonly viewEpoch = 'synthetic-sidebar-timing';

  override async saveItemSource(id: string, markdown: string, draft: DraftAck) {
    const saved = await super.saveItemSource(id, markdown, draft);
    this.saveAcknowledgedAt = performance.now();
    return saved;
  }

  async refreshFromRemote(): Promise<RemoteRefresh> {
    const workspace = structuredClone(this.snapshot);
    this.incomingDeliveredAt = performance.now();
    return {
      workspace,
      replaced: false,
      removedIds: [],
      originEpoch: this.viewEpoch,
    };
  }
}
