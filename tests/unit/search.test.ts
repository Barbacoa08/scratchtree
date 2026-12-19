import { expect, it } from 'vitest';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { MemoryRepository } from '../fixtures/memory';
import { item } from '../fixtures/items';

it('publishes an exact count and 50 newest same-line matches, and reconciles the current query on refresh', async () => {
  const repo = new MemoryRepository();
  repo.snapshot.items = Array.from({ length: 52 }, (_, i) =>
    item({
      id: String(i).padStart(3, '0'),
      markdown: i === 51 ? 'Quick\nNotes' : '**Quick** meeting notes',
      position: i,
      createdAt: 0,
      updatedAt: i,
    }),
  );
  const controller = new WorkspaceController(repo);
  await controller.start();
  controller.setQuery('notes **quik**');
  const results = () => controller.state.searchResults;
  expect(results()?.total).toBe(51);
  expect(results()?.matches).toHaveLength(50);
  expect(results()?.matches[0].item.id).toBe('050');
  repo.snapshot.items[50].markdown = 'unrelated';
  repo.snapshot.items[0].updatedAt = 75;
  await controller.refreshFromRepository();
  expect(results()?.total).toBe(50);
  expect(results()?.matches).toHaveLength(50);
  expect(results()?.matches[0].item.id).toBe('000');
  expect(results()?.matches.some((m) => m.item.id === '050')).toBe(false);
  controller.setQuery('  ');
  expect(results()).toBeNull();
  controller.dispose();
});

it('publishes replacement search results with the new epoch even when both libraries use the same ID', async () => {
  const repo = new MemoryRepository();
  const id = '00000000-0000-4000-8000-000000000001';
  repo.snapshot.items = [item({ id, markdown: 'Prior library' })];
  const replacement = {
    ...repo.snapshot,
    items: [item({ id, markdown: 'Replacement library' })],
  };
  const controller = new WorkspaceController(
    Object.assign(repo, {
      refreshFromRemote: async () => ({
        workspace: replacement,
        replaced: true,
        removedIds: [],
        originEpoch: 'prior',
      }),
    }),
  );
  await controller.start();
  controller.setQuery('library');
  const observed: string[] = [];
  const unsubscribe = controller.subscribe((state) => {
    if (state.cacheGeneration > 0 && state.searchResults) {
      observed.push(
        ...state.searchResults.matches.map((match) => match.item.markdown),
      );
    }
  });
  expect(await controller.refreshFromRepository()).toBe(true);
  expect(observed.length).toBeGreaterThan(0);
  expect(new Set(observed)).toEqual(new Set(['Replacement library']));
  controller.setQuery('prior');
  expect(controller.state.searchResults?.total).toBe(0);
  unsubscribe();
  controller.dispose();
});
