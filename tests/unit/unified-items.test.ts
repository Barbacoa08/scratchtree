import { captureUndoDelete } from '../../src/lib/domain/items';
import { describe, it, expect } from 'vitest';
import { MemoryRepository } from '../fixtures/memory';
import { validateBackup, encodeBackup } from '../fixtures/backup';
const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
const home = { scope: 'live' as const, itemId: null };
describe('unified source-bearing items', () => {
  it('atomically promotes and creates with caller identity, preserving source and buffers', async () => {
    const r = new MemoryRepository();
    await r.captureItem({
      id: a,
      location: home,
      markdown: '**source**\r\n',
      draft: { key: 'compose', revision: 0 },
    });
    await r.checkpointDraft(a, 'buffer', 3);
    await r.createChildTree({ id: b, parent: { scope: 'live', itemId: a } });
    expect(r.snapshot.items.find((x) => x.id === a)).toMatchObject({
      kind: 'tree',
      markdown: '**source**\r\n',
      position: 0,
    });
    expect(r.snapshot.drafts[0]).toMatchObject({ key: a, markdown: 'buffer' });
    const before = structuredClone(r.snapshot);
    await r.createChildTree({ id: b, parent: { scope: 'live', itemId: a } });
    expect(r.snapshot).toEqual(before);
  });
  it('retains deleted trees, drafts, and one-step Undo across neutral deletion', async () => {
    const r = new MemoryRepository();
    await r.createChildTree({ id: a, parent: home });
    await r.captureItem({
      id: b,
      location: { scope: 'live', itemId: a },
      markdown: 'child',
      draft: { key: `compose:${a}`, revision: 0 },
    });
    await r.checkpointDraft(b, 'retained', 2);
    await r.deleteItem(a);
    const before = structuredClone(r.snapshot);
    await r.deleteItem(a);
    expect(r.snapshot).toEqual(before);
    await r.undoDelete(captureUndoDelete(r.snapshot));
    expect(r.snapshot.items).toHaveLength(2);
    expect(r.snapshot.items.find((x) => x.id === b)?.parentId).toBe(a);
    expect(r.snapshot.drafts[0].markdown).toBe('retained');
  });
  it('exports strict version 8 and rejects duplicate sibling ranks', async () => {
    const r = new MemoryRepository();
    await r.createChildTree({ id: a, parent: home });
    await r.createChildTree({ id: b, parent: home });
    expect(JSON.parse(encodeBackup(r.snapshot)).version).toBe(8);
    r.snapshot.items[1].position = 0;
    expect(validateBackup(encodeBackup(r.snapshot))).toHaveProperty('code');
  });
});

import { WorkspaceController } from '../../src/lib/workspace/controller';
it('controller Command-N captures selected note parent and retries its same creation identity', async () => {
  const r = new MemoryRepository();
  const c = new WorkspaceController(r);
  await c.start();
  c.editSource('parent');
  await c.save();
  const id = r.snapshot.items[0].id;
  await c.selectNote(id);
  c.editSource('latest\r\n');
  r.fail = 'create';
  expect(await c.createTree(id)).toBe(false);
  expect(r.snapshot.items[0].kind).toBe('note');
  r.fail = null;
  expect(await c.retryMutation()).toBe(true);
  expect(r.snapshot.items).toHaveLength(2);
  expect(r.snapshot.items.find((x) => x.id === id)).toMatchObject({
    kind: 'tree',
    markdown: 'latest\r\n',
  });
  expect(c.state.ownerId).toBe(r.snapshot.items.find((x) => x.id !== id)?.id);
  c.dispose();
});

it('normalizes sparse imported ranks before insertion without changing sibling content times', async () => {
  const r = new MemoryRepository();
  await r.createChildTree({ id: a, parent: home });
  await r.createChildTree({ id: b, parent: home });
  r.snapshot.items[0].position = 2;
  r.snapshot.items[1].position = 9;
  const times = r.snapshot.items.map((x) => x.updatedAt);
  await r.createChildTree({
    id: '00000000-0000-4000-8000-000000000003',
    parent: home,
  });
  expect(r.snapshot.items.map((x) => x.position)).toEqual([0, 1, 2]);
  expect(r.snapshot.items.slice(0, 2).map((x) => x.updatedAt)).toEqual(times);
});
it('stale malformed checkpoints reject just like native requests', async () => {
  const r = new MemoryRepository();
  await r.checkpointDraft('compose', 'saved', 2);
  const before = structuredClone(r.snapshot);
  await expect(r.checkpointDraft('compose', 'x', -1)).rejects.toBeTruthy();
  expect(r.snapshot).toEqual(before);
});

it('failed latest-source flush leaves a structural action retry rather than requiring capture', async () => {
  const r = new MemoryRepository(),
    c = new WorkspaceController(r);
  await c.start();
  c.editSource('target');
  await c.save();
  const id = r.snapshot.items[0].id;
  await c.selectNote(id);
  c.editSource('retained');
  r.fail = 'save';
  expect(await c.remove(id)).toBe(false);
  expect(c.state.mutationRetry).toBe(true);
  r.fail = null;
  expect(await c.retryMutation()).toBe(true);
  expect(r.snapshot.items).toHaveLength(1);
  expect(r.snapshot.items[0]).toMatchObject({ markdown: 'retained' });
  expect(r.snapshot.items[0].deletedAt).not.toBeNull();
  c.dispose();
});

import { item } from '../fixtures/items';
import {
  directEntries,
  scopeIndex,
  itemLabel,
  createHierarchyPresentation,
} from '../../src/lib/domain/hierarchy';
import { ScopedNoteSearch } from '../../src/lib/domain/search';
import { readFileSync } from 'node:fs';
it('validates current graph, exact case references, metadata, duplicate positions, and draft keys strictly', () => {
  const valid = {
    items: [item({ id: a, kind: 'tree' }), item({ id: b, parentId: a })],
    drafts: [],
    undoDeleteIds: [],
  };
  expect(validateBackup(encodeBackup(valid))).toHaveProperty('version', 8);
  for (const mutate of [
    (s: any) => (s.items[0].parentId = b),
    (s: any) => (s.items[1].parentId = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'),
    (s: any) => (s.items[0].color = 3),
    (s: any) => (s.items[0].restoreIndex = 0),
    (s: any) => (s.items[1].deletedAt = 0),
    (s: any) => (s.items[1].id = a.toUpperCase()),
    (s: any) =>
      s.drafts.push({
        key: 'compose:00000000-0000-4000-8000-999999999999',
        markdown: '',
        revision: 0,
        updatedAt: 0,
      }),
    (s: any) => (s.undoDeleteIds = [b]),
  ]) {
    const s = structuredClone(valid);
    mutate(s);
    expect(validateBackup(encodeBackup(s))).toHaveProperty('code');
  }
});
it('keeps global saved-source search separate from manual order and excludes inherited Trash', () => {
  const items = [
    item({
      id: a,
      kind: 'tree',
      markdown: 'shared tree',
      position: 8,
      createdAt: 1,
      updatedAt: 1,
    }),
    item({
      id: b,
      markdown: 'shared note',
      position: 0,
      createdAt: 2,
      updatedAt: 2,
    }),
  ];
  expect(
    directEntries({ items, drafts: [], undoDeleteIds: [] }, home).map(
      (x) => x.id,
    ),
  ).toEqual([b, a]);
  const search = new ScopedNoteSearch();
  expect(
    search.search(items, 'live', 'shared').matches.map((x) => x.item.id),
  ).toEqual([b, a]);
  items[0].deletedAt = 0;
  items[1].parentId = a;
  expect(search.search([...items], 'live', 'shared').total).toBe(0);
  expect(search.search(items, 'trash', 'shared').total).toBe(2);
});
it('bounds current source previews and handles a deep 20000-item tree without recursive graph walks', () => {
  const items = Array.from({ length: 20000 }, (_, i) =>
    item({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      kind: 'tree',
      markdown: '😀'.repeat(60),
      parentId:
        i === 0
          ? null
          : `00000000-0000-4000-8000-${String(i - 1).padStart(12, '0')}`,
    }),
  );
  expect(scopeIndex(items).size).toBe(20000);
  expect(Array.from(itemLabel(items[0]))).toHaveLength(32);
  const presentation = createHierarchyPresentation(items);
  expect(presentation.label(items.at(-1)!.id).depth).toBe(20000);
  expect(
    Array.from(presentation.label(items.at(-1)!.id).text).length,
  ).toBeLessThanOrEqual(96);
  expect(
    validateBackup(encodeBackup({ items, drafts: [], undoDeleteIds: [] })),
  ).toHaveProperty('version', 8);
});
it('keeps a failed capacity-limited atomic promotion/create unchanged, including drafts and metadata', async () => {
  const r = new MemoryRepository();
  r.snapshot.items = Array.from({ length: 20000 }, (_, i) =>
    item({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      position: i,
    }),
  );
  r.snapshot.drafts = [
    {
      key: r.snapshot.items[0].id,
      markdown: 'recovery',
      revision: 1,
      updatedAt: 0,
    },
  ];
  const before = structuredClone(r.snapshot);
  await expect(
    r.createChildTree({
      id: '00000000-0000-4001-8000-000000000000',
      parent: { scope: 'live', itemId: r.snapshot.items[0].id },
    }),
  ).rejects.toBeTruthy();
  expect(r.snapshot).toEqual(before);
});
it('accepts the 20000-item and 40002 canonical draft ceilings when their complete envelope fits', () => {
  const items = Array.from({ length: 20000 }, (_, i) =>
    item({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      kind: 'tree',
      position: i,
    }),
  );
  const drafts = items
    .flatMap((x) => [x.id, `compose:${x.id}`])
    .concat(['compose', 'compose:trash'])
    .map((key) => ({ key, markdown: '', revision: 0, updatedAt: 0 }));
  const workspace = { items, drafts, undoDeleteIds: [] };
  expect(validateBackup(encodeBackup(workspace))).toHaveProperty(
    'device.drafts.length',
    40002,
  );
  workspace.drafts.push({
    key: 'overflow',
    markdown: '',
    revision: 0,
    updatedAt: 0,
  });
  expect(validateBackup(encodeBackup(workspace))).toHaveProperty('code');
});

it('capture retries a lost acknowledgment with the same identity instead of duplicating saved content', async () => {
  class LostAck extends MemoryRepository {
    lost = true;
    override async captureItem(
      request: Parameters<MemoryRepository['captureItem']>[0],
    ) {
      const result = await super.captureItem(request);
      if (this.lost) {
        this.lost = false;
        throw new Error('Synthetic lost acknowledgment');
      }
      return result;
    }
  }
  const r = new LostAck(),
    c = new WorkspaceController(r);
  await c.start();
  c.editSource('single intent');
  expect(await c.save()).toBe(false);
  const id = r.snapshot.items[0].id;
  expect(c.state.pendingCaptures[0].markdown).toBe('single intent');
  expect(await c.retryCaptures()).toBe(true);
  expect(r.snapshot.items).toHaveLength(1);
  expect(r.snapshot.items[0].id).toBe(id);
  expect(c.state.source).toBe('');
  c.dispose();
});
it('child creation retries a lost acknowledgment without another promotion or child', async () => {
  class LostAck extends MemoryRepository {
    lost = true;
    override async createChildTree(
      request: Parameters<MemoryRepository['createChildTree']>[0],
    ) {
      const result = await super.createChildTree(request);
      if (this.lost) {
        this.lost = false;
        throw new Error('Synthetic lost acknowledgment');
      }
      return result;
    }
  }
  const r = new LostAck(),
    c = new WorkspaceController(r);
  await c.start();
  c.editSource('parent');
  await c.save();
  const id = r.snapshot.items[0].id;
  expect(await c.createTree(id)).toBe(false);
  const before = structuredClone(r.snapshot);
  expect(await c.retryMutation()).toBe(true);
  expect(r.snapshot).toEqual(before);
  expect(r.snapshot.items).toHaveLength(2);
  c.dispose();
});
it('deleting an ancestor from global search returns to the surviving parent and preserves scoped buffers', async () => {
  const r = new MemoryRepository(),
    c = new WorkspaceController(r);
  await c.start();
  await c.createTree();
  const parent = c.state.ownerId!;
  await c.createTree();
  const child = c.state.ownerId!;
  c.editSource('child draft');
  await c.flush();
  c.setQuery('Untitled');
  expect(await c.remove(parent)).toBe(true);
  expect(c.state.location).toEqual(home);
  expect(c.sourceFor(`compose:${child}`)).toBe('child draft');
  expect(r.snapshot.items.find((x) => x.id === child)?.parentId).toBe(parent);
  await c.undoRemove();
  // Deleting its ancestor exited this childless tree; explicitly reopening the
  // retained note promotes the same owner and restores its independent composer.
  await c.enterItem(child);
  expect(c.state.source).toBe('child draft');
  c.dispose();
});
it('newer navigation during delayed deletion retains its requested context', async () => {
  const r = new MemoryRepository(),
    c = new WorkspaceController(r);
  await c.start();
  await c.createTree();
  const parent = c.state.ownerId!;
  c.editSource('target');
  await c.save();
  const target = r.snapshot.items.find((x) => x.kind === 'note')!.id;
  await c.selectNote(target);
  c.editSource('latest');
  let release!: () => void;
  r.delaySave = new Promise<void>((resolve) => (release = resolve));
  const deletion = c.remove(target);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const navigation = c.openTree(null);
  release();
  expect(await deletion).toBe(true);
  expect(await navigation).toBe(true);
  expect(c.state.location).toEqual(home);
  expect(c.sourceFor(target)).toBe('latest');
  expect(r.snapshot.items.find((x) => x.id === target)?.restoreParentId).toBe(
    parent,
  );
  c.dispose();
});
it('capture whitespace agrees with native ECMAScript trimming and preserves nonblank Unicode source', async () => {
  const r = new MemoryRepository();
  for (const markdown of ['', ' \r\n\t', '\ufeff'])
    await expect(
      r.captureItem({
        id: a,
        location: home,
        markdown,
        draft: { key: 'compose', revision: 0 },
      }),
    ).rejects.toBeTruthy();
  await r.captureItem({
    id: a,
    location: home,
    markdown: '\u0085',
    draft: { key: 'compose', revision: 0 },
  });
  expect(r.snapshot.items[0].markdown).toBe('\u0085');
});
it('accepts the shared synthetic version-8 library exactly', () => {
  const text = readFileSync('tests/fixtures/valid-v8.json', 'utf8');
  expect(validateBackup(text)).toEqual(JSON.parse(text));
});

for (const later of ['single intent!', 'single intent', ''])
  it(`reconciles an immutable lost-ack capture while retaining newer composer revision: ${JSON.stringify(later)}`, async () => {
    class LostAck extends MemoryRepository {
      lost = true;
      override async captureItem(
        request: Parameters<MemoryRepository['captureItem']>[0],
      ) {
        const result = await super.captureItem(request);
        if (this.lost) {
          this.lost = false;
          throw new Error('Synthetic lost acknowledgment');
        }
        return result;
      }
    }
    const r = new LostAck(),
      c = new WorkspaceController(r);
    try {
      await c.start();
      c.editSource('single intent');
      expect(await c.save()).toBe(false);
      const original = structuredClone(r.snapshot.items[0]);
      c.editSource('temporary changed source');
      c.editSource(later);
      const revision = c.state.revision;
      expect(await c.retryCaptures()).toBe(true);
      await c.flush();
      expect(r.snapshot.items).toEqual([original]);
      expect(c.state.buffers.compose).toEqual({ source: later, revision });
      expect(c.state.source).toBe(later);
      expect(r.snapshot.drafts.find((d) => d.key === 'compose')).toMatchObject({
        markdown: later,
        revision,
      });
    } finally {
      c.dispose();
    }
  });
it('reconciles a lost Root acknowledgment before another composer captures without clearing newer source', async () => {
  class LostAck extends MemoryRepository {
    lost = true;
    override async captureItem(
      request: Parameters<MemoryRepository['captureItem']>[0],
    ) {
      const result = await super.captureItem(request);
      if (this.lost) {
        this.lost = false;
        throw new Error('Synthetic lost acknowledgment');
      }
      return result;
    }
  }
  const r = new LostAck(),
    c = new WorkspaceController(r);
  try {
    await c.start();
    c.editSource('Home original');
    expect(await c.save()).toBe(false);
    const original = structuredClone(r.snapshot.items[0]);
    c.editSource('Home later');
    const revision = c.state.revision;
    await c.createTree();
    const owner = c.state.ownerId!;
    c.editSource('Other capture');
    expect(await c.save()).toBe(true);
    await c.openTree(null);
    expect(c.state.pendingCaptures).toHaveLength(0);
    expect(r.snapshot.items.filter((x) => x.kind === 'note')).toHaveLength(2);
    expect(r.snapshot.items.find((x) => x.id === original.id)).toEqual(
      original,
    );
    expect(
      r.snapshot.items.find((x) => x.markdown === 'Other capture')?.parentId,
    ).toBe(owner);
    expect(c.state.buffers.compose).toEqual({ source: 'Home later', revision });
    expect(r.snapshot.drafts.find((d) => d.key === 'compose')).toMatchObject({
      markdown: 'Home later',
      revision,
    });
  } finally {
    c.dispose();
  }
});

it('recovers from definitively rejected oversized capture after editing to valid source', async () => {
  const r = new MemoryRepository(),
    c = new WorkspaceController(r);
  try {
    await c.start();
    c.editSource('x'.repeat(1024 * 1024 + 1));
    expect(await c.save()).toBe(false);
    expect(r.snapshot.items).toHaveLength(0);
    expect(c.state.source).toBe('x'.repeat(1024 * 1024 + 1));
    expect(c.state.pendingCaptures).toHaveLength(0);
    c.editSource('valid replacement');
    expect(await c.save()).toBe(true);
    expect(r.snapshot.items).toHaveLength(1);
    expect(r.snapshot.items[0].markdown).toBe('valid replacement');
    expect(c.state.source).toBe('');
  } finally {
    c.dispose();
  }
});
it('recovers from definitively rejected complete-envelope capacity after reducing an individually legal capture', async () => {
  const { MAX_SOURCE, MAX_ENVELOPE } =
    await import('../../src/lib/domain/notes');
  const r = new MemoryRepository();
  r.snapshot.items = Array.from({ length: 9 }, (_, i) =>
    item({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      markdown: 'x'.repeat(MAX_SOURCE),
      position: i,
    }),
  );
  r.snapshot.drafts = [
    { key: r.snapshot.items[0].id, markdown: '', revision: 1, updatedAt: 0 },
  ];
  r.snapshot.drafts[0].markdown = 'x'.repeat(
    MAX_ENVELOPE -
      2048 -
      new TextEncoder().encode(encodeBackup(r.snapshot)).length,
  );
  expect(validateBackup(encodeBackup(r.snapshot))).toHaveProperty('version', 8);
  const before = structuredClone(r.snapshot),
    c = new WorkspaceController(r);
  try {
    await c.start();
    c.editSource('y'.repeat(4096));
    expect(await c.save()).toBe(false);
    expect(r.snapshot).toEqual(before);
    expect(c.returnFailedCapture()).toBe(true);
    c.editSource('valid reduced source');
    expect(await c.save()).toBe(true);
    expect(r.snapshot.items).toHaveLength(10);
    expect(
      r.snapshot.items.find((x) => !before.items.some((old) => old.id === x.id))
        ?.markdown,
    ).toBe('valid reduced source');
    expect(r.snapshot.drafts).toEqual(before.drafts);
    expect(c.state.source).toBe('');
  } finally {
    c.dispose();
  }
});
it('retains an uncertain capture when post-failure reconciliation cannot read, then retries the original source and identity', async () => {
  class Uncertain extends MemoryRepository {
    unreadable = false;
    lost = true;
    override async loadWorkspace() {
      if (this.unreadable)
        throw new Error('Synthetic unavailable reconciliation');
      return super.loadWorkspace();
    }
    override async captureItem(
      request: Parameters<MemoryRepository['captureItem']>[0],
    ) {
      const result = await super.captureItem(request);
      if (this.lost) {
        this.lost = false;
        this.unreadable = true;
        throw new Error('Synthetic transport failure');
      }
      return result;
    }
  }
  const r = new Uncertain(),
    c = new WorkspaceController(r);
  try {
    await c.start();
    c.editSource('original uncertain source');
    expect(await c.save()).toBe(false);
    const original = structuredClone(r.snapshot.items[0]);
    c.editSource('newer source');
    r.unreadable = false;
    expect(await c.retryCaptures()).toBe(true);
    expect(r.snapshot.items).toEqual([original]);
    expect(c.state.source).toBe('newer source');
  } finally {
    c.dispose();
  }
});
